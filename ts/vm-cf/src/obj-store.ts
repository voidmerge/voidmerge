import { parseObjMeta, type ObjMeta } from "@voidmerge/voidmerge-types";
import { toBytes } from "./bytes.js";
import { badRequest, notFound } from "./errors.js";

/**
 * The bindings backing an object store.
 */
export interface ObjStore {
  /** D1 database holding the object index (mirrors `MemIndex`). */
  db: D1Database;
  /** R2 bucket holding content-addressed payload bytes. */
  bucket: R2Bucket;
}

/**
 * Maximum non-empty payload size (bytes) stored inline in the D1
 * `obj.small_blob` column rather than R2.
 *
 * Chosen at put time. Small payloads are inlined to avoid an R2 Class B
 * operation and the extra round trip of a separate R2 fetch on every read.
 * Larger payloads keep the content-addressed R2 path; empty payloads are stored
 * in neither. Rows written before this existed have `small_blob IS NULL` and
 * keep reading from R2 until they are re-put.
 *
 * The same threshold governs `ctx_doc` payloads (see `ctx-store.ts`): context
 * documents larger than this spill to R2 rather than bloating D1.
 *
 * NOTE: `migrations/0002_obj_inline_blob.sql` and
 * `migrations/0003_ctx_doc_inline_blob.sql` document this threshold; keep them
 * in sync if it changes.
 */
export const MAX_INLINE_BYTES = 1024;

/**
 * A row of the `obj` index table.
 */
interface ObjRow {
  meta: ObjMeta;
  byte_length: number;
  r2_key: string | null;
  small_blob: ArrayBuffer | ArrayBufferView | number[] | null;
}

let lastNow = 0;

/**
 * Current system time as f64 seconds.
 *
 * Mirrors `safe_now` (`rs/voidmerge/src/lib.rs`): the returned value is
 * strictly increasing, even when called repeatedly in a tight loop, so
 * `created_secs` values never collide.
 */
export function nowSecs(): number {
  const n = Date.now() / 1000;
  lastNow = n <= lastNow ? lastNow + 0.000001 : n;
  return lastNow;
}

/**
 * Check for safe characters in contexts, paths, and tokens.
 *
 * Mirrors `safe_str` (`rs/voidmerge/src/lib.rs`): only `[a-zA-Z0-9-_.~]` are
 * allowed (an empty string is permitted). Throws a 400 otherwise.
 */
export function safeStr(s: string): void {
  if (!/^[a-zA-Z0-9._~-]*$/.test(s)) {
    throw badRequest(
      "Invalid string (can only contain [a-z], [A-Z], [0-9], '-', '_', '.', and '~')",
    );
  }
}

