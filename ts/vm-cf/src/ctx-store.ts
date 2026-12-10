import {
  CtxConfig,
  CtxSetup,
  formatObjMeta,
  parseObjMeta,
} from "@voidmerge/voidmerge-types";
import {
  nowSecs,
  objGet,
  objList,
  objPut,
  type ObjStore,
} from "./obj-store.js";

/**
 * System path prefixes for context metadata.
 *
 * Mirrors `ObjMeta::SYS_CTX_SETUP` (`x`) and `ObjMeta::SYS_CTX_CONFIG` (`d`)
 * in `rs/voidmerge/src/obj.rs`.
 */
const SYS_CTX_SETUP = "x";
const SYS_CTX_CONFIG = "d";

/**
 * The fixed app-path segment used for each stored document.
 */
const SETUP_PATH = "setup";
const CONFIG_PATH = "config";

/**
 * Store a context setup document.
 *
 * Mirrors `ObjWrap::set_ctx_setup`: the MessagePack-encoded setup is written to
 * the object store under `x/{ctx}/setup/{created}/0/{len}`.
 */
export async function setCtxSetup(
  store: ObjStore,
  setup: CtxSetup,
): Promise<void> {
  const data = setup.toMsgpack();
  const meta = formatObjMeta({
    sysPrefix: SYS_CTX_SETUP,
    ctx: setup.c,
    appPath: SETUP_PATH,
    createdSecs: nowSecs(),
    expiresSecs: 0,
    byteLength: data.length,
  });
  await objPut(store, meta, data);
}

/**
 * Store a context config document.
 *
 * Mirrors `ObjWrap::set_ctx_config`: the MessagePack-encoded config is written
 * to the object store under `d/{ctx}/config/{created}/0/{len}`.
 */
export async function setCtxConfig(
  store: ObjStore,
  config: CtxConfig,
): Promise<void> {
  const data = config.toMsgpack();
  const meta = formatObjMeta({
    sysPrefix: SYS_CTX_CONFIG,
    ctx: config.c,
    appPath: CONFIG_PATH,
    createdSecs: nowSecs(),
    expiresSecs: 0,
    byteLength: data.length,
  });
  await objPut(store, meta, data);
}

/**
 * Read a stored document under `{sysPrefix}/{ctx}/{appPath}`.
 *
 * Mirrors `ObjWrap::get_single`: list the single matching meta path and decode
 * its payload. Returns `null` when nothing is stored for the context.
 */
async function getDoc(
  store: ObjStore,
  sysPrefix: string,
  ctx: string,
  appPath: string,
): Promise<Uint8Array | null> {
  const prefix = `${sysPrefix}/${ctx}/${appPath}`;
  const metas = await objList(store, prefix, -Number.MAX_VALUE, 1);
  if (metas.length === 0) {
    return null;
  }
  const { data } = await objGet(store, metas[0]);
  return data;
}

/**
 * Read the context setup document for `ctx`, or `null` when none exists.
 */
export async function getCtxSetup(
  store: ObjStore,
  ctx: string,
): Promise<CtxSetup | null> {
  const data = await getDoc(store, SYS_CTX_SETUP, ctx, SETUP_PATH);
  return data === null ? null : CtxSetup.fromMsgpack(data);
}

/**
 * Read the context config document for `ctx`, or `null` when none exists.
 */
export async function getCtxConfig(
  store: ObjStore,
  ctx: string,
): Promise<CtxConfig | null> {
  const data = await getDoc(store, SYS_CTX_CONFIG, ctx, CONFIG_PATH);
  return data === null ? null : CtxConfig.fromMsgpack(data);
}

/**
 * List every context that has a stored config document.
 *
 * Mirrors the config half of `ObjWrap::list_ctx_all`
 * (`rs/voidmerge/src/obj.rs`): page the `d/` (SYS_CTX_CONFIG) object metas and
 * collect the distinct context identifiers. Used by the scheduler to discover
 * contexts (including any written out of band).
 */
export async function listCtxAll(store: ObjStore): Promise<string[]> {
  const metas = await objList(
    store,
    `${SYS_CTX_CONFIG}/`,
    -Number.MAX_VALUE,
    10000,
  );
  const ctxs = new Set<string>();
  for (const meta of metas) {
    try {
      ctxs.add(parseObjMeta(meta).ctx);
    } catch {
      // Ignore malformed meta paths.
    }
  }
  return [...ctxs];
}
