import { createApp } from "./app.js";
import { schedulerNamespace } from "./do-ns.js";
import { configureLog, errDetail, log } from "./log.js";
import { SCHEDULER_NAME } from "./scheduler.js";

/**
 * Re-export the stub message Durable Object so the `MSG` binding declared in
 * `cloudflare.config.ts` resolves to a class on the main module.
 */
export { Msg } from "./handlers/messaging.js";

/**
 * Re-export the ctx-scoped capability entrypoint so dynamically loaded context
 * workers can be handed a stub of it via `ctx.exports.VmOps(...)`.
 */
export { VmOps } from "./vm-ops.js";

/**
 * Re-export the scheduler Durable Object so the `CRON` binding declared in
 * `cloudflare.config.ts` resolves to a class on the main module.
 */
export { Scheduler } from "./scheduler.js";

/**
 * The VoidMerge Cloudflare Worker.
 */
const app = createApp();

/**
 * The Worker entrypoint.
 *
 * `fetch` serves the HTTP API. The sparse `scheduled` trigger is a watchdog
 * only: it ensures the scheduler's alarm is armed (bootstrapping it after a
 * deploy and repairing it if it was ever lost) and forces a context-list
 * refresh. No cron execution happens here.
 */
export default {
  fetch: app.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    // The scheduled trigger does not pass through the app middleware, so
    // configure the logger here.
    configureLog(env);
    log.diag("scheduled: watchdog ensure");
    const ns = schedulerNamespace(env);
    const stub = ns.getByName(SCHEDULER_NAME) as unknown as {
      ensure(): Promise<void>;
    };
    try {
      await stub.ensure();
    } catch (err) {
      // Log the detail, then re-throw so the platform still sees the failure
      // (dashboard error signal / retry). The watchdog re-runs every 15
      // minutes regardless.
      log.error("scheduled: watchdog failed", errDetail(err));
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
