import {
  formatObjMeta,
  ObjGetResponse,
  ObjListResponse,
  parseObjMeta,
} from "@voidmerge/voidmerge-types";
import type { Context } from "hono";
import { requireCtxAdmin } from "../auth.js";
import { badRequest } from "../errors.js";
import {
  nowSecs,
  objGet,
  objList,
  objPut,
  safeStr,
  type ObjStore,
} from "../obj-store.js";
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
function toBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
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
function listQuery(c: Context<{ Bindings: Env }>): {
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
 * The store prefix mirrors `Server::obj_list`: `c/{ctx}/{prefix}`, so an empty
 * prefix yields the trailing-slash form `c/{ctx}/`.
 */
async function handleList(
  c: Context<{ Bindings: Env }>,
  appPathPrefix: string,
): Promise<Response> {
  const { createdGt, limit } = listQuery(c);
  const ctx = c.req.param("ctx");
  const prefix = `c/${ctx}/${appPathPrefix}`;

  const metaList = await objList(store(c), prefix, createdGt, limit);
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
    return c.body(toBody(new ObjGetResponse({ meta, data }).toMsgpack()), 200, {
      "Content-Type": MSGPACK,
    });
  });

  app.put("/:ctx/_vm_/obj-put/:path{.+}", async (c) => {
    await requireCtxAdmin(c, c.req.param("ctx"));
    const ctx = c.req.param("ctx");
    const path = c.req.param("path");
    const data = new Uint8Array(await c.req.arrayBuffer());

    const rawMeta = `c/${ctx}/${path}`;
    const { appPath, createdSecs, expiresSecs } = parseObjMeta(rawMeta);
    safeStr(appPath);

    // Mirror `Server::obj_put`: an unspecified/zero `created` is stamped with
    // the current time; otherwise the literal path segment is preserved.
    const createdRaw = rawMeta.split("/")[3] ?? "";
    const created = createdSecs < 1 ? String(nowSecs()) : createdRaw;

    const meta = `c/${ctx}/${appPath}/${created}/${expiresSecs}/${data.length}`;
    await objPut(store(c), meta, data);
    return c.text(meta);
  });
}
