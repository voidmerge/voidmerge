import type { Context } from "hono";
import { unauthorized } from "./errors.js";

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
 * Require a sysadmin token for a server-wide operation.
 *
 * The bearer token must match one of the configured `VM_SYS_ADMIN_TOKENS`.
 */
export function requireSysAdmin(c: Context<{ Bindings: Env }>): void {
  const token = bearerToken(c);
  if (token.length === 0) {
    throw unauthorized();
  }

  // Check every configured token, even after a match, so the number of
  // comparisons does not depend on which token matched.
  let authorized = false;
  for (const adminToken of sysAdminTokens(c.env)) {
    if (timingSafeEqual(adminToken, token)) {
      authorized = true;
    }
  }
  if (!authorized) {
    throw unauthorized();
  }
}

/**
 * Require a ctxadmin token for a context-scoped operation.
 *
 * TODO: validate the token against the target context's admin tokens.
 */
export function requireCtxAdmin(c: Context): void {
  if (bearerToken(c).length === 0) {
    throw unauthorized();
  }
}
