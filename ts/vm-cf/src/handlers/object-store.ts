import { requireCtxAdmin } from "../auth.js";
import { notImplemented } from "../errors.js";
import type { App } from "../types.js";

/**
 * Register the context object-store routes (all ctxadmin).
 *
 * - `GET /:ctx/_vm_/obj-list[/]`              - list all metadata
 * - `GET /:ctx/_vm_/obj-list/:app_path_prefix` - list by app-path prefix
 * - `GET /:ctx/_vm_/obj-get/:app_path`        - fetch metadata + raw data
 * - `PUT /:ctx/_vm_/obj-put/:path{.+}`        - store raw data
 */
export function registerObjectStore(app: App): void {
  app.get("/:ctx/_vm_/obj-list", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });

  app.get("/:ctx/_vm_/obj-list/", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });

  app.get("/:ctx/_vm_/obj-list/:app_path_prefix", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });

  app.get("/:ctx/_vm_/obj-get/:app_path", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });

  app.put("/:ctx/_vm_/obj-put/:path{.+}", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });
}
