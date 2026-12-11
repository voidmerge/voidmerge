/**
 * Cloudflare resource identifiers shared by `cloudflare.config.ts`, the local
 * dev launcher (`scripts/dev.mjs`), and the test harness.
 *
 * Kept as plain JavaScript so Node can import it directly without a
 * TypeScript build step.
 */

/** The local/D1 database used for the context/object index. */
export const DB_CTX_ID = "b50dbcfc-edb6-4558-9649-d5decbb5c76a";
