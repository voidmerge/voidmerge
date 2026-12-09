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
 * `sysPrefix` is `c` for application objects. Because `appPath` is a catch-all
 * that may itself contain `/`-separated segments, parsing is done from the
 * right.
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
 */
export function parseObjMeta(meta: ObjMeta): ObjMetaParts {
  const parts = meta.split("/");
  if (parts.length < 6) {
    throw new Error(`invalid ObjMeta: ${meta}`);
  }

  const byteLength = parts[parts.length - 1];
  const expiresSecs = parts[parts.length - 2];
  const createdSecs = parts[parts.length - 3];
  const appPath = parts.slice(2, parts.length - 3).join("/");

  return {
    sysPrefix: parts[0],
    ctx: parts[1],
    appPath,
    createdSecs: parseFloat(createdSecs),
    expiresSecs: parseFloat(expiresSecs),
    byteLength: parseFloat(byteLength),
  };
}
