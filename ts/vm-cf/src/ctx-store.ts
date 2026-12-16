import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { toBytes } from "./bytes.js";
import { notFound } from "./errors.js";
import {
  base64UrlNoPad,
  MAX_INLINE_BYTES,
  nowSecs,
  type ObjStore,
} from "./obj-store.js";

/**
 * The `kind` discriminator for the two singleton context documents.
 *
 * Mirrors `ObjMeta::SYS_CTX_SETUP` (`x`) and `ObjMeta::SYS_CTX_CONFIG` (`d`)
 * in `rs/voidmerge/src/obj.rs`, minus the sys-prefix encoding: these documents
 * have their own `ctx_doc` row per `(ctx, kind)`. Payloads at most
 * {@link MAX_INLINE_BYTES} stay inline in `data`; larger ones (a config's code
 * bundle, say) are spilled to the content-addressed R2 bucket and referenced by
 * `r2_key`, mirroring the `obj` table.
 */
const SETUP_KIND = "setup";
const CONFIG_KIND = "config";

/**
 * Compute the content-addressed R2 key for a context document's payload.
 *
 * Mirrors {@link objKey} (`obj-store.ts`): `base64url(sha256(identity ‖ data))`.
 * The identity includes `created` (like `objKey`'s meta, which embeds
 * `createdSecs`), so two writes of the same content at different timestamps get
 * distinct keys.
 *
 * That distinctness is load-bearing, not just hygiene: `setCtxDoc` deletes its
 * own blob when its conditional upsert loses, on the assumption that a losing
 * write's key is never the winner's key. With a `created`-less key, a later
 * winner writing identical content would reuse the loser's key and inherit a
 * just-deleted blob. `ctx`/`kind` are also part of the hash so distinct
 * documents can never collide, and the `ctx-doc/` prefix keeps these keys out of
 * the `obj/` namespace in the shared bucket.
 */
