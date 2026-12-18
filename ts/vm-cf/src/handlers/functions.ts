import type { Context } from "hono";
import { getCtxDocs, requestDocsMemo } from "../ctx-store.js";
import { notFound } from "../errors.js";
import { DEFAULT_HEAP_BYTES, runFn } from "../fn-runner.js";
import { log } from "../log.js";
import type { ObjStore } from "../obj-store.js";
import { withEuCountryHeader } from "../region.js";
import type { App } from "../types.js";

/**
 * The object store backing the current request's bindings.
 */
function store(c: Context<{ Bindings: Env }>): ObjStore {
  return { db: c.env.DB_CTX, bucket: c.env.R2_OBJ };
}

/**
 * Collect the request headers into a plain, lowercased record.
 *
 * Matches the Rust server, whose `HeaderMap` keys are lowercased.
 */
function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * Handle a single context function invocation.
 *
 * Mirrors `route_fn`/`route_fn_def` and `Server::fn_req`
 * (`rs/voidmerge/src/http_server.rs`, `server.rs`): an unknown context is a
 * 404; the empty body is passed as `undefined`; the target code is executed in
 * a sandboxed dynamic worker and its `fnResOk` becomes the response.
 */
async function handleFn(
  c: Context<{ Bindings: Env }>,
  ctx: string,
  path: string,
): Promise<Response> {
  // Breadcrumbs around each fallible step: if a non-HttpError is thrown here,
  // the last line logged before the failure identifies the step.
  log.diag(`fn start ctx=${ctx} ${c.req.method} /${path}`);

  // One statement loads both documents (previously two sequential reads); a
  // missing config means an unknown context.
  const { config, setup } = await getCtxDocs(store(c), ctx, requestDocsMemo(c));
  if (config === null) {
    throw notFound(`invalid context: ${ctx}`);
  }
  log.diag(`fn ctx=${ctx} config loaded`);

  // The timeout comes from the context setup; absent setup falls back to the
  // server default (10s).
  const timeoutSecs = setup?.t ?? 10.0;
  log.diag(`fn ctx=${ctx} setup loaded (timeout=${timeoutSecs}s)`);

  const buf = await c.req.arrayBuffer();
  const body = buf.byteLength > 0 ? new Uint8Array(buf) : undefined;

  // `ctx.exports` is typed on the generated `ExecutionContext`; Hono's context
  // exposes the same object, so bridge the two ambient typings.
  const execution = c.executionCtx as unknown as {
    exports: { VmOps(options: { props: { ctx: string } }): unknown };
  };
  log.diag(`fn ctx=${ctx} minting VmOps`);
  const ops = execution.exports.VmOps({ props: { ctx } });

  return await runFn({
    env: c.env,
    ops,
    ctx,
    config,
    timeoutSecs,
    heapBytes: setup?.h ?? DEFAULT_HEAP_BYTES,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    method: c.req.method,
    path,
    headers: withEuCountryHeader(headerRecord(c.req.raw.headers), c.req.raw),
    body,
  });
}

/**
 * Register the context function-invocation routes.
 *
 * These are the catch-all routes: they must be registered *after* every
 * reserved `_vm_` route so that those take precedence.
 *
 * - `GET|PUT /:ctx`         - invoke at the context root
 * - `GET|PUT /:ctx/`        - trailing-slash variant
 * - `GET|PUT /:ctx/:path{.+}` - invoke with a sub-path
 */
export function registerFunctions(app: App): void {
  app.all("/:ctx", (c) => handleFn(c, c.req.param("ctx"), ""));
  app.all("/:ctx/", (c) => handleFn(c, c.req.param("ctx"), ""));
  app.all("/:ctx/:path{.+}", (c) =>
    handleFn(c, c.req.param("ctx"), c.req.param("path")),
  );
}
