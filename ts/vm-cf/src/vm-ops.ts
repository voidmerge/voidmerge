import { parseObjMeta } from "@voidmerge/voidmerge-types";
import { WorkerEntrypoint } from "cloudflare:workers";
import { putCtxObject } from "./ctx-obj.js";
import { msgNamespace } from "./do-ns.js";
import { internalServerError, notFound } from "./errors.js";
import type { Msg } from "./handlers/messaging.js";
import { configureLog, log } from "./log.js";
import { recordMeter } from "./meter.js";
import { objGet, objList, objRm, safeStr, type ObjStore } from "./obj-store.js";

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
   * Configure the logger from the bindings.
   *
   * `VmOps` is a separate entrypoint and may run in an isolate that has not
   * executed any other `configureLog` call site (for example the cron path,
   * where the stub is minted by the `Scheduler` Durable Object). Without this,
   * the module-level production flag would stay at its non-production default
   * and the `ops.*` diagnostics would leak into production logs.
   */
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);
    configureLog(env);
  }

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
   * A ctx-scoped {@link VmOps} stub, used to re-enter the sandbox's object
   * check. Mirrors the `VmOps` loopback wiring in `scheduler.ts` /
   * `handlers/functions.ts`.
   */
  #ops(): unknown {
    const exports = this.ctx.exports as unknown as {
      VmOps(options: { props: VmOpsProps }): unknown;
    };
    return exports.VmOps({ props: { ctx: this.#ctx() } });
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
   * Store a context object, running the context's object check first.
   *
   * The wrapper forwards the guest's raw `{ meta, data }` unchanged; this
   * method normalizes the meta (`created` stamped with the host's current time,
   * `byte_length` taken from the payload), runs the check, and only then
   * stores. This is the single chokepoint the guest obj-put path shares with
   * the admin obj-put route (see {@link putCtxObject}).
   *
   * On failure it returns `{ error }` rather than throwing: a throw would cross
   * the sandbox RPC boundary and workerd would log it as an "uncaught
   * exception" for every denial. The wrapper (`fn-runner.ts`) converts the
   * structured error back into a thrown `Error` inside the sandbox, so guest
   * code still sees a rejection.
   */
  async objPut(input: {
    meta: string;
    data: Uint8Array;
  }): Promise<{ meta: string } | { error: string }> {
    log.diag(`ops.objPut ctx=${this.#ctx()} meta=${input.meta}`);
    try {
      const meta = await putCtxObject({
        env: this.env,
        ctx: this.#ctx(),
        rawMeta: input.meta,
        data: input.data,
        preserveCreated: false,
        ops: this.#ops(),
      });
      return { meta };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Fetch a context object by meta path.
   */
  async objGet(input: {
    meta: string;
  }): Promise<{ meta: string; data: Uint8Array }> {
    log.diag(`ops.objGet ctx=${this.#ctx()} meta=${input.meta}`);
    this.#requireCtxMeta(input.meta);
    const { meta, data } = await objGet(this.#store(), input.meta);
    const meterPromise = recordMeter(
      this.env,
      this.#ctx(),
      "egress_byte",
      meta.length + data.length,
    );
    if (meterPromise) {
      this.ctx.waitUntil(meterPromise);
    }
    return { meta, data };
  }

  /**
   * Remove a context object by meta path.
   */
  async objRm(input: { meta: string }): Promise<void> {
    log.diag(`ops.objRm ctx=${this.#ctx()} meta=${input.meta}`);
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
    log.diag(
      `ops.objList ctx=${this.#ctx()} prefix=${input.appPathPrefix} limit=${input.limit}`,
    );
    const metaList = await objList(
      this.#store(),
      {
        sysPrefix: "c",
        ctx: this.#ctx(),
        appPathPrefix: input.appPathPrefix,
      },
      input.createdGt,
      input.limit,
    );
    const metaBytes = metaList.reduce((sum, meta) => sum + meta.length, 0);
    const meterPromise = recordMeter(
      this.env,
      this.#ctx(),
      "egress_byte",
      metaBytes,
    );
    if (meterPromise) {
      this.ctx.waitUntil(meterPromise);
    }
    return { metaList };
  }

  /**
   * The context's message Durable Object stub.
   *
   * Channels are scoped to the context, so every operation routes to the same
   * per-context instance as the `msg-listen` WebSocket handler.
   */
  #msg(): DurableObjectStub<Msg> {
    // The `MSG` binding references the worker by name, so the generated `Env`
    // type is the untyped `DurableObjectNamespace`; apply the `Msg` RPC shape.
    const ns = msgNamespace(this.env) as unknown as DurableObjectNamespace<Msg>;
    return ns.getByName(this.#ctx());
  }

  /**
   * Create a new message channel in this context.
   */
  async msgNew(): Promise<{ msgId: string }> {
    log.diag(`ops.msgNew ctx=${this.#ctx()}`);
    return await this.#msg().msgNew();
  }

  /**
   * List the context's message channels that have an attached listener.
   */
  async msgList(): Promise<{ msgIdList: string[] }> {
    log.diag(`ops.msgList ctx=${this.#ctx()}`);
    return await this.#msg().msgList();
  }

  /**
   * Send an application message over a channel.
   *
   * Mirrors `op_msg_send`: the message is wrapped as a `Message::App` and
   * delivered to the channel's listener. A channel that is unknown or already
   * closed is a 404.
   */
  async msgSend(input: { msgId: string; msg: Uint8Array }): Promise<void> {
    log.diag(`ops.msgSend ctx=${this.#ctx()} msgId=${input.msgId}`);
    safeStr(input.msgId);
    const sent = await this.#msg().msgSend(input);
    if (!sent) {
      throw notFound("msg channel closed");
    }
  }
}
