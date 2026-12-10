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
 * Require a sysadmin token for a server-wide operation.
 *
 * TODO: validate the token against the configured sysadmin tokens.
 */
export function requireSysAdmin(c: Context): void {
  if (bearerToken(c).length === 0) {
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
