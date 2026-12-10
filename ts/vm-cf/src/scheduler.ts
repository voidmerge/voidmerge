import { DurableObject } from "cloudflare:workers";
import { getCtxConfig, getCtxSetup, listCtxAll } from "./ctx-store.js";
import { runCodeConfig, runCron } from "./fn-runner.js";
import { nowSecs, objPrune, type ObjStore } from "./obj-store.js";

/**
 * The name of the single scheduler instance.
 *
 * A VoidMerge deployment has exactly one scheduler; it drives cron for every
 * context and performs the periodic object-store prune. Safe-string characters
 * only, so it is a valid Durable Object name.
 */
export const SCHEDULER_NAME = "__vm_scheduler";

/**
 * Minimum cron interval, in seconds.
 *
 * vm-cf accepts 60s granularity: any smaller requested interval is clamped up,
 * and due times are rounded up to a 60s boundary so all minute-interval
 * contexts coalesce onto a single alarm.
 */
const MIN_INTERVAL_SECS = 60;

/**
 * How often the object store is pruned, in seconds.
 *
 * Mirrors the intent of `ObjFile`'s periodic prune task
 * (`rs/voidmerge/src/obj/obj_file.rs`), coarsened to the scheduler's cadence.
 */
const PRUNE_SECS = 60;

/**
 * How often the context list is re-read from D1, in seconds.
 *
 * Bounds discovery of contexts written out of band (the normal create/config
 * path pokes {@link Scheduler.invalidate} directly).
 */
const REFRESH_SECS = 60;

/**
 * Maximum number of cron executions per tick.
 *
 * A tick that still has due work left re-arms for the next second, so a large
 * backlog is drained without a single alarm running unbounded.
 */
const MAX_CRON_PER_TICK = 64;

/**
 * Page size for Durable Object storage listing.
 */
const PAGE = 1000;

/**
 * Storage key prefixes/keys.
 */
const IV = "iv:"; // iv:{ctx}          -> resolved cron interval secs (0 = none)
const LAST = "last:"; // last:{ctx}          -> last cron run, epoch secs
const DIRTY = "dirty:"; // dirty:{ctx}         -> needs re-resolution
const LAST_PRUNE = "lastPrune"; // last prune, epoch secs
const LAST_REFRESH = "lastRefresh"; // last ctx-list refresh, epoch secs

/**
 * Round a time (epoch seconds) up to the next 60s boundary.
 */
function bucketCeil(secs: number): number {
  return Math.ceil(secs / MIN_INTERVAL_SECS) * MIN_INTERVAL_SECS;
}

/**
 * The loopback shape used to mint a ctx-scoped {@link VmOps} stub.
 */
interface LoopbackExports {
  VmOps(options: { props: { ctx: string } }): unknown;
}

/**
 * Singleton scheduler Durable Object.
 *
 * Responsibilities:
 * - Resolve and cache each context's `codeConfig` interval (invalidated by the
 *   admin `ctx-setup` / `config` handlers), so the sandbox `codeConfigReq` never
 *   runs on the cron timer path.
 * - Run `cronReq` for every context that is due, each on its own cached worker.
 * - Prune expired objects from the shared index + bucket.
 * - Keep exactly one alarm armed for the next time any of the above is due.
 *
 * Cron runs at 60s granularity; a context's requested interval is clamped to at
 * least {@link MIN_INTERVAL_SECS}.
 */
