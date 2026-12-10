import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Setup files run outside the per-test-file storage isolation and may run
// multiple times. `applyD1Migrations()` only applies migrations that have not
// already been applied, so it is safe to call here.
await applyD1Migrations(env.DB_CTX, env.TEST_MIGRATIONS);
