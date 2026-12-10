import { formatObjMeta, parseObjMeta } from "@voidmerge/voidmerge-types";
import { WorkerEntrypoint } from "cloudflare:workers";
import { badRequest, internalServerError } from "./errors.js";
import {
  nowSecs,
  objGet,
  objList,
  objPut,
  objRm,
  safeStr,
  type ObjStore,
} from "./obj-store.js";

/**
 * Props delivered to a {@link VmOps} instance.
 *
 * The context identifier is fixed by the host when the stub is created; it is
 * never read from guest input, so a sandboxed context can never reach another
 * context's objects.
 */
export interface VmOpsProps {
  ctx: string;
}

/**
 * The capability surface exposed to sandboxed context code.
 *
 * The dynamic worker is never given raw `D1`/`R2`/Durable Object bindings.
 * Instead it receives a stub of this class, scoped to its own context via
 * {@link VmOpsProps}. This mirrors the per-operation context checks in the Rust
 * server (`op_obj_get`/`op_obj_rm` in `rs/voidmerge/src/js.rs`).
 *
 * The guest-facing `VM.*` shape is assembled by the wrapper module in
 * `fn-runner.ts`; the methods here intentionally keep the flat
 * `{ meta, data }`-style arguments the wrapper forwards.
 */
export class VmOps extends WorkerEntrypoint<Env, VmOpsProps> {
  /**
   * The object store backing the host's bindings.
   */
  #store(): ObjStore {
    return { db: this.env.DB_CTX, bucket: this.env.R2_OBJ };
  }

  /**
   * The context this stub is scoped to.
   */
  #ctx(): string {
    return this.ctx.props.ctx;
  }

  /**
   * Reject a meta path outside the `c/{ctx}` namespace.
   */
  #requireCtxMeta(meta: string): void {
    const { sysPrefix, ctx } = parseObjMeta(meta);
    if (sysPrefix !== "c") {
      throw internalServerError("invalid sys prefix");
    }
    if (ctx !== this.#ctx()) {
      throw internalServerError("invalid sys context");
    }
  }

  /**
   * Normalize a guest-supplied meta into a finalized context object path.
   *
   * Mirrors `op_obj_put` (`rs/voidmerge/src/js.rs`): the guest's `appPath` and
   * `expires` are preserved, while `created` is stamped with the host's current
   * time and `byte_length` is taken from the payload.
   *
   * The wrapper calls this *before* running the object check, so the check
   * receives the same finalized meta that is ultimately stored.
   */
  async objNorm(input: { meta: string; data: Uint8Array }): Promise<string> {
    const { appPath, expiresSecs } = parseObjMeta(input.meta);
    safeStr(appPath);
    if (appPath.length === 0) {
      throw badRequest("appPath cannot be empty");
    }
    return formatObjMeta({
      sysPrefix: "c",
      ctx: this.#ctx(),
      appPath,
      createdSecs: nowSecs(),
      expiresSecs,
      byteLength: input.data.length,
    });
  }

  /**
   * Store an already-normalized context object.
   */
  async objPut(input: {
    meta: string;
    data: Uint8Array;
  }): Promise<{ meta: string }> {
    this.#requireCtxMeta(input.meta);
    safeStr(parseObjMeta(input.meta).appPath);
    await objPut(this.#store(), input.meta, input.data);
    return { meta: input.meta };
  }

  /**
   * Fetch a context object by meta path.
   */
  async objGet(input: {
    meta: string;
  }): Promise<{ meta: string; data: Uint8Array }> {
    this.#requireCtxMeta(input.meta);
    const { meta, data } = await objGet(this.#store(), input.meta);
    return { meta, data };
  }

  /**
   * Remove a context object by meta path.
   */
  async objRm(input: { meta: string }): Promise<void> {
    this.#requireCtxMeta(input.meta);
    await objRm(this.#store(), input.meta);
  }

  /**
   * List context object meta paths under an app-path prefix.
   */
  async objList(input: {
    appPathPrefix: string;
    createdGt: number;
    limit: number;
  }): Promise<{ metaList: string[] }> {
    const prefix = `c/${this.#ctx()}/${input.appPathPrefix}`;
    const metaList = await objList(
      this.#store(),
      prefix,
      input.createdGt,
      input.limit,
    );
    return { metaList };
  }

  /**
   * Not yet implemented: messaging is still a stub in `handlers/messaging.ts`.
   */
  async msgNew(): Promise<never> {
    throw internalServerError("msgNew not implemented");
  }

  /**
   * Not yet implemented: messaging is still a stub in `handlers/messaging.ts`.
   */
  async msgList(): Promise<never> {
    throw internalServerError("msgList not implemented");
  }

  /**
   * Not yet implemented: messaging is still a stub in `handlers/messaging.ts`.
   */
  async msgSend(_input: { msgId: string; msg: Uint8Array }): Promise<never> {
    throw internalServerError("msgSend not implemented");
  }
}
