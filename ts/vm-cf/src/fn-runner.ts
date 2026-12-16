import type { CtxConfig } from "@voidmerge/voidmerge-types";
import { internalServerError } from "./errors.js";
import { log } from "./log.js";
import { recordMeter, recordMeters, type MeterEntry } from "./meter.js";

/**
 * Compatibility date used for dynamically loaded workers.
 *
 * Kept in sync with the host's own `compatibilityDate` in
 * `cloudflare.config.ts`; features such as `ctx.exports` loopback bindings
 * require a recent enough date.
 */
const COMPATIBILITY_DATE = "2026-12-07";

/**
 * Fallback max heap, in bytes, for contexts with no stored setup.
 *
 * Mirrors the `CtxSetup` default (`33554432`, i.e. 32 MiB).
 */
export const DEFAULT_HEAP_BYTES = 33554432;

/**
 * Maximum number of sub-requests a context invocation may make.
 *
 * Each guest capability call (`VM.objGet`, `VM.objPut`, ...) becomes one
 * sub-request back to the host, so this bounds the fan-out of a single
 * invocation.
 */
const SUB_REQUESTS = 1000;

/**
 * Bump to force every cached context isolate to be rebuilt (e.g. after changing
 * the wrapper below). The wrapper source is also part of the cache key, so this
 * is belt-and-braces.
 */
const RUNNER_VERSION = 3;

/**
 * The fixed wrapper module loaded into every dynamic worker.
 *
 * It installs the `globalThis.VM` capability object, then loads the context's
 * user code (a script-style IIFE bundle that assigns `globalThis.vm`), and
 * dispatches a single invocation to `globalThis.vm`.
 *
 * The user bundle is loaded with a *dynamic* import, after `globalThis.VM`
 * exists. A static import would evaluate the bundle before the module body
 * runs, so top-level user code that calls `VM.ctx()` (for example
 * constructing an `ObjMeta`) would see `globalThis.VM === undefined`. The Rust
 * server installs `VM` from its ESM entry point before user code, so top-level
 * `VM` use is expected to work; this preserves that ordering.
 *
 * The object check (`objCheckReq`) is exposed as an `invoke` request kind so
 * that *any* host-side obj-put path (the admin route, or the ctx-scoped
 * {@link VmOps} capability) can run it through the same entrypoint before the
 * host stores anything. Guest `VM.objPut` calls go through {@link VmOps}, which
 * re-enters this worker with `objCheckReq`; matching the Rust server's
 * `op_obj_put` and `Server::obj_put`, both of which funnel into the context's
 * `obj_check_req`.
 *
 * A single `invoke` entrypoint serves all request kinds so function
 * invocations, cron executions, code-config probes, and object checks share one
 * cached worker per context/code/environment.
 */