export class Scheduler extends DurableObject<Env> {
  /**
   * Construct the scheduler and make sure an alarm is armed.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      await this.#ensureAlarm(nowSecs());
    });
  }

  /**
   * The object store backing the host's bindings.
   */
  #store(): ObjStore {
    return { db: this.env.DB_CTX, bucket: this.env.R2_OBJ };
  }

  /**
   * A ctx-scoped {@link VmOps} stub for the sandbox to call back into.
   */
  #ops(ctxName: string): unknown {
    const exports = this.ctx.exports as unknown as LoopbackExports;
    return exports.VmOps({ props: { ctx: ctxName } });
  }

  /**
   * Mark a context for re-resolution and wake the scheduler soon.
   *
   * Called by the admin `ctx-setup` / `config` handlers: a config change can
   * change the requested cron interval, so the cached value must be refreshed.
   */
  async invalidate(ctxName: string): Promise<void> {
    await this.ctx.storage.put(DIRTY + ctxName, true);
    await this.#wakeSoon();
  }

  /**
   * Wake the scheduler soon.
   *
   * Called by the watchdog `scheduled()` trigger to bootstrap or repair the
   * alarm, and to force a context-list refresh.
   */
  async ensure(): Promise<void> {
    await this.#wakeSoon();
  }

  /**
   * The alarm handler: run one tick and always leave an alarm armed.
   */
  async alarm(): Promise<void> {
    const now = nowSecs();
    try {
      await this.tick(now);
    } catch (err) {
      // Never let the alarm surface as uncaught (which workerd would retry with
      // backoff); log and re-arm instead.
      console.error("scheduler: tick failed", err);
      await this.#arm(now);
    }
  }

  /**
   * Run one scheduling pass at time `now` (epoch seconds).
   *
   * Exposed as a deterministic time seam for tests.
   */
  async tick(now: number): Promise<void> {
    await this.#refresh(now);
    await this.#resolveDirty(now);
    await this.#runDue(now);
    await this.#prune(now);
    await this.#arm(now);
  }

  /**
   * Ensure an alarm is armed for the next needed time.
   */
  async #ensureAlarm(now: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.#arm(now);
    }
  }

  /**
   * Arm an alarm at `now + 1s` unless one is already sooner.
   */
  async #wakeSoon(): Promise<void> {
    const want = (nowSecs() + 1) * 1000;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > want) {
      await this.ctx.storage.setAlarm(want);
    }
  }

  /**
   * Read every storage entry under `prefix`, paginating.
   */
  async #entries(prefix: string): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    let start: string | undefined;
    for (;;) {
      const page = await this.ctx.storage.list<unknown>({
        prefix,
        start,
        limit: PAGE,
      });
      for (const [key, value] of page) {
        out.set(key, value);
      }
      if (page.size < PAGE) {
        break;
      }
      const keys = [...page.keys()];
      start = keys[keys.length - 1];
      if (start === undefined) {
        break;
      }
    }
    return out;
  }

  /**
   * Re-read the context list and mark any newly-seen context dirty.
   */
  async #refresh(now: number): Promise<void> {
    const lastRaw = await this.ctx.storage.get<number>(LAST_REFRESH);
    const last = typeof lastRaw === "number" ? lastRaw : 0;
    if (now - last < REFRESH_SECS) {
      return;
    }
    await this.ctx.storage.put(LAST_REFRESH, now);

    const ctxs = await listCtxAll(this.#store());
    const known = new Set(
      [...(await this.#entries(IV)).keys()].map((key) => key.slice(IV.length)),
    );
    for (const ctxName of ctxs) {
      if (!known.has(ctxName)) {
        await this.ctx.storage.put(DIRTY + ctxName, true);
      }
    }
  }

  /**
   * Resolve the interval for every dirty context.
   */
  async #resolveDirty(now: number): Promise<void> {
    const dirty = await this.#entries(DIRTY);
    for (const key of dirty.keys()) {
      const ctxName = key.slice(DIRTY.length);
      await this.#resolve(ctxName, now);
      await this.ctx.storage.delete(key);
    }
  }

  /**
   * Run `codeConfig` for one context and cache its interval.
   */
  async #resolve(ctxName: string, now: number): Promise<void> {
    try {
      const [config, setup] = await Promise.all([
        getCtxConfig(this.#store(), ctxName),
        getCtxSetup(this.#store(), ctxName),
      ]);
      if (config === null) {
        await this.ctx.storage.put(IV + ctxName, 0);
      } else {
        const secs = await runCodeConfig({
          env: this.env,
          ops: this.#ops(ctxName),
          ctx: ctxName,
          config,
          timeoutSecs: setup?.t ?? 10.0,
        });
        await this.ctx.storage.put(IV + ctxName, secs ?? 0);
      }
    } catch (err) {
      console.error(`scheduler: code config failed for ${ctxName}`, err);
      await this.ctx.storage.put(IV + ctxName, 0);
    }
    await this.ctx.storage.put(LAST + ctxName, now);
  }

  /**
   * Run `cronReq` for every context whose next-due time has passed.
   */
  async #runDue(now: number): Promise<void> {
    const ivs = await this.#entries(IV);
    let ran = 0;
    for (const [key, value] of ivs) {
      const iv = value as number;
      if (typeof iv !== "number" || iv <= 0) {
        continue;
      }
      if (ran >= MAX_CRON_PER_TICK) {
        // Remaining due work re-arms for ~now (see #arm), draining over ticks.
        break;
      }
      const ctxName = key.slice(IV.length);
      const lastRaw = await this.ctx.storage.get<number>(LAST + ctxName);
      const last = typeof lastRaw === "number" ? lastRaw : 0;
      if (bucketCeil(last + Math.max(iv, MIN_INTERVAL_SECS)) > now) {
        continue;
      }
      await this.#runCtxCron(ctxName, now);
      ran++;
    }
  }

  /**
   * Run one context's cron handler.
   */
  async #runCtxCron(ctxName: string, now: number): Promise<void> {
    try {
      const [config, setup] = await Promise.all([
        getCtxConfig(this.#store(), ctxName),
        getCtxSetup(this.#store(), ctxName),
      ]);
      if (config === null) {
        await this.ctx.storage.put(IV + ctxName, 0);
        return;
      }
      await runCron({
        env: this.env,
        ops: this.#ops(ctxName),
        ctx: ctxName,
        config,
        timeoutSecs: setup?.t ?? 10.0,
      });
    } catch (err) {
      console.error(`scheduler: cron failed for ${ctxName}`, err);
    }
    // Stamp even on failure so a broken context cannot hot-loop.
    await this.ctx.storage.put(LAST + ctxName, now);
  }

  /**
   * Prune expired objects when the cadence has elapsed.
   */
  async #prune(now: number): Promise<void> {
    const lastRaw = await this.ctx.storage.get<number>(LAST_PRUNE);
    const last = typeof lastRaw === "number" ? lastRaw : 0;
    if (now - last < PRUNE_SECS) {
      return;
    }
    await this.ctx.storage.put(LAST_PRUNE, now);
    try {
      await objPrune(this.#store(), now);
    } catch (err) {
      console.error("scheduler: prune failed", err);
    }
  }

  /**
   * Arm the single alarm for the next needed cron or prune time.
   */
  async #arm(now: number): Promise<void> {
    let next = now + REFRESH_SECS;

    const ivs = await this.#entries(IV);
    for (const [key, value] of ivs) {
      const iv = value as number;
      if (typeof iv !== "number" || iv <= 0) {
        continue;
      }
      const ctxName = key.slice(IV.length);
      const lastRaw = await this.ctx.storage.get<number>(LAST + ctxName);
      const last = typeof lastRaw === "number" ? lastRaw : 0;
      const due = bucketCeil(last + Math.max(iv, MIN_INTERVAL_SECS));
      if (due < next) {
        next = due;
      }
    }

    const lastPruneRaw = await this.ctx.storage.get<number>(LAST_PRUNE);
    const lastPrune = typeof lastPruneRaw === "number" ? lastPruneRaw : 0;
    const pruneDue = lastPrune + PRUNE_SECS;
    if (pruneDue < next) {
      next = pruneDue;
    }

    await this.ctx.storage.setAlarm(Math.max(next, now + 1) * 1000);
  }
}
