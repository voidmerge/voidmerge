import { CtxConfig, parseObjMeta } from "@voidmerge/voidmerge-types";
import { getCtxDocs, type CtxDocsMemo } from "./ctx-store.js";
import { badRequest, internalServerError } from "./errors.js";
import { DEFAULT_HEAP_BYTES, runObjCheck } from "./fn-runner.js";
import { log } from "./log.js";
import { nowSecs, objPut, safeStr, type ObjStore } from "./obj-store.js";

/**
 * Inputs to {@link putCtxObject}.
 */
export interface PutCtxObjectInput {
  /** The host bindings. */
  env: Env;
  /** The context the object belongs to; must match the meta's `ctx` segment. */
  ctx: string;
  /** The raw meta path (`c/{ctx}/{...}`) before created/byteLength stamping. */
  rawMeta: string;
  /** The raw payload to store. */
  data: Uint8Array;
  /**
   * When true, preserve an explicit `created` segment (`>= 1`) verbatim,
   * mirroring `Server::obj_put`; when false, always stamp the current time,
   * mirroring the guest `op_obj_put`.
   */
  preserveCreated: boolean;
  /** The ctx-scoped `VmOps` stub bound into the sandbox worker. */
  ops: unknown;
  /**
   * An optional per-request memo of already-loaded context documents (see
   * `requestDocsMemo`). The admin obj-put route passes the memo populated by
   * `requireCtxAdmin`, so the context's documents are read only once.
   */
  memo?: CtxDocsMemo;
}

/**
 * The object store backing the host's bindings.
 */
function store(env: Env): ObjStore {
  return { db: env.DB_CTX, bucket: env.R2_OBJ };
}

/**
 * Store a context (`c/{ctx}`) object, running the context's object check first.
 *
 * This is the single host-side chokepoint for context obj-puts: both the admin
 * `PUT /:ctx/_vm_/obj-put/:path{.+}` route and the guest `VM.objPut` capability
 * (via {@link VmOps}) call it, so no path can store an object without the
 * context having approved it. Mirrors the Rust `Server::obj_put` (admin) and
 * `op_obj_put` (guest).
 *
 * @returns the finalized meta path that was stored.
 */
export async function putCtxObject(input: PutCtxObjectInput): Promise<string> {
  const { env, ctx, rawMeta, data, preserveCreated, ops, memo } = input;

  const {
    sysPrefix,
    ctx: metaCtx,
    appPath,
    createdSecs,
    expiresSecs,
  } = parseObjMeta(rawMeta);
  if (sysPrefix !== "c") {
    throw internalServerError("invalid sys prefix");
  }
  if (metaCtx !== ctx) {
    throw internalServerError("invalid sys context");
  }
  safeStr(appPath);
  if (appPath.length === 0) {
    throw badRequest("appPath cannot be empty");
  }

  // Mirror `Server::obj_put`: an explicit non-zero `created` segment is
  // preserved verbatim; otherwise the current time is stamped.
  const rawCreated = rawMeta.split("/")[3] ?? "";
  const created =
    preserveCreated && createdSecs >= 1 ? rawCreated : String(nowSecs());
  const meta = `c/${ctx}/${appPath}/${created}/${expiresSecs}/${data.length}`;
  log.diag(`putCtxObject ctx=${ctx} meta=${meta} bytes=${data.length}`);

  const objStore = store(env);
  const { config, setup } = await getCtxDocs(objStore, ctx, memo);

  // Follow Rust (`ObjWrap::list_ctx_all` / `Ctx::obj_check_req`): a context
  // with a setup but no config is still present and is checked against its
  // default (empty) code, which simply fails the check.
  const ctxConfig = config ?? new CtxConfig({ c: ctx });

  // Fast-path the empty-code case: there is no `globalThis.vm` to approve the
  // object, so skip spinning up a dynamic worker (isolate load, guest CPU, and
  // a meter RPC) just to fail.
  if (!ctxConfig.l) {
    // A context with no stored code cannot approve any object. This is almost
    // always a misconfiguration, so surface it.
    log.warn(
      `putCtxObject ctx=${ctx} has no config code; object check cannot pass`,
    );
    throw internalServerError("object check failed");
  }

  await runObjCheck({
    env,
    ops,
    ctx,
    config: ctxConfig,
    timeoutSecs: setup?.t ?? 10.0,
    heapBytes: setup?.h ?? DEFAULT_HEAP_BYTES,
    meta,
    data,
  });

  await objPut(objStore, meta, data);
  return meta;
}