const WRAPPER = `
import { WorkerEntrypoint } from 'cloudflare:workers';

// The user bundle, loaded on first invocation (see below). Cached for the
// isolate so it is evaluated exactly once.
let userCodePromise = null;

export class Code extends WorkerEntrypoint {
  async invoke(req) {
    try {
      const ops = this.env.VM_OPS;
      const ctx = this.env.CTX;
      const codeEnv = this.env.CODE_ENV;

      globalThis.VM = {
        ctx: () => ctx,
        env: () => codeEnv,
        objGet: (input) => ops.objGet(input),
        objRm: (input) => ops.objRm(input),
        objList: (input) => ops.objList(input),
        objPut: async (input) => {
          const r = await ops.objPut(input);
          if (r && typeof r === 'object' && 'error' in r) {
            throw new Error(String(r.error));
          }
          return r;
        },
        msgNew: () => ops.msgNew(),
        msgList: () => ops.msgList(),
        msgSend: (input) => ops.msgSend(input),
      };

      // Load the user bundle only after globalThis.VM is installed, so the
      // bundle's top-level code can call VM.ctx() and the other capabilities.
      if (userCodePromise === null) {
        userCodePromise = import('user-code');
      }
      await userCodePromise;

      if (req.type === 'objCheckReq') {
        const r = await globalThis.vm({
          type: 'objCheckReq',
          data: req.data,
          meta: req.meta,
        });
        if (!r || r.type !== 'objCheckResOk') {
          throw new Error('object check failed');
        }
        return { type: 'objCheckResOk' };
      }

      if (req.type === 'fnReq') {
        const res = await globalThis.vm({
          type: 'fnReq',
          method: req.method,
          path: req.path,
          body: req.body instanceof Uint8Array ? req.body : new Uint8Array(0),
          headers: req.headers || {},
        });
        if (!res || typeof res !== 'object' || res.type !== 'fnResOk') {
          throw new Error('invalid response from vm');
        }
        return {
          type: 'fnResOk',
          status: typeof res.status === 'number' ? res.status : 200,
          body: res.body instanceof Uint8Array ? res.body : new Uint8Array(0),
          headers:
            res.headers && typeof res.headers === 'object' ? res.headers : {},
        };
      }

      if (req.type === 'cronReq') {
        const res = await globalThis.vm({ type: 'cronReq' });
        if (!res || res.type !== 'cronResOk') {
          throw new Error('invalid response from vm');
        }
        return { type: 'cronResOk' };
      }

      if (req.type === 'codeConfigReq') {
        const res = await globalThis.vm({ type: 'codeConfigReq' });
        if (!res || res.type !== 'codeConfigResOk') {
          throw new Error('invalid response from vm');
        }
        const secs = res.cronIntervalSecs;
        return {
          type: 'codeConfigResOk',
          cronIntervalSecs:
            typeof secs === 'number' && Number.isFinite(secs) && secs > 0
              ? secs
              : null,
        };
      }

      throw new Error('invalid request type: ' + req.type);
    } catch (err) {
      // Return a structured error rather than letting the rejection cross the
      // RPC boundary, which workerd reports as an "uncaught exception".
      return {
        type: 'vmError',
        message: err && err.message ? String(err.message) : String(err),
      };
    }
  }
}
`;

/**
 * Inputs to a single context function invocation.
 */
export interface RunFnInput extends SandboxInput {
  /** The HTTP method. */
  method: string;
  /** The sub-path after the context (empty at the context root). */
  path: string;
  /** The request headers (lowercased). */
  headers: Record<string, string>;
  /** The request body, or `undefined` when empty. */
  body?: Uint8Array;
}

/**
 * Inputs shared by every sandbox invocation (function, cron, code-config).
 */
export interface SandboxInput {
  /** The host bindings (including the worker loader). */
  env: Env;
  /** The ctx-scoped {@link VmOps} service-binding stub to expose to the guest. */
  ops: unknown;
  /** The target context identifier. */
  ctx: string;
  /** The context's stored configuration. */
  config: CtxConfig;
  /** The context's function timeout, in seconds. */
  timeoutSecs: number;
  /** The context's max heap in bytes, used to meter `fn_mib_milli`. */
  heapBytes: number;
  /**
   * Optional `waitUntil`, used to keep fire-and-forget meter updates alive
   * after the response is returned.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * The RPC shape exposed by the generated `Code` entrypoint.
 */
interface CodeEntrypoint {
  invoke(req: unknown): Promise<unknown>;
}

/**
 * Hash the context, code, environment, and runner version into a cache key.
 *
 * The loader caches isolates by this name, so any change to the context's code
 * (or the wrapper itself) must produce a distinct key, or stale code would be
 * served forever.
 *
 * Note the ctx-scoped {@link VmOps} stub (`ops`) is deliberately *not* part of
 * the key: it is derived solely from `ctx`, which is already keyed, so a cache
 * hit can only ever reuse a stub whose props are identical. A fresh stub is
 * minted by the caller on every request, but on a hit the callback below (and
 * hence its `env.VM_OPS`) is never re-run, so the isolate keeps the stub from
 * the request that first loaded it. The stub is stateless (its props fix only
 * `ctx`) and each RPC call gets its own entrypoint invocation context, so this
 * is safe; see the "reuses the cached worker's VmOps stub across requests" test
 * in `functions.spec.ts`.
 */
async function cacheKey(
  ctx: string,
  config: CtxConfig,
  timeoutSecs: number,
): Promise<string> {
  const material = JSON.stringify([
    RUNNER_VERSION,
    ctx,
    config.l,
    config.e ?? null,
    timeoutSecs,
    WRAPPER,
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material)),
  );
  let hex = "";
  for (const b of digest) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `vm-code-${hex}`;
}