async function ctxDocKey(
  ctx: string,
  kind: string,
  created: number,
  data: Uint8Array,
): Promise<string> {
  const prefix = new TextEncoder().encode(`${ctx}\0${kind}\0${created}\0`);
  const buf = new Uint8Array(prefix.length + data.length);
  buf.set(prefix, 0);
  buf.set(data, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return `ctx-doc/${base64UrlNoPad(digest)}`;
}

/**
 * A raw `ctx_doc` payload column pair, as selected from D1.
 */
interface CtxDocDataRow {
  data: ArrayBuffer | ArrayBufferView | number[] | null;
  r2_key: string | null;
}

/**
 * Resolve a context document's payload bytes.
 *
 * Reads the inline `data` column, or fetches the spilled blob named by
 * `r2_key`. Returns `null` only when neither holds a payload. Throws when the
 * row points at an R2 blob that no longer exists (data loss, not a miss).
 */
async function readCtxDocData(
  store: ObjStore,
  row: CtxDocDataRow,
): Promise<Uint8Array | null> {
  if (row.r2_key !== null) {
    const obj = await store.bucket.get(row.r2_key);
    if (obj === null) {
      throw notFound(`Could not locate ctx_doc blob: ${row.r2_key}`);
    }
    return new Uint8Array(await obj.arrayBuffer());
  }
  if (row.data === null) {
    return null;
  }
  return toBytes(row.data);
}

/**
 * The decoded singleton context documents for a context.
 *
 * Either field is `null` when that document is not stored. Both `CtxSetup` and
 * `CtxConfig` freeze their instances, so a decoded set is safe to share across
 * requests.
 */
export interface CtxDocs {
  setup: CtxSetup | null;
  config: CtxConfig | null;
}

/**
 * A memo entry: the decoded documents and the write-epoch they were read at.
 *
 * {@link getCtxDocs} treats an entry as valid only while its epoch matches the
 * current {@link writeEpoch}, so a write in this isolate invalidates every
 * outstanding memo entry (see {@link invalidateCtxDocs}).
 */
interface MemoEntry {
  docs: CtxDocs;
  epoch: number;
}

/**
 * A per-request memo of decoded context documents, keyed by context.
 *
 * See {@link requestDocsMemo} and {@link getCtxDocs}.
 */
export type CtxDocsMemo = Map<string, MemoEntry>;

/**
 * Monotonic counter bumped by every write.
 *
 * A per-request memo can be populated before a write and read after it; gating
 * memo hits on the epoch keeps a stale entry from being served. Bumping on any
 * write (rather than per context) over-invalidates memos slightly, which is
 * harmless because a memo only ever covers one request.
 */
let writeEpoch = 0;

/**
 * How long a decoded document set stays in the isolate-level cache, in
 * milliseconds.
 *
 * Context documents change rarely (only via the admin routes), so a short TTL
 * collapses the repeated per-request lookups on the hot paths (`handleFn`,
 * `requireCtxAdmin`, `putCtxObject`). The trade-off is bounded staleness: a
 * config/setup change made in another isolate (or colo) is observed within this
 * window. Writes made in *this* isolate invalidate immediately (see
 * {@link invalidateCtxDocs}).
 *
 * A *missing* document set (both fields `null`) is cached on the same terms, so
 * a context created in another isolate is not visible here until the entry
 * expires or is invalidated — the same window, applied to negative results.
 */
const DOC_CACHE_TTL_MS = 60_000;

/**
 * Upper bound on cached contexts per isolate.
 *
 * Bounds memory if a deployment hosts very many contexts. Expired entries are
 * dropped first, then the least-recently inserted, once the bound is exceeded.
 */
const DOC_CACHE_MAX = 1024;

/** A cache entry: the decoded docs and the time they go stale. */
interface DocCacheEntry {
  docs: CtxDocs;
  expires: number;
}

/** Isolate-level cache of decoded context documents, keyed by context. */
const docCache = new Map<string, DocCacheEntry>();

/**
 * Per-request memos, keyed by the request-scoped Hono context object.
 *
 * A `WeakMap` so a finished request's memo is collectable; nothing else keeps
 * the context object alive.
 */
const requestMemos = new WeakMap<object, CtxDocsMemo>();

/**
 * The per-request memo of decoded context documents for `scope`.
 *
 * Callers within one request (for example `requireCtxAdmin` and the
 * `putCtxObject` it authorizes) pass the same `scope` so a document set is
 * decoded at most once per request, independent of the isolate-level cache.
 *
 * Entries are gated on {@link writeEpoch}, so a write within the request
 * invalidates any memo entry it could have made stale.
 */
export function requestDocsMemo(scope: object): CtxDocsMemo {
  let memo = requestMemos.get(scope);
  if (memo === undefined) {
    memo = new Map();
    requestMemos.set(scope, memo);
  }
  return memo;
}

/**
 * Drop the isolate-level cache for `ctx`.
 *
 * Called by every write path so a write is immediately visible to later reads
 * in the same isolate. Also bumps {@link writeEpoch}, invalidating any
 * per-request memo entry that predates the write. Other isolates converge
 * within {@link DOC_CACHE_TTL_MS}.
 */
export function invalidateCtxDocs(ctx: string): void {
  writeEpoch++;
  docCache.delete(ctx);
}

/**
 * Drop the entire isolate-level cache.
 *
 * A test/operational seam; the production write paths use
 * {@link invalidateCtxDocs}.
 */
export function clearCtxDocsCache(): void {
  docCache.clear();
}

/** Return the cached docs for `ctx`, or `null` on a miss or expiry. */
function cacheGet(ctx: string): CtxDocs | null {
  const entry = docCache.get(ctx);
  if (entry === undefined) {
    return null;
  }
  if (entry.expires <= Date.now()) {
    docCache.delete(ctx);
    return null;
  }
  return entry.docs;
}

/** Store `docs` for `ctx`, evicting stale/old entries when over the bound. */
function cachePut(ctx: string, docs: CtxDocs): void {
  // Delete first so a refreshed context moves to the tail; Map preserves
  // insertion order, which is used here as recency.
  docCache.delete(ctx);
  docCache.set(ctx, { docs, expires: Date.now() + DOC_CACHE_TTL_MS });
  if (docCache.size <= DOC_CACHE_MAX) {
    return;
  }
  const now = Date.now();
  for (const [key, entry] of docCache) {
    if (entry.expires <= now) {
      docCache.delete(key);
    }
  }
  while (docCache.size > DOC_CACHE_MAX) {
    const oldest = docCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    docCache.delete(oldest);
  }
}

/**
 * Load a context's singleton documents from D1 in a single statement.
 *
 * `ctx_doc`'s primary key is `(ctx, kind)`, so `WHERE ctx = ?` is a bounded
 * range seek (at most two rows) rather than a scan.
 */
async function loadCtxDocs(store: ObjStore, ctx: string): Promise<CtxDocs> {
  const res = await store.db
    .prepare("SELECT kind, data, r2_key FROM ctx_doc WHERE ctx = ?")
    .bind(ctx)
    .all<{
      kind: string;
      data: ArrayBuffer | ArrayBufferView | number[] | null;
      r2_key: string | null;
    }>();

  // Resolve the (at most two) rows' payloads in parallel: a spilled document
  // costs one R2 Class B read, but only on a cache miss (see `getCtxDocs`).
  const resolved = await Promise.all(
    res.results.map(async (row) => ({
      kind: row.kind,
      bytes: await readCtxDocData(store, row),
    })),
  );

  let setup: CtxSetup | null = null;
  let config: CtxConfig | null = null;
  for (const { kind, bytes } of resolved) {
    if (bytes === null) {
      continue;
    }
    if (kind === SETUP_KIND) {
      setup = CtxSetup.fromMsgpack(bytes);
    } else if (kind === CONFIG_KIND) {
      config = CtxConfig.fromMsgpack(bytes);
    }
  }
  return { setup, config };
}

/**
 * Read a context's singleton documents, resolving from the per-request memo,
 * the isolate-level cache, or D1 (populating both).
 *
 * The single statement replaces the previous pair of `getCtxSetup`/
 * `getCtxConfig` lookups, halving the round trips on every hot path.
 *
 * @param memo Optional per-request memo (see {@link requestDocsMemo}); when
 *   given, a hit is returned without consulting the isolate cache or D1.
 */
export async function getCtxDocs(
  store: ObjStore,
  ctx: string,
  memo?: CtxDocsMemo,
): Promise<CtxDocs> {
  const memoHit = memo?.get(ctx);
  if (memoHit !== undefined && memoHit.epoch === writeEpoch) {
    return memoHit.docs;
  }

  const cached = cacheGet(ctx);
  if (cached !== null) {
    memo?.set(ctx, { docs: cached, epoch: writeEpoch });
    return cached;
  }

  const docs = await loadCtxDocs(store, ctx);
  cachePut(ctx, docs);
  memo?.set(ctx, { docs, epoch: writeEpoch });
  return docs;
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
  // Small payloads stay inline in D1; larger ones spill to R2. Empty payloads
  // are inline (the `data` column is NOT NULL). Mirrors `objPut`. Stamp
  // `created` once and use it for both the key and the row, so the key is
  // reproducible for this write.
  const inline = data.length <= MAX_INLINE_BYTES;
  const created = nowSecs();
  const key = inline ? null : await ctxDocKey(ctx, kind, created, data);

  const existing = await store.db
    .prepare("SELECT r2_key FROM ctx_doc WHERE ctx = ? AND kind = ?")
    .bind(ctx, kind)
    .first<{ r2_key: string | null }>();

  // Skip the R2 write when the same content-addressed blob is already there.
  if (key !== null && existing?.r2_key !== key) {
    await store.bucket.put(key, data);
  }

  // Read the incumbent and upsert in one transaction (as `objPut` does), so the
  // `oldKey` cleaned up below is the key the row held when the upsert ran, not
  // a stale out-of-transaction pre-read.
  const [old] = await store.db.batch<{ r2_key: string | null }>([
    store.db
      .prepare("SELECT r2_key FROM ctx_doc WHERE ctx = ? AND kind = ?")
      .bind(ctx, kind),
    store.db
      .prepare(
        `INSERT INTO ctx_doc (ctx, kind, created, data, r2_key, byte_length)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (ctx, kind) DO UPDATE SET
           created = excluded.created,
           data = excluded.data,
           r2_key = excluded.r2_key,
           byte_length = excluded.byte_length`,
      )
      .bind(
        ctx,
        kind,
        created,
        inline ? data : new Uint8Array(0),
        key,
        data.length,
      ),
  ]);

  const oldKey = old.results[0]?.r2_key ?? null;
  if (oldKey !== null && oldKey !== key) {
    await store.bucket.delete(oldKey);
  }
  invalidateCtxDocs(ctx);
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
    .prepare(
      "SELECT created, data, r2_key FROM ctx_doc WHERE ctx = ? AND kind = ?",
    )
    .bind(ctx, kind)
    .first<{
      created: number;
      data: ArrayBuffer | ArrayBufferView | number[] | null;
      r2_key: string | null;
    }>();
  if (!row) {
    return null;
  }
  const data = await readCtxDocData(store, row);
  if (data === null) {
    return null;
  }
  return { created: row.created, data };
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
  // Same inline/spill placement as `putDoc`. `created` is part of the key (see
  // `ctxDocKey`), so a loser's key can never equal a later winner's key.
  const inline = data.length <= MAX_INLINE_BYTES;
  const key = inline ? null : await ctxDocKey(ctx, kind, created, data);

  const existing = await store.db
    .prepare("SELECT r2_key FROM ctx_doc WHERE ctx = ? AND kind = ?")
    .bind(ctx, kind)
    .first<{ r2_key: string | null }>();

  if (key !== null && existing?.r2_key !== key) {
    await store.bucket.put(key, data);
  }

  // Read the incumbent and run the conditional upsert in one transaction, so a
  // loser observes the winner's committed `r2_key` (as `objPut` does). With a
  // lone out-of-transaction pre-read, a loser could compare its key against a
  // stale incumbent and delete a content-addressed blob the winning row still
  // references. `RETURNING` distinguishes a winning upsert from one the
  // `created` guard rejected.
  const [old, upsert] = await store.db.batch<{ r2_key: string | null }>([
    store.db
      .prepare("SELECT r2_key FROM ctx_doc WHERE ctx = ? AND kind = ?")
      .bind(ctx, kind),
    store.db
      .prepare(
        `INSERT INTO ctx_doc (ctx, kind, created, data, r2_key, byte_length)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (ctx, kind) DO UPDATE SET
           created = excluded.created,
           data = excluded.data,
           r2_key = excluded.r2_key,
           byte_length = excluded.byte_length
         WHERE ctx_doc.created < excluded.created
         RETURNING r2_key`,
      )
      .bind(
        ctx,
        kind,
        created,
        inline ? data : new Uint8Array(0),
        key,
        data.length,
      ),
  ]);

  const oldKey = old.results[0]?.r2_key ?? null;
  const won = upsert.results.length > 0;
  if (won) {
    if (oldKey !== null && oldKey !== key) {
      await store.bucket.delete(oldKey);
    }
  } else if (key !== null && key !== oldKey) {
    // The incumbent kept its row; drop the blob the losing write created.
    await store.bucket.delete(key);
  }
  invalidateCtxDocs(ctx);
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
  const res = await store.db
    .prepare("DELETE FROM ctx_doc WHERE ctx = ? RETURNING r2_key")
    .bind(ctx)
    .all<{ r2_key: string | null }>();

  const keys = res.results
    .map((r) => r.r2_key)
    .filter((k): k is string => k !== null && k.length > 0);
  if (keys.length > 0) {
    await store.bucket.delete(keys);
  }
  invalidateCtxDocs(ctx);
}

/**
 * Read the context setup document for `ctx`, or `null` when none exists.
 */
export async function getCtxSetup(
  store: ObjStore,
  ctx: string,
): Promise<CtxSetup | null> {
  return (await getCtxDocs(store, ctx)).setup;
}

/**
 * Read the context config document for `ctx`, or `null` when none exists.
 */
export async function getCtxConfig(
  store: ObjStore,
  ctx: string,
): Promise<CtxConfig | null> {
  return (await getCtxDocs(store, ctx)).config;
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
