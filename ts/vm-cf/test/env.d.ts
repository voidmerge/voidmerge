import type { D1Migration } from "@cloudflare/vitest-plugin";

declare global {
  namespace Cloudflare {
    interface Env {
      /**
       * Test-only binding injected by `vitest.config.mts`: the D1 migrations
       * read from disk, applied by `test/apply-migrations.ts`.
       */
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

export {};
