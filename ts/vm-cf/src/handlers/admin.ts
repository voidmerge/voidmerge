import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import type { Context } from "hono";
import { requireCtxAdmin, requireSysAdmin } from "../auth.js";
import { getCtxSetup, setCtxConfig, setCtxSetup } from "../ctx-store.js";
import { badRequest, notFound, notImplemented } from "../errors.js";
import { safeStr, type ObjStore } from "../obj-store.js";
import type { App } from "../types.js";

/**
 * Maximum heap bytes, in MiB, that a context may request.
 *
 * Mirrors the `u32::MAX` bound in `CtxSetup::check`
 * (`rs/voidmerge/src/server.rs`).
 */
const MAX_HEAP_MIB = 0xffffffff;

/**
 * The object store backing the current request's bindings.
 */
function store(c: Context<{ Bindings: Env }>): ObjStore {
  return { db: c.env.DB_CTX, bucket: c.env.R2_OBJ };
}

/**
 * Read the raw request body as bytes.
 */
async function readBody(c: Context<{ Bindings: Env }>): Promise<Uint8Array> {
  return new Uint8Array(await c.req.arrayBuffer());
}

/**
 * Decode a {@link CtxSetup} from a MessagePack request body.
 *
 * Mirrors the Rust `to_decode()?` path: a malformed body is a 400, not a 500.
 */
function decodeCtxSetup(body: Uint8Array): CtxSetup {
  try {
    return CtxSetup.fromMsgpack(body);
  } catch (err) {
    throw badRequest(`invalid CtxSetup: ${String(err)}`);
  }
}

/**
 * Decode a {@link CtxConfig} from a MessagePack request body.
 */
function decodeCtxConfig(body: Uint8Array): CtxConfig {
  try {
    return CtxConfig.fromMsgpack(body);
  } catch (err) {
    throw badRequest(`invalid CtxConfig: ${String(err)}`);
  }
}

/**
 * Validate a context setup, mirroring `CtxSetup::check`.
 */
function checkCtxSetup(setup: CtxSetup): void {
  safeStr(setup.c);
  for (const token of setup.x) {
    safeStr(token);
  }
  if (setup.h < 1024 * 1024 || setup.h / (1024 * 1024) > MAX_HEAP_MIB) {
    throw badRequest("invalid max heap bytes");
  }
}

/**
 * Validate a context config, mirroring `CtxConfig::check`.
 */
function checkCtxConfig(config: CtxConfig): void {
  safeStr(config.c);
  for (const token of config.x) {
    safeStr(token);
  }
}

/**
 * Register the administrative routes.
 *
 * - `PUT /ctx-setup`               (sysadmin)
 * - `PUT /:ctx/_vm_/config`        (ctxadmin)
 * - `GET /_vm_/obj-backup-full[/]` (sysadmin)
 * - `GET /_vm_/obj-restore-full[/]`(sysadmin)
 */
export function registerAdmin(app: App): void {
  app.put("/ctx-setup", async (c) => {
    requireSysAdmin(c);
    const setup = decodeCtxSetup(await readBody(c));
    checkCtxSetup(setup);

    // The `d` flag is documented as "delete the context", but that behavior is
    // not implemented (matching the Rust server, which ignores it).
    if (setup.d) {
      return notImplemented(c);
    }

    await setCtxSetup(store(c), setup);
    return c.text("Ok");
  });

  app.put("/:ctx/_vm_/config", async (c) => {
    // The target context comes from the body's `c` field, not the path
    // segment; the body must be decoded before authorization.
    const config = decodeCtxConfig(await readBody(c));
    requireCtxAdmin(c);
    checkCtxConfig(config);

    if ((await getCtxSetup(store(c), config.c)) === null) {
      throw notFound(`no context: ${config.c}`);
    }

    await setCtxConfig(store(c), config);
    return c.text("Ok");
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
