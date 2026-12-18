import { bindings, defineConfig, exports, triggers } from "cf/config";
import { DB_CTX_ID } from "./ids.js";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Deploy-time configuration read from the process environment so a single
 * config file can target several Cloudflare environments (see the
 * `deploy-vm-cf` GitHub workflow).
 *
 * Fetch routes are deliberately not configured here; they are managed outside
 * this deploy workflow.
 */

/**
 * The D1 database id used for the context/object index. Falls back to the
 * shared local id in `ids.js` so `cf dev` and the test harness keep working
 * without extra configuration; deployed environments set `VM_CF_DB_CTX_ID`.
 */
const dbCtxId = process.env.VM_CF_DB_CTX_ID || DB_CTX_ID;

/**
 * The data-residency jurisdiction this deployment is pinned to, read from the
 * process environment so a GitHub Environment can set it (see the
 * `deploy-vm-cf` workflow, which passes `VM_CF_JURISDICTION`). Empty/absent
 * means no jurisdiction.
 *
 * The same value drives two things that must agree:
 * - the D1/R2 bindings below, so resources are created/validated in the
 *   jurisdiction, and
 * - the `VM_CF_JURISDICTION` Worker binding, which the runtime reads to scope
 *   the `MSG`/`CRON` Durable Object namespaces via `namespace.jurisdiction()`.
 */
const jurisdiction = process.env.VM_CF_JURISDICTION || undefined;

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
          jurisdiction,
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
        // Data-residency jurisdiction for the object store. Empty/absent means
        // no jurisdiction; see the `jurisdiction` const above.
        R2_OBJ: bindings.r2({ name: r2Name, jurisdiction }),
        // The deployment's data-residency jurisdiction, or `""` when none. The
        // runtime reads this to scope Durable Object namespaces (see
        // `src/do-ns.ts`) and to expose the setting to handlers.
        VM_CF_JURISDICTION: bindings.text(jurisdiction ?? ""),
      },
    },
  };
});
