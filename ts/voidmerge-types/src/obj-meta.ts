/**
 * Object store metadata/path.
 *
 * The server models this as a *transparent* string (a `#[serde(transparent)]`
 * newtype over `Arc<str>`), so on the wire it is a plain MessagePack string
 * rather than a map. The path has the form:
 *
 * ```
 * {sysPrefix}/{ctx}/{appPath}/{createdSecs}/{expiresSecs}/{byteLength}
 * ```
 *
 * `sysPrefix` is `c` for application objects. Every component is a single
 * `/`-separated segment: in particular `appPath` may not contain `/` (the
 * server validates it with `safe_str`, which only allows `[a-zA-Z0-9-_.~]`).
 */
export type ObjMeta = string;

/**
 * The parsed components of an {@link ObjMeta} path.
 */
export interface ObjMetaParts {
  sysPrefix: string;
  ctx: string;
  appPath: string;
  createdSecs: number;
  expiresSecs: number;
  byteLength: number;
}

/**
 * Format an {@link ObjMeta} path from its components.
 */
export function formatObjMeta(parts: ObjMetaParts): ObjMeta {
  const { sysPrefix, ctx, appPath, createdSecs, expiresSecs, byteLength } =
    parts;
  return `${sysPrefix}/${ctx}/${appPath}/${createdSecs}/${expiresSecs}/${byteLength}`;
}

/**
 * Parse an {@link ObjMeta} path into its components.
 *
 * Mirrors the server's `ObjMeta` accessors (`rs/voidmerge/src/obj.rs`), which
 * read `appPath` from the third `/`-separated segment. Missing/invalid
 * numeric components fall back to `0`.
 */
export function parseObjMeta(meta: ObjMeta): ObjMetaParts {
  const parts = meta.split("/");
  const byteLength = parseFloat(parts[5] ?? "");
  return {
    sysPrefix: parts[0] ?? "",
    ctx: parts[1] ?? "",
    appPath: parts[2] ?? "",
    createdSecs: parseFloat(parts[3] ?? "") || 0,
    expiresSecs: parseFloat(parts[4] ?? "") || 0,
    byteLength: Number.isNaN(byteLength)
      ? 0
      : Math.floor(Math.max(0, byteLength)),
  };
}