export function base64UrlNoPad(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Compute the content-addressed R2 key for an object.
 *
 * Mirrors the file store's hashing (`rs/voidmerge/src/obj/obj_file.rs`):
 * `base64url(sha256(meta_bytes ‖ data_bytes))`, prefixed with `obj/`. Because
 * the meta string is part of the input, distinct identities always map to
 * distinct keys, so a losing `put` never clobbers the winner's blob.
 */
export async function objKey(meta: ObjMeta, data: Uint8Array): Promise<string> {
  const metaBytes = new TextEncoder().encode(meta);
  const buf = new Uint8Array(metaBytes.length + data.length);
  buf.set(metaBytes, 0);
  buf.set(data, metaBytes.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return `obj/${base64UrlNoPad(digest)}`;
}

/**
 * Put an object into the store.
 *
 * Mirrors `MemIndex::put`: an already-expired incoming item is dropped; an
 * existing row is replaced only when it is expired, or when the incoming
 * `created` is strictly greater (ties keep the incumbent).
 */
export async function objPut(
  store: ObjStore,
  meta: ObjMeta,
  data: Uint8Array,
): Promise<void> {
  const { sysPrefix, ctx, appPath, createdSecs, expiresSecs, byteLength } =
    parseObjMeta(meta);

  if (appPath.length === 0) {
    throw badRequest("appPath cannot be empty");
  }

  if (byteLength !== data.length) {
    throw badRequest(
      `byte_length mismatch: meta says ${byteLength}, data is ${data.length}`,
    );
  }

  const now = nowSecs();
  if (expiresSecs > 0 && expiresSecs < now) {
    return;
  }

  // Read the incumbent before touching R2. Because keys are content-addressed
  // (the meta string is part of the hash), an identical repeat would re-`put`
  // the very same blob; skip R2 entirely when the stored meta or key matches.
  const existing = await store.db
    .prepare(
      "SELECT meta, r2_key FROM obj WHERE sys_prefix = ? AND ctx = ? AND app_path = ?",
    )
    .bind(sysPrefix, ctx, appPath)
    .first<{ meta: ObjMeta; r2_key: string | null }>();

  // Exact idempotent repeat: the upsert below would no-op, so return early.
  if (existing !== null && existing.meta === meta) {
    return;
  }

  // Small payloads are stored inline in D1 to avoid an R2 Class B operation and
  // the extra round trip on fetch. Larger payloads keep the content-addressed
  // R2 path; empty payloads are stored in neither.
  const inline = byteLength > 0 && byteLength <= MAX_INLINE_BYTES;

  let key: string | null = null;
  if (byteLength > 0 && !inline) {
    key = await objKey(meta, data);
    if (existing === null || existing.r2_key !== key) {
      await store.bucket.put(key, data);
    }
  }

  const [old, upsert] = await store.db.batch<Record<string, unknown>>([
    store.db
      .prepare(
        "SELECT r2_key FROM obj WHERE sys_prefix = ? AND ctx = ? AND app_path = ?",
      )
      .bind(sysPrefix, ctx, appPath),
    store.db
      .prepare(
        `INSERT INTO obj
           (sys_prefix, ctx, app_path, created, expires, byte_length, meta, r2_key, small_blob)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (sys_prefix, ctx, app_path) DO UPDATE SET
           created = excluded.created,
           expires = excluded.expires,
           byte_length = excluded.byte_length,
           meta = excluded.meta,
           r2_key = excluded.r2_key,
           small_blob = excluded.small_blob
         WHERE obj.created < excluded.created
            OR (obj.expires > 0 AND obj.expires <= ?)
         RETURNING r2_key`,
      )
      .bind(
        sysPrefix,
        ctx,
        appPath,
        createdSecs,
        expiresSecs,
        byteLength,
        meta,
        key,
        inline ? data : null,
        now,
      ),
  ]);

  const oldKey = (old.results[0]?.r2_key as string | null | undefined) ?? null;
  const won = upsert.results.length > 0;

  if (won) {
    if (oldKey !== null && oldKey !== key) {
      await store.bucket.delete(oldKey);
    }
  } else if (key !== null && key !== oldKey) {
    await store.bucket.delete(key);
  }
}

/**
 * Get an object from the store by its metadata path.
 *
 * Only the `(sys_prefix, ctx, app_path)` identity of `meta` is used for the
 * lookup; the returned meta is the one stored on write.
 */
export async function objGet(
  store: ObjStore,
  meta: ObjMeta,
): Promise<{ meta: ObjMeta; data: Uint8Array }> {
  const { sysPrefix, ctx, appPath } = parseObjMeta(meta);

  const row = await store.db
    .prepare(
      "SELECT meta, byte_length, r2_key, small_blob FROM obj WHERE sys_prefix = ? AND ctx = ? AND app_path = ?",
    )
    .bind(sysPrefix, ctx, appPath)
    .first<ObjRow>();

  if (!row) {
    throw notFound(`Could not locate meta: ${meta}`);
  }

  if (row.byte_length === 0) {
    return { meta: row.meta, data: new Uint8Array(0) };
  }

  // Small payloads live inline in D1; only larger ones are fetched from R2.
  if (row.small_blob !== null) {
    return { meta: row.meta, data: toBytes(row.small_blob) };
  }

  if (row.r2_key === null) {
    return { meta: row.meta, data: new Uint8Array(0) };
  }

  const obj = await store.bucket.get(row.r2_key);
  if (!obj) {
    throw notFound(`Could not locate meta: ${meta}`);
  }

  return { meta: row.meta, data: new Uint8Array(await obj.arrayBuffer()) };
}

/**
 * Remove an object from the store.
 *
 * Idempotent: removing a missing object is not an error (`MemIndex::rm`).
 */
export async function objRm(store: ObjStore, meta: ObjMeta): Promise<void> {
  const { sysPrefix, ctx, appPath } = parseObjMeta(meta);

  const res = await store.db
    .prepare(
      "DELETE FROM obj WHERE sys_prefix = ? AND ctx = ? AND app_path = ? RETURNING r2_key",
    )
    .bind(sysPrefix, ctx, appPath)
    .all<{ r2_key: string | null }>();

  const keys = res.results
    .map((r) => r.r2_key)
    .filter((k): k is string => k !== null && k.length > 0);
  if (keys.length > 0) {
    await store.bucket.delete(keys);
  }
}

/**
 * Maximum rows selected per delete batch when removing a context.
 */
const RM_CTX_CHUNK = 100;

/**
 * Delete every object row for `(sysPrefix, ctx)` and its R2 blobs.
 *
 * Chunked so a large context cannot issue one unbounded statement. The
 * `(sys_prefix, ctx)` filter uses the primary key / `obj_ctx_app_idx`, so each
 * batch seeks rather than scans.
 */
async function objRmPrefix(
  store: ObjStore,
  sysPrefix: string,
  ctx: string,
): Promise<void> {
  for (;;) {
    const rows = await store.db
      .prepare(
        "SELECT app_path FROM obj WHERE sys_prefix = ? AND ctx = ? LIMIT ?",
      )
      .bind(sysPrefix, ctx, RM_CTX_CHUNK)
      .all<{ app_path: string }>();

    if (rows.results.length === 0) {
      return;
    }

    const deletes = rows.results.map((row) =>
      store.db
        .prepare(
          `DELETE FROM obj
           WHERE sys_prefix = ? AND ctx = ? AND app_path = ?
           RETURNING r2_key`,
        )
        .bind(sysPrefix, ctx, row.app_path),
    );

    const results = await store.db.batch<{ r2_key: string | null }>(deletes);

    const keys: string[] = [];
    for (const result of results) {
      for (const row of result.results) {
        if (row.r2_key !== null && row.r2_key.length > 0) {
          keys.push(row.r2_key);
        }
      }
    }
    if (keys.length > 0) {
      await store.bucket.delete(keys);
    }

    if (rows.results.length < RM_CTX_CHUNK) {
      return;
    }
  }
}

/**
 * Delete every object belonging to a context.
 *
 * Mirrors `ObjWrap::rm_prefix` over the Rust `c`/`d`/`x` prefixes; in vm-cf the
 * `x`/`d` documents live in `ctx_doc`, but they are included for safety so an
 * out-of-band row cannot survive a delete. Idempotent.
 */
export async function objRmCtx(store: ObjStore, ctx: string): Promise<void> {
  for (const sysPrefix of ["c", "d", "x"]) {
    await objRmPrefix(store, sysPrefix, ctx);
  }
}

/**
 * The parsed identity of the objects to list.
 *
 * `appPathPrefix` is a string prefix of `app_path` (which, per `parseObjMeta`,
 * never contains `/`); an empty prefix lists every app path for the context.
 */
export interface ObjListPrefix {
  sysPrefix: string;
  ctx: string;
  appPathPrefix: string;
}

/**
 * List object metadata paths ordered by `created` seconds, ascending.
 *
 * Mirrors `MemIndex::list`, including the boundary-tie rule: all items sharing
 * the `limit`-th item's `created_secs` are returned, even if that exceeds
 * `limit`, so a `created_gt` continuation token cannot skip them.
 *
 * Filtering is expressed entirely in primary-key terms
 * (`sys_prefix = ? AND ctx = ? AND app_path >= ? AND app_path < ?`), so it uses
 * `obj_ctx_app_idx` rather than scanning `obj`. The `app_path` range is
 * `[appPathPrefix, appPathPrefix ‖ "\uffff")`; with an empty prefix this is
 * `["", "\uffff")`, i.e. every app path.
 */
export async function objList(
  store: ObjStore,
  prefix: ObjListPrefix,
  createdGt: number,
  limit: number,
): Promise<ObjMeta[]> {
  const gt = Number.isFinite(createdGt) ? createdGt : -Number.MAX_VALUE;
  const max = Math.floor(limit);
  if (!Number.isFinite(max) || max <= 0) {
    return [];
  }

  const { sysPrefix, ctx, appPathPrefix } = prefix;
  // `safeStr` restricts app paths to ASCII, so `\uffff` is a safe exclusive
  // upper bound for "starts with appPathPrefix".
  const appLower = appPathPrefix;
  const appUpper = `${appPathPrefix}\uffff`;

  // `created` of the `limit`-th matching row; null when fewer than `limit`
  // rows match (in which case every match is returned).
  const boundary = await store.db
    .prepare(
      `SELECT created FROM obj
       WHERE created > ? AND sys_prefix = ? AND ctx = ?
         AND app_path >= ? AND app_path < ?
       ORDER BY created ASC LIMIT 1 OFFSET ?`,
    )
    .bind(gt, sysPrefix, ctx, appLower, appUpper, max - 1)
    .first<{ created: number }>();

  const cutoff = boundary ? boundary.created : null;

  const res = await store.db
    .prepare(
      `SELECT meta FROM obj
       WHERE created > ? AND sys_prefix = ? AND ctx = ?
         AND app_path >= ? AND app_path < ?
         AND (? IS NULL OR created <= ?)
       ORDER BY created ASC`,
    )
    .bind(gt, sysPrefix, ctx, appLower, appUpper, cutoff, cutoff)
    .all<{ meta: ObjMeta }>();

  return res.results.map((r) => r.meta);
}

/**
 * Prune expired objects in bounded batches.
 *
 * Mirrors `MemIndex::prune`: rows with a non-zero `expires` at or before `now`
 * are deleted (metadata and payload). Deletion is chunked so a large expiration
 * sweep cannot issue one unbounded statement.
 *
 * Each delete re-checks `expires <= now`, so a row freshened by a concurrent
 * `objPut` is left intact and its now-live payload is not removed.
 */
export async function objPrune(
  store: ObjStore,
  now: number = nowSecs(),
  limit = 1000,
): Promise<void> {
  const max = Math.floor(limit);
  if (!Number.isFinite(max) || max <= 0) {
    return;
  }

  // Chunk size for both the candidate select and the delete batch.
  const CHUNK = 100;

  for (let i = 0; i < max; i += CHUNK) {
    const take = Math.min(CHUNK, max - i);

    const candidates = await store.db
      .prepare(
        `SELECT sys_prefix, ctx, app_path FROM obj
         WHERE expires > 0 AND expires <= ?
         LIMIT ?`,
      )
      .bind(now, take)
      .all<{ sys_prefix: string; ctx: string; app_path: string }>();

    if (candidates.results.length === 0) {
      return;
    }

    const deletes = candidates.results.map((row) =>
      store.db
        .prepare(
          `DELETE FROM obj
           WHERE sys_prefix = ? AND ctx = ? AND app_path = ?
             AND expires > 0 AND expires <= ?
           RETURNING r2_key`,
        )
        .bind(row.sys_prefix, row.ctx, row.app_path, now),
    );

    const results = await store.db.batch<{ r2_key: string | null }>(deletes);

    const keys: string[] = [];
    for (const result of results) {
      for (const row of result.results) {
        if (row.r2_key !== null && row.r2_key.length > 0) {
          keys.push(row.r2_key);
        }
      }
    }
    if (keys.length > 0) {
      await store.bucket.delete(keys);
    }

    if (candidates.results.length < take) {
      return;
    }
  }
}

/**
 * Sum stored bytes per context for application (`c`) objects.
 *
 * Mirrors `MemIndex::meter`.
 */
export async function objMeter(
  store: ObjStore,
): Promise<Record<string, number>> {
  const res = await store.db
    .prepare(
      "SELECT ctx, SUM(byte_length) AS bytes FROM obj WHERE sys_prefix = 'c' GROUP BY ctx",
    )
    .all<{ ctx: string; bytes: number }>();

  const out: Record<string, number> = {};
  for (const r of res.results) {
    out[r.ctx] = r.bytes ?? 0;
  }
  return out;
}
