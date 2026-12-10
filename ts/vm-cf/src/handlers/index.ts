import type { App } from "../types.js";
import { registerAdmin } from "./admin.js";
import { registerFunctions } from "./functions.js";
import { registerHealth } from "./health.js";
import { registerMessaging } from "./messaging.js";
import { registerObjectStore } from "./object-store.js";

/**
 * Register every route group in server precedence order.
 *
 * Hono matches routes in registration order, so the reserved `_vm_` routes and
 * the context root must be registered before the function catch-all
 * `/:ctx/:path{.+}`.
 */
export function registerHandlers(app: App): void {
  registerHealth(app);
  registerAdmin(app);
  registerObjectStore(app);
  registerMessaging(app);
  registerFunctions(app);
}
