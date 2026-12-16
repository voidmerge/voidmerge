import {
  formatObjMeta,
  parseObjMeta,
  type ObjMeta,
} from "@voidmerge/voidmerge-types";
import { getCtxDoc, setCtxDoc } from "./ctx-store.js";
import { badRequest, notFound } from "./errors.js";
import { objGet, objPut, type ObjStore } from "./obj-store.js";

/**
 * The sys-prefix holding sysadmin tokens.
 *
 * Excluded from backups and rejected on restore: CF cannot export its tokens
 * (an env secret) and putting them in a downloadable archive is a credential
 * footgun.
 */
const SYS_SETUP = "s";

/**
 * Map a `ctx_doc` sys-prefix to its document kind, or `null` for application
 * (`c`) objects.
 */
function docKind(sysPrefix: string): "setup" | "config" | null {
  if (sysPrefix === "x") {
    return "setup";
  }
  if (sysPrefix === "d") {
    return "config";
  }
  return null;
}

/**
 * Synthesize the virtual `ObjMeta` for a `ctx_doc` row.
 *
 * Mirrors the `x/{ctx}/setup/{created}/0/{len}` and
 * `d/{ctx}/config/{created}/0/{len}` paths the Rust server stores, so a CF
 * backup restores onto Rust (and vice versa).
 */
export function synthCtxDocMeta(
  kind: "setup" | "config",
  ctx: string,
  created: number,
  byteLength: number,
): ObjMeta {
  return formatObjMeta({
    sysPrefix: kind === "setup" ? "x" : "d",
    ctx,
    appPath: kind === "setup" ? "setup" : "config",
    createdSecs: created,
    expiresSecs: 0,
    byteLength,
  });
}

/**
 * List object metadata for a full system backup.
 *
 * Merges the `obj` index (excluding the `s/` sys-prefix) with the singleton
 * `ctx_doc` rows, which are surfaced as synthesized `x/`/`d/` metas. Ordered by
 * `created` ascending with the same boundary-tie rule as `objList`, so the
 * shared `created-gt` continuation works across both sources.
 */
export async function objBackupList(
  store: ObjStore,
  createdGt: number,
  limit: number,
): Promise<ObjMeta[]> {
  const gt = Number.isFinite(createdGt) ? createdGt : -Number.MAX_VALUE;
  const max = Math.floor(limit);
  if (!Number.isFinite(max) || max <= 0) {
    return [];
  }

  // `created` of the `limit`-th matching row across the union; null when fewer
  // than `limit` rows match (in which case every match is returned).
  const boundary = await store.db
    .prepare(
      `SELECT created FROM (
         SELECT created FROM obj WHERE sys_prefix != ? AND created > ?
         UNION ALL
         SELECT created FROM ctx_doc WHERE created > ?
       ) ORDER BY created ASC LIMIT 1 OFFSET ?`,
    )
    .bind(SYS_SETUP, gt, gt, max - 1)
    .first<{ created: number }>();

  const cutoff = boundary ? boundary.created : null;

  const res = await store.db
    .prepare(
      `SELECT meta, kind, ctx, created, byte_length FROM (
         SELECT meta AS meta, NULL AS kind, NULL AS ctx, created AS created,
                NULL AS byte_length FROM obj
           WHERE sys_prefix != ? AND created > ?
         UNION ALL
         SELECT NULL AS meta, kind AS kind, ctx AS ctx, created AS created,
                CASE WHEN r2_key IS NULL THEN length(data) ELSE byte_length END
                  AS byte_length
           FROM ctx_doc WHERE created > ?
       ) WHERE (? IS NULL OR created <= ?) ORDER BY created ASC`,
    )
    .bind(SYS_SETUP, gt, gt, cutoff, cutoff)
    .all<{
      meta: ObjMeta | null;
      kind: string | null;
      ctx: string | null;
      created: number;
      byte_length: number | null;
    }>();

  return res.results.map((r) => {
    if (r.meta !== null) {
      return r.meta;
    }
    const kind = r.kind === "setup" ? "setup" : "config";
    return synthCtxDocMeta(kind, r.ctx ?? "", r.created, r.byte_length ?? 0);
  });
}

/**
 * Get a single object for a full system backup.
 *
 * `x/`/`d/` metas are read from `ctx_doc` (returning a synthesized meta);
 * everything else goes through the generic object store.
 */
export async function objBackupGet(
  store: ObjStore,
  meta: ObjMeta,
): Promise<{ meta: ObjMeta; data: Uint8Array }> {
  const { sysPrefix, ctx } = parseObjMeta(meta);

  if (sysPrefix === SYS_SETUP) {
    throw notFound("sysadmin tokens are not backed up");
  }

  const kind = docKind(sysPrefix);
  if (kind !== null) {
    const doc = await getCtxDoc(store, kind, ctx);
    if (doc === null) {
      throw notFound(`Could not locate meta: ${meta}`);
    }
    return {
      meta: synthCtxDocMeta(kind, ctx, doc.created, doc.data.length),
      data: doc.data,
    };
  }

  return objGet(store, meta);
}

/**
 * Put a single object during a full system restore.
 *
 * Writes directly to the store, bypassing the context object check: a restore
 * is byte-exact, not re-validated. `x/`/`d/` metas are routed into `ctx_doc`;
 * the `s/` sys-prefix is rejected.
 */
export async function objBackupPut(
  store: ObjStore,
  meta: ObjMeta,
  data: Uint8Array,
): Promise<ObjMeta> {
  const { sysPrefix, ctx, appPath, createdSecs } = parseObjMeta(meta);

  if (sysPrefix === SYS_SETUP) {
    throw badRequest("refusing to restore sysadmin tokens");
  }

  const kind = docKind(sysPrefix);
  if (kind !== null) {
    // A `ctx_doc` restore is only valid for the singleton paths the backup
    // synthesizes; reject anything else rather than silently remapping it.
    if (appPath !== kind) {
      throw badRequest(`invalid ${sysPrefix}/ document path: ${appPath}`);
    }
    await setCtxDoc(store, kind, ctx, createdSecs, data);
    return synthCtxDocMeta(kind, ctx, createdSecs, data.length);
  }

  await objPut(store, meta, data);
  return meta;
}
