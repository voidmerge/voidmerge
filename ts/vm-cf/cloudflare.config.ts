import { bindings, defineConfig, exports, triggers } from "cf/config";
import { DB_CTX_ID } from "./ids.js";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Deploy-time configuration read from the process environment so a single
 * config file can target several Cloudflare environments (see the
 * `deploy-vm-cf` GitHub workflow).
 *
 * `VM_CF_ROUTES` is a comma-separated list of fetch route patterns, e.g.
 * `vm.example.com/*,api.example.com/*`. When unset (local dev, tests, or a
 * build that does not pass routes) the Worker is deployed with no fetch
 * routes, matching the previous behavior.
 */
const routes = (process.env.VM_CF_ROUTES ?? "")
  .split(",")
  .map((route) => route.trim())
  .filter(Boolean);

/**
 * The D1 database id used for the context/object index. Falls back to the
 * shared local id in `ids.js` so `cf dev` and the test harness keep working
 * without extra configuration; deployed environments set `VM_CF_DB_CTX_ID`.
 */
const dbCtxId = process.env.VM_CF_DB_CTX_ID || DB_CTX_ID;

export default defineConfig(({ mode }) => {
  // A mode (passed via `cf deploy --mode <env>`) deploys a separate Worker per
  // environment. The Durable Object bindings below must reference this same
  // name so the Worker can reach its own objects.
  const name = mode ? `vm-cf-${mode}` : "vm-cf";

  // Resource names are environment-scoped too, so several environments can
  // share one Cloudflare account (D1 names are unique per account and R2
  // bucket names are unique across the account). They must match the names
  // created in the deploy workflow's setup step.
  const d1Name = mode ? `db-ctx-${mode}` : "db-ctx";
  const r2Name = mode ? `vm-obj-${mode}` : "vm-obj";

  return {
    worker: {
      name,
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
        // Fetch routes, one per entry in `VM_CF_ROUTES`.
        ...routes.map((pattern) => triggers.fetch({ pattern })),
      ],
      exports: {
        Msg: exports.durableObject({ storage: "sqlite" }),
        VmOps: exports.worker(),
        Scheduler: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        // The deployment mode (`cf deploy --mode <env>`), e.g. `staging` or
        // `production`. Local `cf dev` and tests fall back to `dev`.
        //
        // The logger treats every mode except `production` as non-production,
        // so high-volume diagnostic lines are emitted on staging and locally
        // but suppressed on production. See `src/log.ts`.
        VM_CF_MODE: bindings.text(mode ?? "dev"),
        DB_CTX: bindings.d1({
          name: d1Name,
          id: dbCtxId,
        }),
        // Comma-delimited sysadmin tokens, mirroring the Rust server's
        // `VM_SYS_ADMIN_TOKENS`. Locally set it in `.dev.vars`; when deployed,
        // set it as a secret (its value is supplied outside the config, e.g.
        // via `cf deploy --secrets-file`).
        VM_SYS_ADMIN_TOKENS: bindings.secret(),
        LOADER: bindings.workerLoader(),
        MSG: bindings.durableObject({ worker: name, exportName: "Msg" }),
        CRON: bindings.durableObject({
          worker: name,
          exportName: "Scheduler",
        }),
        R2_OBJ: bindings.r2({ name: r2Name }),
      },
    },
  };
});
