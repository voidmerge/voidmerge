import { notImplemented } from "../errors.js";
import type { App } from "../types.js";

/**
 * Register the context function-invocation routes.
 *
 * These are the catch-all routes: they must be registered *after* every
 * reserved `_vm_` route so that those take precedence.
 *
 * - `GET|PUT /:ctx`         - invoke at the context root
 * - `GET|PUT /:ctx/`        - trailing-slash variant
 * - `GET|PUT /:ctx/:path{.+}` - invoke with a sub-path
 */
export function registerFunctions(app: App): void {
  app.all("/:ctx", (c) => notImplemented(c));
  app.all("/:ctx/", (c) => notImplemented(c));
  app.all("/:ctx/:path{.+}", (c) => notImplemented(c));
}
