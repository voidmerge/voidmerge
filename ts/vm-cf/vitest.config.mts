import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations in Node.js so they can be applied inside workerd by
  // the `test/apply-migrations.ts` setup file, via the `TEST_MIGRATIONS`
  // test-only binding.
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );

  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Provide the secret declared in `cloudflare.config.ts`. A
            // `miniflare` binding replaces the same-named config binding.
            VM_SYS_ADMIN_TOKENS: "test, second-admin ",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
