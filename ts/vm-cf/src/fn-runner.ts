import type { CtxConfig } from "@voidmerge/voidmerge-types";
import { internalServerError } from "./errors.js";

/**
 * Compatibility date used for dynamically loaded workers.
 *
 * Kept in sync with the host's own `compatibilityDate` in
 * `cloudflare.config.ts`; features such as `ctx.exports` loopback bindings
 * require a recent enough date.
 */
const COMPATIBILITY_DATE = "2026-12-07";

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
const RUNNER_VERSION = 1;

/**
 * The fixed wrapper module loaded into every dynamic worker.
 *
 * It imports the context's user code (a script-style IIFE bundle that assigns
 * `globalThis.vm`), installs the `globalThis.VM` capability object, and
 * dispatches a single invocation to `globalThis.vm`. The object check
 * (`objCheckReq`) is run *inside* the sandbox, before the host stores anything,
 * matching the Rust server's `op_obj_put`.
 */
const WRAPPER = `
import 'user-code';
import { WorkerEntrypoint } from 'cloudflare:workers';

export class Code extends WorkerEntrypoint {
  async fn(req) {
    try {
      const ops = this.env.VM_OPS;
      const ctx = this.env.CTX;
      const codeEnv = this.env.CODE_ENV;

      const runCheck = async (meta, data) => {
        const r = await globalThis.vm({ type: 'objCheckReq', data, meta });
        if (!r || r.type !== 'objCheckResOk') {
          throw new Error('object check failed');
        }
      };

      globalThis.VM = {
        ctx: () => ctx,
        env: () => codeEnv,
        objGet: (input) => ops.objGet(input),
        objRm: (input) => ops.objRm(input),
        objList: (input) => ops.objList(input),
        objPut: async (input) => {
          const meta = await ops.objNorm(input);
          await runCheck(meta, input.data);
          return await ops.objPut({ meta, data: input.data });
        },
        msgNew: () => ops.msgNew(),
        msgList: () => ops.msgList(),
        msgSend: (input) => ops.msgSend(input),
      };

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
    } catch (err) {
      // Return a structured error rather than letting the rejection cross the
      // RPC boundary, which workerd reports as an "uncaught exception".
      return {
        type: 'fnError',
        message: err && err.message ? String(err.message) : String(err),
      };
    }
  }
}
`;

/**
 * Inputs to a single context function invocation.
 */
export interface RunFnInput {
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
 * The RPC shape exposed by the generated `Code` entrypoint.
 */
interface CodeEntrypoint {
  fn(req: {
    method: string;
    path: string;
    body?: Uint8Array;
    headers: Record<string, string>;
  }): Promise<unknown>;
}

/**
 * Hash the context, code, environment, and runner version into a cache key.
 *
 * The loader caches isolates by this name, so any change to the context's code
 * (or the wrapper itself) must produce a distinct key, or stale code would be
 * served forever.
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
function toResponse(raw: unknown): Response {
  if (raw !== null && typeof raw === "object") {
    const kind = (raw as { type?: unknown }).type;
    if (kind === "fnError") {
      const message = (raw as { message?: unknown }).message;
      throw internalServerError(
        typeof message === "string" ? message : "fn error",
      );
    }
    if (kind !== "fnResOk") {
      throw internalServerError("invalid fn response");
    }
  } else {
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
 * Run one context function invocation in a sandboxed dynamic worker.
 *
 * The worker is cached by a content-derived key and has no outbound network
 * access. Its only capabilities are the ctx-scoped {@link VmOps} stub and the
 * context's code environment.
 */
export async function runFn(input: RunFnInput): Promise<Response> {
  const { env, ops, ctx, config, timeoutSecs, method, path } = input;
  const { headers, body } = input;

  const name = await cacheKey(ctx, config, timeoutSecs);
  const worker = env.LOADER.get(name, () =>
    workerCode(ctx, config, ops, timeoutSecs),
  );

  const entry = worker.getEntrypoint("Code") as unknown as CodeEntrypoint;
  const raw = await entry.fn({ method, path, body, headers });

  return toResponse(raw);
}
