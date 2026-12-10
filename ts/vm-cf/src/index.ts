import { createApp } from "./app.js";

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
 * The VoidMerge Cloudflare Worker.
 */
const app = createApp();

export default app;
