import { bindings, defineConfig, exports, triggers } from "cf/config";
import { DB_CTX_ID } from "./ids.js";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "vm-cf",
    entrypoint,
    compatibilityDate: "2026-12-07",
    observability: {
      enabled: true,
    },
    triggers: [
      // Watchdog only: bootstraps/repairs the scheduler's alarm and forces a
      // context-list refresh. Cron execution itself happens in the Scheduler
      // Durable Object, not here.
      triggers.scheduled({ schedule: "*/15 * * * *" }),
    ],
    exports: {
      Msg: exports.durableObject({ storage: "sqlite" }),
      VmOps: exports.worker(),
      Scheduler: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DB_CTX: bindings.d1({
        name: "db-ctx",
        id: DB_CTX_ID,
      }),
      // Comma-delimited sysadmin tokens, mirroring the Rust server's
      // `VM_SYS_ADMIN_TOKENS`. Locally set it in `.dev.vars`; when deployed,
      // set it as a secret (its value is supplied outside the config).
      VM_SYS_ADMIN_TOKENS: bindings.secret(),
      LOADER: bindings.workerLoader(),
      MSG: bindings.durableObject({ worker: "vm-cf", exportName: "Msg" }),
      CRON: bindings.durableObject({
        worker: "vm-cf",
        exportName: "Scheduler",
      }),
      R2_OBJ: bindings.r2({ name: "vm-obj" }),
    },
  },
});
