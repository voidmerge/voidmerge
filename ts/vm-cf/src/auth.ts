import type { Context } from "hono";
import { getCtxDocs, requestDocsMemo } from "./ctx-store.js";
import { notFound, unauthorized } from "./errors.js";
import { log } from "./log.js";
import type { ObjStore } from "./obj-store.js";

/**
 * The object store backing the request's bindings.
 */
function store(c: Context<{ Bindings: Env }>): ObjStore {
  return { db: c.env.DB_CTX, bucket: c.env.R2_OBJ };
}

/**
 * Extract the bearer token from an `Authorization: Bearer <token>` header.
 *
 * Returns an empty string when the header is missing or malformed.
 */
export function bearerToken(c: Context): string {
  const header = c.req.header("Authorization") ?? "";
  const [scheme, ...rest] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer") {
    return "";
  }
  return rest.join(" ").trim();
}

/**
 * Compare two strings without short-circuiting on the first differing byte.
 *
 * The bearer token is a secret, so the comparison must not leak information
 * through timing. This mirrors a constant-time equality check over the UTF-8
 * bytes; a length mismatch is folded into the accumulated difference rather
 * than returning early.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Parse the configured sysadmin tokens from `VM_SYS_ADMIN_TOKENS`.
 *
 * The value is a comma-delimited list (mirroring the Rust server); blank
 * entries are ignored.
 */
function sysAdminTokens(env: Env): string[] {
  return (env.VM_SYS_ADMIN_TOKENS ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/**
 * Constant-time membership test for a secret token.
 *
 * Every candidate is compared, even after a match, so the number of
 * comparisons does not depend on which (if any) candidate matched.
 */
function tokenMatches(candidates: string[], token: string): boolean {
  let matched = false;
  for (const candidate of candidates) {
    if (timingSafeEqual(candidate, token)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Require a sysadmin token for a server-wide operation.
 *
 * The bearer token must match one of the configured `VM_SYS_ADMIN_TOKENS`.
 */
export function requireSysAdmin(c: Context<{ Bindings: Env }>): void {
  if (!tokenMatches(sysAdminTokens(c.env), bearerToken(c))) {
    log.warn(`auth: sysadmin denied for ${c.req.method} ${c.req.path}`);
    throw unauthorized();
  }
}

/**
 * Require a ctxadmin token for a context-scoped operation.
 *
 * Mirrors `Server::check_ctxadmin` (`rs/voidmerge/src/server.rs`):
 *
 * 1. Load the target context's setup and config. If neither is stored, the
 *    context is unknown, which is a 404 regardless of the token.
 * 2. A sysadmin token is accepted for any context.
 * 3. Otherwise the token must appear in the setup's or config's ctx-admin
 *    tokens.
 *
 * `ctx` is passed explicitly because the config route's target context comes
 * from the request body, not the path segment (mirroring Rust, where the
 * `{ctx}` path parameter is unused for `PUT /{ctx}/_vm_/config`).
 */
export async function requireCtxAdmin(
  c: Context<{ Bindings: Env }>,
  ctx: string,
): Promise<void> {
  const token = bearerToken(c);

  // One statement (and one per-request decode) loads both documents; the memo
  // is shared with the handler this authorization guards, so a later
  // `putCtxObject` does not re-read them.
  const { setup, config } = await getCtxDocs(
    store(c),
    ctx,
    requestDocsMemo(c),
  );

  // A context exists if it has a setup OR a config document; this mirrors
  // `ObjWrap::list_ctx_all`, which keys the context map off both.
  if (setup === null && config === null) {
    log.diag(`auth: unknown context ${ctx}`);
    throw notFound(`no context: ${ctx}`);
  }

  if (tokenMatches(sysAdminTokens(c.env), token)) {
    return;
  }

  const ctxTokens = [...(setup?.x ?? []), ...(config?.x ?? [])];
  if (!tokenMatches(ctxTokens, token)) {
    log.warn(`auth: ctxadmin denied for ${ctx}`);
    throw unauthorized("action requires ctxadmin permissions");
  }
}
