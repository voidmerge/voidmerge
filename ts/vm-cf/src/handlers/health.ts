import type { App } from "../types.js";

/**
 * Register the health-check routes.
 *
 * - `GET /` - a general, non-context-specific health check.
 */
export function registerHealth(app: App): void {
  app.get("/", (c) => c.text("Ok"));
}
