import {
  formatObjMeta,
  ObjGetResponse,
  ObjListResponse,
} from "@voidmerge/voidmerge-types";
import type { Context } from "hono";
import { requireCtxAdmin } from "../auth.js";
import { putCtxObject } from "../ctx-obj.js";
import { requestDocsMemo } from "../ctx-store.js";
import { badRequest } from "../errors.js";
import { log } from "../log.js";
import { recordMeter } from "../meter.js";
import { objGet, objList, type ObjStore } from "../obj-store.js";
import type { App } from "../types.js";

/**
 * Content type for MessagePack-encoded response bodies.
 */
const MSGPACK = "application/msgpack";

/**
 * Copy `bytes` into an `ArrayBuffer`-backed `Uint8Array`.
 *
 * `msgpackr` returns a view over a possibly-shared buffer; Hono's `c.body`
 * requires a `Uint8Array<ArrayBuffer>`.
 */
export function toBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

/**
 * The object store backing the current request's bindings.
 */
function store(c: Context<{ Bindings: Env }>): ObjStore {
  return { db: c.env.DB_CTX, bucket: c.env.R2_OBJ };
}

/**
 * A ctx-scoped `VmOps` loopback stub, so the admin obj-put route runs the
 * context's object check exactly as the guest capability path does.
 *
 * `ctx.exports` is typed on the generated `ExecutionContext`; Hono's context
 * exposes the same object, so bridge the two ambient typings.
 */
function vmOps(c: Context<{ Bindings: Env }>, ctx: string): unknown {
  const execution = c.executionCtx as unknown as {
    exports: { VmOps(options: { props: { ctx: string } }): unknown };
  };
  return execution.exports.VmOps({ props: { ctx } });
}

/**
 * Parse a numeric query parameter, mirroring `axum`'s `Query` extraction:
 * an absent value uses `def`, while a present-but-non-numeric value is a 400.
 */
function queryNum(name: string, raw: string | undefined, def: number): number {
  if (raw === undefined) {
    return def;
  }
  if (raw.trim().length === 0) {
    throw badRequest(`invalid query parameter: ${name}`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw badRequest(`invalid query parameter: ${name}`);
  }
  return n;
}

/**
 * Read the shared `created-gt`/`limit` list query parameters.
 *
 * `limit` is clamped to `0..=1000` and floored, matching `ObjListQuery` in
 * `rs/voidmerge/src/http_server.rs`.
 */
export function listQuery(c: Context<{ Bindings: Env }>): {
  createdGt: number;
  limit: number;
} {
  const createdGt = queryNum("created-gt", c.req.query("created-gt"), 0);
  const rawLimit = queryNum("limit", c.req.query("limit"), 1000);
  const limit = Math.floor(Math.min(1000, Math.max(0, rawLimit)));
  return { createdGt, limit };
}

/**
 * List object metadata for the request's context and app-path prefix.
 *
 * Mirrors `Server::obj_list`: objects are the `c/{ctx}` partition, filtered by
 * `app_path` prefix; an empty prefix lists every app path for the context.
 */
async function handleList(
  c: Context<{ Bindings: Env }>,
  appPathPrefix: string,
): Promise<Response> {
  const { createdGt, limit } = listQuery(c);
  const ctx = c.req.param("ctx") ?? "";

  log.diag(`obj-list ctx=${ctx} prefix=${appPathPrefix} limit=${limit}`);
  const metaList = await objList(
    store(c),
    { sysPrefix: "c", ctx, appPathPrefix },
    createdGt,
    limit,
  );

  // Meter egress: the sum of the returned meta path lengths, mirroring
  // `Server::obj_list` (`server.rs`).
  const metaBytes = metaList.reduce((sum, meta) => sum + meta.length, 0);
  const meterPromise = recordMeter(c.env, ctx, "egress_byte", metaBytes);
  if (meterPromise) {
    c.executionCtx.waitUntil(meterPromise);
  }

  return c.body(toBody(new ObjListResponse({ metaList }).toMsgpack()), 200, {
    "Content-Type": MSGPACK,
  });
}

/**
 * Register the context object-store routes (all ctxadmin).
 *
 * - `GET /:ctx/_vm_/obj-list[/]`              - list all metadata
 * - `GET /:ctx/_vm_/obj-list/:app_path_prefix` - list by app-path prefix
 * - `GET /:ctx/_vm_/obj-get/:app_path`        - fetch metadata + raw data
 * - `PUT /:ctx/_vm_/obj-put/:path{.+}`        - store raw data
 */
export function registerObjectStore(app: App): void {
  app.get("/:ctx/_vm_/obj-list", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    return handleList(c, "");
  });

  app.get("/:ctx/_vm_/obj-list/", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    return handleList(c, "");
  });

  app.get("/:ctx/_vm_/obj-list/:app_path_prefix", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    return handleList(c, c.req.param("app_path_prefix"));
  });

  app.get("/:ctx/_vm_/obj-get/:app_path", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    const ctx = c.req.param("ctx");
    const appPath = c.req.param("app_path");

    log.diag(`obj-get ctx=${ctx} appPath=${appPath}`);
    // Only the `(sys_prefix, ctx, app_path)` identity is used for the lookup;
    // the returned meta is the one stored on write.
    const lookup = formatObjMeta({
      sysPrefix: "c",
      ctx,
      appPath,
      createdSecs: 0,
      expiresSecs: 0,
      byteLength: 0,
    });

    const { meta, data } = await objGet(store(c), lookup);

    // Meter egress: the stored meta + payload bytes, mirroring
    // `Server::obj_get` (`server.rs`).
    const meterPromise = recordMeter(
      c.env,
      ctx,
      "egress_byte",
      meta.length + data.length,
    );
    if (meterPromise) {
      c.executionCtx.waitUntil(meterPromise);
    }

    return c.body(toBody(new ObjGetResponse({ meta, data }).toMsgpack()), 200, {
      "Content-Type": MSGPACK,
    });
  });

  app.put("/:ctx/_vm_/obj-put/:path{.+}", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    const ctx = c.req.param("ctx");
    const path = c.req.param("path");
    const data = new Uint8Array(await c.req.arrayBuffer());

    log.diag(`obj-put ctx=${ctx} path=${path} bytes=${data.length}`);
    // Route through the shared obj-put chokepoint so the context's object check
    // runs here too (it was previously skipped on this admin route). An
    // explicit/zero `created` is handled per `Server::obj_put`.
    const meta = await putCtxObject({
      env: c.env,
      ctx,
      rawMeta: `c/${ctx}/${path}`,
      data,
      preserveCreated: true,
      ops: vmOps(c, ctx),
      // Reuse the documents `requireCtxAdmin` just loaded for this request.
      memo: requestDocsMemo(c),
    });
    return c.text(meta);
  });
}