/**
 * Build the dynamic worker definition for a context invocation.
 */
function workerCode(
  ctx: string,
  config: CtxConfig,
  ops: unknown,
  timeoutSecs: number,
): WorkerLoaderWorkerCode {
  return {
    compatibilityDate: COMPATIBILITY_DATE,
    mainModule: "code.js",
    modules: {
      "user-code": { js: config.l },
      "code.js": { js: WRAPPER },
    },
    globalOutbound: null,
    limits: {
      cpuMs: Math.max(1, Math.ceil(timeoutSecs * 1000)),
      subRequests: SUB_REQUESTS,
    },
    env: {
      CTX: ctx,
      CODE_ENV: config.e ?? null,
      VM_OPS: ops,
    },
  };
}

/**
 * Extract the response bytes, tolerating a structured-cloned `ArrayBuffer`.
 */
function responseBody(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  return new Uint8Array(0);
}

/**
 * Convert a guest `fnResOk` result into an HTTP response.
 *
 * Mirrors `IntoResponse for JsResponse` (`rs/voidmerge/src/http_server.rs`):
 * the status defaults to 200 and invalid header entries are dropped.
 */
function toResponse(raw: unknown, ctx: string): Response {
  if (raw !== null && typeof raw === "object") {
    const kind = (raw as { type?: unknown }).type;
    if (kind === "fnError" || kind === "vmError") {
      const message = (raw as { message?: unknown }).message;
      const detail = typeof message === "string" ? message : "fn error";
      // The guest threw: infrequent and worth seeing in every environment.
      log.error(`fn guest error ctx=${ctx}: ${detail}`);
      throw internalServerError(detail);
    }
    if (kind !== "fnResOk") {
      log.error(`fn invalid response ctx=${ctx}: ${String(kind)}`);
      throw internalServerError("invalid fn response");
    }
  } else {
    log.error(`fn invalid response ctx=${ctx}`);
    throw internalServerError("invalid fn response");
  }

  const result = raw as {
    status?: unknown;
    body?: unknown;
    headers?: unknown;
  };

  let status =
    typeof result.status === "number" && Number.isFinite(result.status)
      ? Math.floor(result.status)
      : 200;
  if (status < 100 || status > 599) {
    status = 500;
  }

  const body = responseBody(result.body);

  const headers = new Headers();
  if (result.headers !== null && typeof result.headers === "object") {
    for (const [key, value] of Object.entries(result.headers)) {
      if (typeof value !== "string") {
        continue;
      }
      try {
        headers.set(key, value);
      } catch {
        // Invalid header name/value: drop it, like the Rust server.
      }
    }
  }

  // A body is not allowed with these statuses.
  if (status === 204 || status === 205 || status === 304) {
    return new Response(null, { status, headers });
  }

  return new Response(body.byteLength > 0 ? body : null, { status, headers });
}

/**
 * Acquire the sandboxed dynamic worker for a context and dispatch one request.
 *
 * The worker is cached by a content-derived key and has no outbound network
 * access. Its only capabilities are the ctx-scoped {@link VmOps} stub and the
 * context's code environment.
 *
 * Returns the raw guest response plus the `fn_mib_milli` charge for this exec
 * (function memory * duration, mirroring `JsExecMeter` in `js.rs`: the heap is
 * charged for at least 100ms). Metering is left to the caller so `runFn` can
 * batch it with egress into one DO round trip.
 *
 * The invocation is bounded by a host-side wall-clock deadline of
 * `timeoutSecs`; a guest that never settles rejects with a 500 rather than
 * hanging the request (or, on the cron path, the scheduler tick).
 */
