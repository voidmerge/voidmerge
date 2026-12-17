import {
  CtxConfig,
  CtxSetup,
  ObjListResponse,
} from "@voidmerge/voidmerge-types";
import type { Context } from "hono";
import { requireCtxAdmin, requireSysAdmin } from "../auth.js";
import { objBackupGet, objBackupList, objBackupPut } from "../backup.js";
import { rmCtxDocs, setCtxConfig, setCtxSetup } from "../ctx-store.js";
import { msgNamespace, schedulerNamespace } from "../do-ns.js";
import { badRequest, notFound, notImplemented } from "../errors.js";
import { log } from "../log.js";
import { validateStripeConfig, type StripeUsageConfig } from "../meter.js";
import { objRmCtx, safeStr, type ObjStore } from "../obj-store.js";
import { SCHEDULER_NAME } from "../scheduler.js";
import type { App } from "../types.js";
import type { Msg } from "./messaging.js";
import { listQuery, toBody } from "./object-store.js";

/**
 * Content type for MessagePack-encoded response bodies.
 */
const MSGPACK = "application/msgpack";

/**
 * Content type for raw object payloads.
 */
const OCTET_STREAM = "application/octet-stream";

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
 * The scheduler stub.
 *
 * Used to invalidate a context's cached cron interval when its setup or config
 * changes, and to forget a context entirely when it is deleted.
 *
 * The binding shape is applied via a cast so this does not depend on the
 * generated `Env`/`Exports` types (mirrors the `Msg` cast in `vm-ops.ts`).
 */
function scheduler(c: Context<{ Bindings: Env }>): {
  invalidate(ctx: string): Promise<void>;
  forget(ctx: string): Promise<void>;
  getStripeConfig(): Promise<StripeUsageConfig | null>;
  setStripeConfig(config: StripeUsageConfig): Promise<void>;
} {
  const ns = schedulerNamespace(c.env);
  return ns.getByName(SCHEDULER_NAME) as unknown as {
    invalidate(ctx: string): Promise<void>;
    forget(ctx: string): Promise<void>;
    getStripeConfig(): Promise<StripeUsageConfig | null>;
    setStripeConfig(config: StripeUsageConfig): Promise<void>;
  };
}

/**
 * The typed per-context message Durable Object stub.
 *
 * The `MSG` binding is the untyped `DurableObjectNamespace`, so the `Msg` RPC
 * shape is applied via a cast (mirrors {@link VmOps} in `vm-ops.ts`).
 */
function msgDo(c: Context<{ Bindings: Env }>): DurableObjectNamespace<Msg> {
  return msgNamespace(c.env) as unknown as DurableObjectNamespace<Msg>;
}

/**
 * Delete a context: its documents, objects/payloads, cron state, and message
 * channels.
 *
 * Idempotent: a missing context is not an error. Documents are removed first so
 * the context immediately reads as gone to `requireCtxAdmin`; the scheduler is
 * told to forget it, then its message channels are closed. If a later step
 * fails the request 500s with the context partly removed; retrying is safe
 * because every step is idempotent.
 */
async function deleteCtx(
  c: Context<{ Bindings: Env }>,
  ctx: string,
): Promise<void> {
  log.info(`ctx delete ${ctx}`);
  await rmCtxDocs(store(c), ctx);
  await objRmCtx(store(c), ctx);
  await scheduler(c).forget(ctx);
  // `safeStr` allows an empty context name; skip the (empty) DO name so a
  // delete with `c: ""` does not instantiate a nameless `Msg` instance.
  if (ctx.length > 0) {
    await msgDo(c).getByName(ctx).rmCtx();
  }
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
 * - `GET /_vm_/obj-backup-list[/]` (sysadmin)
 * - `GET /_vm_/obj-backup-get`      (sysadmin)
 * - `PUT /_vm_/obj-backup-put`      (sysadmin)
 * - `GET /_vm_/stripe-config`      (sysadmin)
 * - `PUT /_vm_/stripe-config`      (sysadmin)
 */
export function registerAdmin(app: App): void {
  app.put("/ctx-setup", async (c) => {
    requireSysAdmin(c);
    const setup = decodeCtxSetup(await readBody(c));

    // The `d` flag deletes the context; all other fields are ignored.
    if (setup.d) {
      safeStr(setup.c);
      await deleteCtx(c, setup.c);
      return c.text("Ok");
    }

    checkCtxSetup(setup);

    log.info(`ctx setup ${setup.c}`);
    await setCtxSetup(store(c), setup);

    // A new context may request cron; invalidate so the scheduler resolves it.
    await scheduler(c).invalidate(setup.c);

    return c.text("Ok");
  });

  app.put("/:ctx/_vm_/config", async (c) => {
    // The target context comes from the body's `c` field, not the path
    // segment; the body must be decoded before authorization.
    const config = decodeCtxConfig(await readBody(c));
    await requireCtxAdmin(c, config.c);
    checkCtxConfig(config);

    log.info(`ctx config ${config.c} (code: ${config.l ? "yes" : "no"})`);
    await setCtxConfig(store(c), config);

    // The code (and thus the requested cron interval) may have changed.
    await scheduler(c).invalidate(config.c);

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

  app.get("/_vm_/obj-backup-list", async (c) => {
    requireSysAdmin(c);
    const { createdGt, limit } = listQuery(c);
    const metaList = await objBackupList(store(c), createdGt, limit);
    return c.body(toBody(new ObjListResponse({ metaList }).toMsgpack()), 200, {
      "Content-Type": MSGPACK,
    });
  });

  app.get("/_vm_/obj-backup-list/", async (c) => {
    requireSysAdmin(c);
    const { createdGt, limit } = listQuery(c);
    const metaList = await objBackupList(store(c), createdGt, limit);
    return c.body(toBody(new ObjListResponse({ metaList }).toMsgpack()), 200, {
      "Content-Type": MSGPACK,
    });
  });

  app.get("/_vm_/obj-backup-get", async (c) => {
    requireSysAdmin(c);
    const meta = c.req.query("meta");
    if (meta === undefined || meta.length === 0) {
      throw badRequest("missing meta");
    }
    const { meta: outMeta, data } = await objBackupGet(store(c), meta);
    return c.body(toBody(data), 200, {
      "Content-Type": OCTET_STREAM,
      "X-VM-Meta": outMeta,
    });
  });

  app.put("/_vm_/obj-backup-put", async (c) => {
    requireSysAdmin(c);
    const meta = c.req.query("meta");
    if (meta === undefined || meta.length === 0) {
      throw badRequest("missing meta");
    }
    const data = new Uint8Array(await c.req.arrayBuffer());
    const outMeta = await objBackupPut(store(c), meta, data);
    return c.text(outMeta);
  });

  app.get("/_vm_/stripe-config", async (c) => {
    requireSysAdmin(c);
    const config = await scheduler(c).getStripeConfig();
    if (config === null) {
      throw notFound("no stripe config");
    }
    return c.json(config);
  });

  app.put("/_vm_/stripe-config", async (c) => {
    requireSysAdmin(c);

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw badRequest("invalid stripe config");
    }

    const config = validateStripeConfig(raw);
    await scheduler(c).setStripeConfig(config);

    return c.text("Ok");
  });
}
