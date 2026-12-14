import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { nowSecs, type ObjStore } from "./obj-store.js";

/**
 * The `kind` discriminator for the two singleton context documents.
 *
 * Mirrors `ObjMeta::SYS_CTX_SETUP` (`x`) and `ObjMeta::SYS_CTX_CONFIG` (`d`)
 * in `rs/voidmerge/src/obj.rs`, minus the sys-prefix encoding: these documents
 * are stored directly in the `ctx_doc` table rather than routed through the
 * generic object store (which would cost an R2 Class B read per lookup).
 */
const SETUP_KIND = "setup";
const CONFIG_KIND = "config";

/**
 * Coerce a D1 BLOB value into a `Uint8Array`.
 *
 * D1 exposes BLOBs as `ArrayBuffer`; tolerate the array/view shapes too.
 */
function toBytes(value: ArrayBuffer | ArrayBufferView | number[]): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(value);
}

/**
 * Upsert a singleton context document.
 *
 * `created` is stamped with the host's strictly-increasing time, mirroring the
 * old object-store path (kept only for ordering/debugging; the document itself
 * is keyed by `(ctx, kind)`).
 */
async function putDoc(
  store: ObjStore,
  kind: string,
  ctx: string,
  data: Uint8Array,
): Promise<void> {
  await store.db
    .prepare(
      `INSERT INTO ctx_doc (ctx, kind, created, data)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (ctx, kind) DO UPDATE SET
         created = excluded.created,
         data = excluded.data`,
    )
    .bind(ctx, kind, nowSecs(), data)
    .run();
}

/**
 * Read a singleton context document's raw MessagePack payload, or `null`.
 */
async function getDoc(
  store: ObjStore,
  kind: string,
  ctx: string,
): Promise<Uint8Array | null> {
  const row = await store.db
    .prepare("SELECT data FROM ctx_doc WHERE ctx = ? AND kind = ?")
    .bind(ctx, kind)
    .first<{ data: ArrayBuffer | ArrayBufferView | number[] | null }>();
  if (!row || row.data === null) {
    return null;
  }
  return toBytes(row.data);
}

/**
 * A raw context document, with its `created` stamp.
 */
export interface CtxDocRow {
  /** The document's `created` timestamp. */
  created: number;
  /** The document's raw MessagePack payload. */
  data: Uint8Array;
}

/**
 * Read a singleton context document's raw payload and `created` stamp, or
 * `null` when none exists.
 *
 * Used by the streaming backup path, which must surface the stored `created`.
 */
export async function getCtxDoc(
  store: ObjStore,
  kind: string,
  ctx: string,
): Promise<CtxDocRow | null> {
  const row = await store.db
    .prepare("SELECT created, data FROM ctx_doc WHERE ctx = ? AND kind = ?")
    .bind(ctx, kind)
    .first<{
      created: number;
      data: ArrayBuffer | ArrayBufferView | number[] | null;
    }>();
  if (!row || row.data === null) {
    return null;
  }
  return { created: row.created, data: toBytes(row.data) };
}

/**
 * Upsert a singleton context document with an explicit `created` stamp.
 *
 * Used by the streaming restore path, which must preserve the backed-up
 * timestamp rather than stamping the current time. Mirrors `MemIndex::put`:
 * the incumbent is kept unless the incoming `created` is strictly greater, so a
 * restore is a merge rather than an unconditional overwrite.
 */
export async function setCtxDoc(
  store: ObjStore,
  kind: string,
  ctx: string,
  created: number,
  data: Uint8Array,
): Promise<void> {
  await store.db
    .prepare(
      `INSERT INTO ctx_doc (ctx, kind, created, data)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (ctx, kind) DO UPDATE SET
         created = excluded.created,
         data = excluded.data
       WHERE ctx_doc.created < excluded.created`,
    )
    .bind(ctx, kind, created, data)
    .run();
}

/**
 * Store a context setup document.
 *
 * Mirrors `ObjWrap::set_ctx_setup`: the MessagePack-encoded setup replaces any
 * previous one for the context.
 */
export async function setCtxSetup(
  store: ObjStore,
  setup: CtxSetup,
): Promise<void> {
  await putDoc(store, SETUP_KIND, setup.c, setup.toMsgpack());
}

/**
 * Store a context config document.
 *
 * Mirrors `ObjWrap::set_ctx_config`: the MessagePack-encoded config replaces
 * any previous one for the context.
 */
export async function setCtxConfig(
  store: ObjStore,
  config: CtxConfig,
): Promise<void> {
  await putDoc(store, CONFIG_KIND, config.c, config.toMsgpack());
}

/**
 * Delete a context's setup and config documents.
 *
 * Idempotent: deleting a context with no documents is a no-op. Mirrors the
 * `x/`/`d/` removals in the Rust `Server::ctx_delete`.
 */
export async function rmCtxDocs(store: ObjStore, ctx: string): Promise<void> {
  await store.db.prepare("DELETE FROM ctx_doc WHERE ctx = ?").bind(ctx).run();
}

/**
 * Read the context setup document for `ctx`, or `null` when none exists.
 */
export async function getCtxSetup(
  store: ObjStore,
  ctx: string,
): Promise<CtxSetup | null> {
  const data = await getDoc(store, SETUP_KIND, ctx);
  return data === null ? null : CtxSetup.fromMsgpack(data);
}

/**
 * Read the context config document for `ctx`, or `null` when none exists.
 */
export async function getCtxConfig(
  store: ObjStore,
  ctx: string,
): Promise<CtxConfig | null> {
  const data = await getDoc(store, CONFIG_KIND, ctx);
  return data === null ? null : CtxConfig.fromMsgpack(data);
}

/**
 * List every context that has any stored document (setup or config).
 *
 * A context exists if it has either document (matching `requireCtxAdmin` and
 * `ObjWrap::list_ctx_all`). Used by the scheduler to discover contexts,
 * including any written out of band.
 */
export async function listCtxAll(store: ObjStore): Promise<string[]> {
  const res = await store.db
    .prepare("SELECT DISTINCT ctx FROM ctx_doc")
    .all<{ ctx: string }>();
  return res.results.map((r) => r.ctx);
}
