import { DurableObject } from "cloudflare:workers";
import { getCtxConfig, getCtxSetup, listCtxAll } from "./ctx-store.js";
import { DEFAULT_HEAP_BYTES, runCodeConfig, runCron } from "./fn-runner.js";
import {
  reportStripe,
  SCHEDULER_NAME,
  type MeterName,
  type MeterSnapshot,
  type StripeUsageConfig,
} from "./meter.js";
import { nowSecs, objMeter, objPrune, type ObjStore } from "./obj-store.js";

/**
 * The name of the single scheduler instance.
 *
 * A VoidMerge deployment has exactly one scheduler; it drives cron for every
 * context and performs the periodic object-store prune. Safe-string characters
 * only, so it is a valid Durable Object name.
 *
 * Re-exported from `meter.ts` (its canonical home) so existing importers are
 * unaffected.
 */
export { SCHEDULER_NAME };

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
 * How often object storage is sampled into the `obj_store_byte_min` meter, in
 * seconds. Mirrors the ~60s sampling in `ObjFile`
 * (`rs/voidmerge/src/obj/obj_file.rs`).
 */
const STORE_SAMPLE_SECS = 60;

/**
 * How often accumulated meters are reported to Stripe, in seconds.
 *
 * Mirrors the Rust stripe hook's 5-minute check interval.
 */
const REPORT_SECS = 60 * 5;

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
const METER = "meter:"; // meter:{ctx}:{name} -> accumulated meter value
const STRIPE_CONFIG = "stripeConfig"; // the StripeUsageConfig document
const LAST_REPORT = "lastReport"; // last stripe report, epoch secs
const LAST_STORE_SAMPLE = "lastStoreSample"; // last storage sample, epoch secs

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
 * - Accumulate per-context meters and sample object storage on a ~60s cadence.
 * - Take the meter snapshot every 5 minutes and report it to Stripe when a
 *   configuration is set.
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
   * Increment an accumulated meter for a context.
   *
   * Called fire-and-forget by the instrumentation in `fn-runner.ts` and the
   * object/function handlers. The Durable Object is single-threaded, so the
   * read-modify-write is not racy. Lost updates (eviction, dropped promise)
   * only under-report, which is acceptable.
   */
  async recordMeter(
    ctxName: string,
    meter: MeterName,
    value: number,
  ): Promise<void> {
    if (!Number.isFinite(value) || value <= 0) {
      return;
    }
    const key = `${METER}${ctxName}:${meter}`;
    const current = (await this.ctx.storage.get<number>(key)) ?? 0;
    await this.ctx.storage.put(key, current + value);
  }

  /**
   * Read the stored Stripe usage configuration, or `null` when none is set.
   */
  async getStripeConfig(): Promise<StripeUsageConfig | null> {
    return (
      (await this.ctx.storage.get<StripeUsageConfig>(STRIPE_CONFIG)) ?? null
    );
  }

  /**
   * Store the Stripe usage configuration, replacing any previous value.
   *
   * Persisted in Durable Object storage, so it survives eviction, restarts, and
   * deploys. Callers are responsible for validating the shape.
   */
  async setStripeConfig(config: StripeUsageConfig): Promise<void> {
    await this.ctx.storage.put(STRIPE_CONFIG, config);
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
    await this.#sampleStorage(now);
    await this.#reportMeters(now);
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
          heapBytes: setup?.h ?? DEFAULT_HEAP_BYTES,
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
        heapBytes: setup?.h ?? DEFAULT_HEAP_BYTES,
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
   * Sample the object store and accumulate `obj_store_byte_min`.
   *
   * Mirrors `ObjFile`'s meter task: the storage bytes are multiplied by the
   * minutes elapsed since the previous sample. The first sample only records
   * the timestamp (there is no elapsed window yet).
   */
  async #sampleStorage(now: number): Promise<void> {
    const lastRaw = await this.ctx.storage.get<number>(LAST_STORE_SAMPLE);
    const last = typeof lastRaw === "number" ? lastRaw : 0;
    if (now - last < STORE_SAMPLE_SECS) {
      return;
    }
    await this.ctx.storage.put(LAST_STORE_SAMPLE, now);

    // The first sample has no window to integrate over.
    if (last <= 0) {
      return;
    }
    const diffMin = (now - last) / 60;
    if (diffMin <= 0) {
      return;
    }

    try {
      const byCtx = await objMeter(this.#store());
      for (const [ctxName, bytes] of Object.entries(byCtx)) {
        await this.recordMeter(
          ctxName,
          "obj_store_byte_min",
          Math.floor(bytes * diffMin),
        );
      }
    } catch (err) {
      console.error("scheduler: storage meter failed", err);
    }
  }

  /**
   * Take the accumulated meter snapshot, clear it, and report it to Stripe.
   *
   * The snapshot is taken (and the counters cleared) on every cycle even when
   * no configuration is set, so the counters cannot grow without bound.
   * Contexts absent from the configuration are dropped, matching the Rust
   * hook's `HashMap::take` semantics.
   */
  async #reportMeters(now: number): Promise<void> {
    const lastRaw = await this.ctx.storage.get<number>(LAST_REPORT);
    const last = typeof lastRaw === "number" ? lastRaw : 0;
    if (last > 0 && now - last < REPORT_SECS) {
      return;
    }
    await this.ctx.storage.put(LAST_REPORT, now);

    const snapshot: MeterSnapshot = {};
    const entries = await this.#entries(METER);
    if (entries.size === 0) {
      return;
    }

    const keys: string[] = [];
    for (const [key, value] of entries) {
      keys.push(key);
      const rest = key.slice(METER.length);
      const idx = rest.lastIndexOf(":");
      if (idx < 0) {
        continue;
      }
      const ctxName = rest.slice(0, idx);
      const meter = rest.slice(idx + 1);
      (snapshot[ctxName] ??= {})[meter] = typeof value === "number" ? value : 0;
    }
    await this.ctx.storage.delete(keys);

    let config: StripeUsageConfig | null;
    try {
      config = await this.getStripeConfig();
    } catch (err) {
      console.error("scheduler: stripe config read failed", err);
      return;
    }
    if (config === null) {
      return;
    }

    try {
      await reportStripe(config, snapshot);
    } catch (err) {
      console.error("scheduler: stripe report failed", err);
    }
  }

  /**
   * Arm the single alarm for the next needed cron, prune, or meter-report time.
   *
   * The deadline is capped at {@link REPORT_SECS}, so a meter report is never
   * delayed past its cadence even if {@link REFRESH_SECS} or a context's cron
   * interval is larger.
   */
  async #arm(now: number): Promise<void> {
    // Cap the base at the report cadence, not just the refresh cadence.
    let next = now + Math.min(REFRESH_SECS, REPORT_SECS);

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

    // Schedule a due (or overdue) meter report.
    const lastReportRaw = await this.ctx.storage.get<number>(LAST_REPORT);
    const lastReport = typeof lastReportRaw === "number" ? lastReportRaw : 0;
    const reportDue =
      lastReport > 0 ? lastReport + REPORT_SECS : now + REPORT_SECS;
    if (reportDue < next) {
      next = reportDue;
    }

    await this.ctx.storage.setAlarm(Math.max(next, now + 1) * 1000);
  }
}