async function invoke(
  input: SandboxInput,
  req: unknown,
): Promise<{ raw: unknown; fnMibMilli: number }> {
  const { env, ops, ctx, config, timeoutSecs, heapBytes } = input;

  const name = await cacheKey(ctx, config, timeoutSecs);
  const worker = env.LOADER.get(name, () => {
    log.info(`dynamic worker spawn ${name} for ctx ${ctx}`);
    return workerCode(ctx, config, ops, timeoutSecs);
  });

  const entry = worker.getEntrypoint("Code") as unknown as CodeEntrypoint;

  const start = performance.now();
  log.diag(`invoke ctx=${ctx} worker=${name}`);

  const invokePromise = entry.invoke(req);
  // If the wall-clock timeout below wins the race, `invokePromise` may still
  // reject later with no remaining handler; swallow that so it does not surface
  // as an unhandled rejection.
  invokePromise.catch(() => {});

  // `limits.cpuMs` only bounds *CPU* time, so a guest that parks on an
  // unresolved promise (e.g. `await new Promise(() => {})`) would otherwise
  // hang until the client disconnects. Mirror the Rust server, which wraps
  // every `vm` call in `tokio::time::timeout` (`rs/voidmerge/src/js.rs`), with a
  // host-side wall-clock deadline. The sandbox isolate itself is not aborted
  // (it keeps running under `cpuMs`), but this bounds the caller.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      log.error(`invoke timeout ctx=${ctx} after ${timeoutSecs}s`);
      reject(internalServerError("timeout"));
    }, timeoutSecs * 1000);
  });

  let raw: unknown;
  try {
    raw = await Promise.race([invokePromise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  const elapsed = performance.now() - start;
  const ms = elapsed < 100 ? 100 : elapsed;
  const fnMibMilli = Math.floor((heapBytes * ms) / 1048576);
  log.diag(`invoke done ctx=${ctx} elapsed=${Math.round(elapsed)}ms`);

  return { raw, fnMibMilli };
}

/**
 * Charge `fn_mib_milli` for one exec, keeping the fire-and-forget update alive
 * when the caller supplied a `waitUntil`.
 */
function meterFn(input: SandboxInput, fnMibMilli: number): void {
  const promise = recordMeter(input.env, input.ctx, "fn_mib_milli", fnMibMilli);
  if (promise) {
    input.waitUntil?.(promise);
  }
}

/**
 * Run one context function invocation in a sandboxed dynamic worker.
 */
export async function runFn(input: RunFnInput): Promise<Response> {
  const { method, path, headers, body } = input;
  log.diag(`runFn ctx=${input.ctx} ${method} /${path}`);
  const { raw, fnMibMilli } = await invoke(input, {
    type: "fnReq",
    method,
    path,
    body,
    headers,
  });

  // Charge function memory and response egress in a single DO round trip.
  const entries: MeterEntry[] = [{ meter: "fn_mib_milli", value: fnMibMilli }];

  // Meter egress: response body + header name/value bytes, mirroring
  // `Server::fn_req` (`server.rs`).
  if (raw !== null && typeof raw === "object") {
    const result = raw as {
      type?: unknown;
      body?: unknown;
      headers?: unknown;
    };
    if (result.type === "fnResOk") {
      let egress = responseBody(result.body).byteLength;
      if (result.headers !== null && typeof result.headers === "object") {
        for (const [key, value] of Object.entries(result.headers)) {
          if (typeof value === "string") {
            egress += key.length + value.length;
          }
        }
      }
      entries.push({ meter: "egress_byte", value: egress });
    }
  }

  const meterPromise = recordMeters(input.env, input.ctx, entries);
  if (meterPromise) {
    input.waitUntil?.(meterPromise);
  }

  // A guest 5xx is a failure even though it arrives as a well-formed
  // `fnResOk`. Always record the failure, but keep the body content out of
  // production logs (it can contain user data): the body is `diag`-only.
  if (raw !== null && typeof raw === "object") {
    const result = raw as { type?: unknown; status?: unknown; body?: unknown };
    if (
      result.type === "fnResOk" &&
      typeof result.status === "number" &&
      result.status >= 500
    ) {
      const bytes = responseBody(result.body);
      log.error(
        `fn response ctx=${input.ctx} ${method} /${path} -> ${result.status} (body ${bytes.byteLength} bytes)`,
      );
      log.diag(
        `fn response body: ${new TextDecoder().decode(bytes).slice(0, 500)}`,
      );
    }
  }

  return toResponse(raw, input.ctx);
}

/**
 * Inputs to a single object-check invocation.
 */
export interface RunObjCheckInput extends SandboxInput {
  /** The finalized object meta path the host intends to store. */
  meta: string;
  /** The raw payload the host intends to store. */
  data: Uint8Array;
}

/**
 * Run the context's object check (`objCheckReq`) in its sandboxed dynamic
 * worker, rejecting when the guest does not answer `objCheckResOk`.
 *
 * This is the single host-side entry point for the check: every obj-put path
 * (the admin route and the {@link VmOps} capability) funnels through it, so no
 * caller can store a context object without the context having approved it.
 */
export async function runObjCheck(input: RunObjCheckInput): Promise<void> {
  const { raw, fnMibMilli } = await invoke(input, {
    type: "objCheckReq",
    meta: input.meta,
    data: input.data,
  });
  meterFn(input, fnMibMilli);
  if (raw === null || typeof raw !== "object") {
    throw internalServerError("invalid object check response");
  }
  const kind = (raw as { type?: unknown }).type;
  if (kind === "vmError") {
    const message = (raw as { message?: unknown }).message;
    const detail =
      typeof message === "string" ? message : "object check failed";
    log.error(`objCheck guest error ctx=${input.ctx}: ${detail}`);
    throw internalServerError(detail);
  }
  if (kind !== "objCheckResOk") {
    log.error(`objCheck invalid response ctx=${input.ctx}`);
    throw internalServerError("invalid object check response");
  }
}

/**
 * Run one cron execution in a sandboxed dynamic worker.
 *
 * `codeConfigReq` and `cronReq` share the context's cached worker, so this is
 * the timer-path equivalent of {@link runFn}. Throws when the guest fails.
 */
export async function runCron(input: SandboxInput): Promise<void> {
  const { raw, fnMibMilli } = await invoke(input, { type: "cronReq" });
  meterFn(input, fnMibMilli);
  if (raw === null || typeof raw !== "object") {
    throw internalServerError("invalid cron response");
  }
  const kind = (raw as { type?: unknown }).type;
  if (kind === "vmError") {
    const message = (raw as { message?: unknown }).message;
    const detail = typeof message === "string" ? message : "cron error";
    log.error(`cron guest error ctx=${input.ctx}: ${detail}`);
    throw internalServerError(detail);
  }
  if (kind !== "cronResOk") {
    log.error(`cron invalid response ctx=${input.ctx}`);
    throw internalServerError("invalid cron response");
  }
}

/**
 * Execute the context's code-config handler in a sandboxed dynamic worker and
 * return its requested cron interval in seconds, or `null` when it did not
 * request cron.
 *
 * Used by the scheduler to resolve (and cache) `cronIntervalSecs`; it is never
 * run on the cron timer path. Throws when the guest fails.
 */
export async function runCodeConfig(
  input: SandboxInput,
): Promise<number | null> {
  const { raw, fnMibMilli } = await invoke(input, { type: "codeConfigReq" });
  meterFn(input, fnMibMilli);
  if (raw === null || typeof raw !== "object") {
    throw internalServerError("invalid code config response");
  }
  const kind = (raw as { type?: unknown }).type;
  if (kind === "vmError") {
    const message = (raw as { message?: unknown }).message;
    const detail = typeof message === "string" ? message : "code config error";
    log.error(`codeConfig guest error ctx=${input.ctx}: ${detail}`);
    throw internalServerError(detail);
  }
  if (kind !== "codeConfigResOk") {
    log.error(`codeConfig invalid response ctx=${input.ctx}`);
    throw internalServerError("invalid code config response");
  }
  const secs = (raw as { cronIntervalSecs?: unknown }).cronIntervalSecs;
  return typeof secs === "number" && Number.isFinite(secs) && secs > 0
    ? secs
    : null;
}
