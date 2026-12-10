import { bindings, defineConfig, exports } from "cf/config";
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
    exports: {
      Msg: exports.durableObject({ storage: "sqlite" }),
      VmOps: exports.worker(),
    },
    env: {
      DB_CTX: bindings.d1({
        name: "db-ctx",
        id: DB_CTX_ID,
      }),
      LOADER: bindings.workerLoader(),
      MSG: bindings.durableObject({ worker: "vm-cf", exportName: "Msg" }),
      R2_OBJ: bindings.r2({ name: "vm-obj" }),
    },
  },
});
