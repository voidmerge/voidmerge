import { requireCtxAdmin, requireSysAdmin } from "../auth.js";
import { notImplemented } from "../errors.js";
import type { App } from "../types.js";

/**
 * Register the administrative routes.
 *
 * - `PUT /ctx-setup`               (sysadmin)
 * - `PUT /:ctx/_vm_/config`        (ctxadmin)
 * - `GET /_vm_/obj-backup-full[/]` (sysadmin)
 * - `GET /_vm_/obj-restore-full[/]`(sysadmin)
 */
export function registerAdmin(app: App): void {
  app.put("/ctx-setup", (c) => {
    requireSysAdmin(c);
    return notImplemented(c);
  });

  app.put("/:ctx/_vm_/config", (c) => {
    requireCtxAdmin(c);
    return notImplemented(c);
  });

  app.get("/_vm_/obj-backup-full", (c) => {
    requireSysAdmin(c);
    return notImplemented(c);
  });

  app.get("/_vm_/obj-backup-full/", (c) => {
    requireSysAdmin(c);
    return notImplemented(c);
  });

  app.get("/_vm_/obj-restore-full", (c) => {
    requireSysAdmin(c);
    return notImplemented(c);
  });

  app.get("/_vm_/obj-restore-full/", (c) => {
    requireSysAdmin(c);
    return notImplemented(c);
  });
}
