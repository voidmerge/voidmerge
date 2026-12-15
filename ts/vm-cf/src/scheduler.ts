import { DurableObject } from "cloudflare:workers";
import {
  getCtxDocs,
  invalidateCtxDocs,
  listCtxAll,
  type CtxDocs,
} from "./ctx-store.js";
import { DEFAULT_HEAP_BYTES, runCodeConfig, runCron } from "./fn-runner.js";
import { configureLog, errDetail, log } from "./log.js";
import {
  reportStripe,
  SCHEDULER_NAME,
  type MeterEntry,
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
 * (`rs/voidmerge/src/obj/obj_file.rs`), coarsened to the idle baseline so a
 * fully idle deployment wakes at most every 5 minutes.
 */
const PRUNE_SECS = 300;

/**
 * How often the context list is re-read from D1, in seconds.
 *
 * Bounds discovery of contexts written out of band (the normal create/config
 * path pokes {@link Scheduler.invalidate} directly). Coarsened to the idle
 * baseline; an explicit poke still wakes the scheduler immediately.
 */
const REFRESH_SECS = 300;

/**
 * How often object storage is sampled into the `obj_store_byte_min` meter, in
 * seconds. Mirrors `ObjFile`'s sampling task
 * (`rs/voidmerge/src/obj/obj_file.rs`), coarsened to the idle baseline. The
 * sample integrates over the actual elapsed window, so a coarser cadence does
 * not change the metered quantity.
 */
const STORE_SAMPLE_SECS = 300;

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
 * How long to wait before re-attempting code-config resolution after a failure,
 * in seconds. A broken context is thus retried at most every 5 minutes rather
 * than every tick.
 */
const RESOLVE_BACKOFF_SECS = 300;

/**
 * Page size for Durable Object storage listing.
 */
const PAGE = 1000;

/**
 * Storage key prefixes/keys.
 */
const IV = "iv:"; // iv:{ctx}          -> { iv, last } (see IntervalEntry)
const DIRTY = "dirty:"; // dirty:{ctx}         -> needs re-resolution
const RESOLVE_FAIL = "resolve-fail:"; // resolve-fail:{ctx}  -> last failure, epoch secs
const LAST_PRUNE = "lastPrune"; // last prune, epoch secs
const LAST_REFRESH = "lastRefresh"; // last ctx-list refresh, epoch secs
const STRIPE_CONFIG = "stripeConfig"; // the StripeUsageConfig document
const LAST_REPORT = "lastReport"; // last stripe report, epoch secs
const LAST_STORE_SAMPLE = "lastStoreSample"; // last storage sample, epoch secs

/**
 * The per-context cron state held in the `iv:{ctx}` row.
 *
 * `last` lives here rather than in a separate `last:{ctx}` row so a single
 * `iv:` listing yields both, removing N per-tick reads.
 */
interface IntervalEntry {
  /** Resolved cron interval in seconds (0 = no cron). */
  iv: number;
  /** Last cron run, epoch seconds. */
  last: number;
}

/**
 * The storage state a single tick reads once and threads through its phases.
 */
interface TickState {
  /** `iv:{ctx}` entries, keyed by context name. */
  ivs: Map<string, IntervalEntry>;
  lastRefresh: number;
  lastPrune: number;
  lastSample: number;
  lastReport: number;
}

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
   * In-memory meter accumulator, keyed `"{ctx}:{meter}"`.
   *
   * Increments are buffered here instead of being written through to storage
   * on every event (which costs a read and a write unit each), and flushed into
   * the report snapshot by {@link #reportMeters}. Eviction loses unwritten
   * values, which only under-reports; that is in-budget.
   */
  #meterCache = new Map<string, number>();

  /**
   * In-memory cache of each context's decoded documents, keyed by context.
   *
   * The scheduler re-reads a context's setup/config on every cron tick; caching
   * them here (invalidated by {@link invalidate}/{@link forget}) removes those
   * D1 round trips from the timer path. Lost to eviction, which just re-reads.
   */
  #docsCache = new Map<string, CtxDocs>();

  /**
   * Construct the scheduler and make sure an alarm is armed.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    configureLog(env);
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
   * The context's decoded documents, cached in the Durable Object.
   *
   * The cache is invalidated by {@link invalidate}/{@link forget} (the admin
   * paths that change a context's documents), so the timer path never pays a
   * D1 read once a context has been resolved.
   */
  async #docs(ctxName: string): Promise<CtxDocs> {
    const cached = this.#docsCache.get(ctxName);
    if (cached !== undefined) {
      return cached;
    }
    const docs = await getCtxDocs(this.#store(), ctxName);
    this.#docsCache.set(ctxName, docs);
    return docs;
  }

  /**
   * Mark a context for re-resolution and wake the scheduler soon.
   *
   * Called by the admin `ctx-setup` / `config` handlers: a config change can
   * change the requested cron interval, so the cached value must be refreshed.
   */
  async invalidate(ctxName: string): Promise<void> {
    this.#docsCache.delete(ctxName);
    invalidateCtxDocs(ctxName);
    await this.ctx.storage.put(DIRTY + ctxName, true);
    await this.#wakeSoon();
  }

  /**
   * Forget a deleted context.
   *
   * Drops the cached interval, the dirty marker, and any resolve-failure
   * backoff so the scheduler no longer considers the context. Called by the
   * admin `ctx-setup` delete path, after the context's documents are removed
   * (so `#refresh` cannot rediscover it).
   */
  async forget(ctxName: string): Promise<void> {
    this.#docsCache.delete(ctxName);
    invalidateCtxDocs(ctxName);
    await this.ctx.storage.delete(IV + ctxName);
    await this.ctx.storage.delete(DIRTY + ctxName);
    await this.ctx.storage.delete(RESOLVE_FAIL + ctxName);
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
   * Accumulate one or more meter increments for a context.
   *
   * Called fire-and-forget by the instrumentation in `fn-runner.ts` and the
   * object/function handlers. Values are held in {@link #meterCache} (no
   * storage write), so the Durable Object is single-threaded and the
   * read-modify-write is not racy. Lost updates (eviction, dropped promise)
   * only under-report, which is acceptable.
   */
  async recordMeters(ctxName: string, entries: MeterEntry[]): Promise<void> {
    for (const { meter, value } of entries) {
      if (!Number.isFinite(value) || value <= 0) {
        continue;
      }
      const key = `${ctxName}:${meter}`;
      this.#meterCache.set(key, (this.#meterCache.get(key) ?? 0) + value);
    }
  }

  /**
   * A snapshot of the currently accumulated (unreported) meters.
   *
   * Exposed as an observability/test seam; `#reportMeters` consumes the same
   * shape. Does not clear the buffer.
   */
  getMeterSnapshot(): MeterSnapshot {
    const snapshot: MeterSnapshot = {};
    for (const [key, value] of this.#meterCache) {
      const idx = key.lastIndexOf(":");
      if (idx < 0) {
        continue;
      }
      const ctxName = key.slice(0, idx);
      const meter = key.slice(idx + 1);
      (snapshot[ctxName] ??= {})[meter] = value;
    }
    return snapshot;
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
      log.error("scheduler: tick failed", errDetail(err));
      await this.#arm(now);
    }
  }

  /**
   * Run one scheduling pass at time `now` (epoch seconds).
   *
   * Exposed as a deterministic time seam for tests.
   */
  async tick(now: number): Promise<void> {
    log.diag(`scheduler: tick now=${now}`);
    // Read the storage state a tick needs exactly once, then thread it through
    // every phase (updating the in-memory copy as work happens) so phases do
    // not re-list or re-get.
    const state: TickState = {
      ivs: await this.#readIntervals(),
      lastRefresh: await this.#readSecs(LAST_REFRESH),
      lastPrune: await this.#readSecs(LAST_PRUNE),
      lastSample: await this.#readSecs(LAST_STORE_SAMPLE),
      lastReport: await this.#readSecs(LAST_REPORT),
    };

    await this.#refresh(now, state);
    await this.#resolveDirty(now, state);
    await this.#runDue(now, state);
    await this.#prune(now, state);
    // Report before sampling: the storage sample opens a new window and is
    // reported on the following cycle, so report and sample may share a cadence.
    await this.#reportMeters(now, state);
    await this.#sampleStorage(now, state);
    await this.#arm(now, state);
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

  /** Read a numeric storage value, defaulting to 0. */
  async #readSecs(key: string): Promise<number> {
    const raw = await this.ctx.storage.get<number>(key);
    return typeof raw === "number" ? raw : 0;
  }

  /** Read every `iv:{ctx}` row into a context-keyed map. */
  async #readIntervals(): Promise<Map<string, IntervalEntry>> {
    const out = new Map<string, IntervalEntry>();
    for (const [key, value] of await this.#entries(IV)) {
      const entry = value as Partial<IntervalEntry> | undefined;
      out.set(key.slice(IV.length), {
        iv: typeof entry?.iv === "number" ? entry.iv : 0,
        last: typeof entry?.last === "number" ? entry.last : 0,
      });
    }
    return out;
  }

  /** Persist one context's interval entry. */
  async #putInterval(ctxName: string, entry: IntervalEntry): Promise<void> {
    await this.ctx.storage.put(IV + ctxName, entry);
  }

  /**
   * Re-read the context list and mark any newly-seen context dirty.
   */
  async #refresh(now: number, state: TickState): Promise<void> {
    if (now - state.lastRefresh < REFRESH_SECS) {
      return;
    }
    state.lastRefresh = now;
    await this.ctx.storage.put(LAST_REFRESH, now);

    const ctxs = await listCtxAll(this.#store());
    for (const ctxName of ctxs) {
      if (!state.ivs.has(ctxName)) {
        await this.ctx.storage.put(DIRTY + ctxName, true);
      }
    }
  }

  /**
   * Resolve the interval for every dirty context.
   */
  async #resolveDirty(now: number, state: TickState): Promise<void> {
    const dirty = await this.#entries(DIRTY);
    for (const key of dirty.keys()) {
      const ctxName = key.slice(DIRTY.length);
      const resolved = await this.#resolve(ctxName, now, state);
      // On failure the marker is kept so the context is retried (subject to the
      // backoff) instead of being silently forgotten.
      if (resolved) {
        await this.ctx.storage.delete(key);
      }
    }
  }

  /**
   * Run `codeConfig` for one context and cache its interval.
   *
   * @returns true when the context was resolved (success, or no config), so the
   * caller may clear its dirty marker; false when the attempt is backing off
   * from a recent failure.
   */
  async #resolve(
    ctxName: string,
    now: number,
    state: TickState,
  ): Promise<boolean> {
    const failKey = RESOLVE_FAIL + ctxName;
    const lastFail = await this.ctx.storage.get<number>(failKey);
    if (typeof lastFail === "number" && now - lastFail < RESOLVE_BACKOFF_SECS) {
      // Still within the backoff window: do not spin up the worker.
      return false;
    }

    let entry: IntervalEntry;
    try {
      const { config, setup } = await this.#docs(ctxName);
      if (config === null) {
        entry = { iv: 0, last: now };
      } else {
        const secs = await runCodeConfig({
          env: this.env,
          ops: this.#ops(ctxName),
          ctx: ctxName,
          config,
          timeoutSecs: setup?.t ?? 10.0,
          heapBytes: setup?.h ?? DEFAULT_HEAP_BYTES,
        });
        entry = { iv: secs ?? 0, last: now };
      }
      await this.ctx.storage.delete(failKey);
    } catch (err) {
      log.error(`scheduler: code config failed for ${ctxName}`, errDetail(err));
      entry = { iv: 0, last: now };
      await this.ctx.storage.put(failKey, now);
      state.ivs.set(ctxName, entry);
      await this.#putInterval(ctxName, entry);
      return false;
    }
    state.ivs.set(ctxName, entry);
    await this.#putInterval(ctxName, entry);
    return true;
  }

  /**
   * Run `cronReq` for every context whose next-due time has passed.
   */
  async #runDue(now: number, state: TickState): Promise<void> {
    let ran = 0;
    for (const [ctxName, entry] of state.ivs) {
      const iv = entry.iv;
      if (typeof iv !== "number" || iv <= 0) {
        continue;
      }
      if (ran >= MAX_CRON_PER_TICK) {
        // Remaining due work re-arms for ~now (see #arm), draining over ticks.
        break;
      }
      if (bucketCeil(entry.last + Math.max(iv, MIN_INTERVAL_SECS)) > now) {
        continue;
      }
      await this.#runCtxCron(ctxName, now, state);
      ran++;
    }
  }

  /**
   * Run one context's cron handler.
   */
  async #runCtxCron(
    ctxName: string,
    now: number,
    state: TickState,
  ): Promise<void> {
    try {
      const { config, setup } = await this.#docs(ctxName);
      if (config === null) {
        const entry = { iv: 0, last: now };
        state.ivs.set(ctxName, entry);
        await this.#putInterval(ctxName, entry);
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
      log.error(`scheduler: cron failed for ${ctxName}`, errDetail(err));
    }
    // Stamp even on failure so a broken context cannot hot-loop.
    const entry = { iv: state.ivs.get(ctxName)?.iv ?? 0, last: now };
    state.ivs.set(ctxName, entry);
    await this.#putInterval(ctxName, entry);
  }

  /**
   * Prune expired objects when the cadence has elapsed.
   */
  async #prune(now: number, state: TickState): Promise<void> {
    if (now - state.lastPrune < PRUNE_SECS) {
      return;
    }
    state.lastPrune = now;
    await this.ctx.storage.put(LAST_PRUNE, now);
    try {
      await objPrune(this.#store(), now);
    } catch (err) {
      log.error("scheduler: prune failed", errDetail(err));
    }
  }

  /**
   * Sample the object store and accumulate `obj_store_byte_min`.
   *
   * Mirrors `ObjFile`'s meter task: the storage bytes are multiplied by the
   * minutes elapsed since the previous sample. The first sample only records
   * the timestamp (there is no elapsed window yet).
   */
  async #sampleStorage(now: number, state: TickState): Promise<void> {
    const last = state.lastSample;
    if (now - last < STORE_SAMPLE_SECS) {
      return;
    }
    state.lastSample = now;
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
        await this.recordMeters(ctxName, [
          { meter: "obj_store_byte_min", value: Math.floor(bytes * diffMin) },
        ]);
      }
    } catch (err) {
      log.error("scheduler: storage meter failed", errDetail(err));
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
  async #reportMeters(now: number, state: TickState): Promise<void> {
    const last = state.lastReport;
    if (last > 0 && now - last < REPORT_SECS) {
      return;
    }
    state.lastReport = now;
    await this.ctx.storage.put(LAST_REPORT, now);

    // Snapshot and clear in one step: the buffer is consumed on the cadence
    // even when no Stripe configuration is set, so it cannot grow unbounded.
    const snapshot = this.getMeterSnapshot();
    this.#meterCache.clear();
    if (Object.keys(snapshot).length === 0) {
      return;
    }

    let config: StripeUsageConfig | null;
    try {
      config = await this.getStripeConfig();
    } catch (err) {
      log.error("scheduler: stripe config read failed", errDetail(err));
      return;
    }
    if (config === null) {
      return;
    }

    try {
      await reportStripe(config, snapshot);
    } catch (err) {
      log.error("scheduler: stripe report failed", errDetail(err));
    }
  }

  /**
   * Arm the single alarm for the next needed cron, prune, or meter-report time.
   *
   * The deadline is capped at {@link REPORT_SECS}, so a meter report is never
   * delayed past its cadence even if {@link REFRESH_SECS} or a context's cron
   * interval is larger.
   */
  async #arm(now: number, state?: TickState): Promise<void> {
    // Cap the base at the report cadence, not just the refresh cadence.
    let next = now + Math.min(REFRESH_SECS, REPORT_SECS);

    const ivs = state ? state.ivs : await this.#readIntervals();
    for (const entry of ivs.values()) {
      const iv = entry.iv;
      if (typeof iv !== "number" || iv <= 0) {
        continue;
      }
      const due = bucketCeil(entry.last + Math.max(iv, MIN_INTERVAL_SECS));
      if (due < next) {
        next = due;
      }
    }

    const lastPrune = state
      ? state.lastPrune
      : await this.#readSecs(LAST_PRUNE);
    const pruneDue = lastPrune + PRUNE_SECS;
    if (pruneDue < next) {
      next = pruneDue;
    }

    // Schedule a due (or overdue) meter report.
    const lastReport = state
      ? state.lastReport
      : await this.#readSecs(LAST_REPORT);
    const reportDue =
      lastReport > 0 ? lastReport + REPORT_SECS : now + REPORT_SECS;
    if (reportDue < next) {
      next = reportDue;
    }

    await this.ctx.storage.setAlarm(Math.max(next, now + 1) * 1000);
  }
}
