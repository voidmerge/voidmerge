import { env } from "cloudflare:workers";
import {
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import { clearCtxDocsCache } from "../src/ctx-store.js";
import { SCHEDULER_NAME } from "../src/scheduler.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "sched-ctx";

/**
 * A far-future alarm time (epoch milliseconds, ~year 2255).
 *
 * Tests drive the scheduler with explicit fake timestamps via `tick`; a real
 * alarm left near the current time would otherwise fire between Durable Object
 * calls and run a tick with the wall clock, perturbing the assertions.
 */
const FAR_FUTURE_MS = 9_000_000_000_000;

/**
 * A far-future base time (epoch seconds, ~year 2128), aligned to the 60s cron
 * granularity so a `tick(base + 60)` lands exactly on the next due boundary.
 *
 * Fake timestamps passed to `tick` must be large enough that the alarm `tick`
 * arms stays in the future; a past alarm fires immediately on the wall clock and
 * re-runs a tick that perturbs the test.
 */
const FAR_SECS = 5_000_000_040;

/**
 * Context code that requests a 60s cron interval and writes an object on each
 * cron run, so the scheduler's behavior is observable through the object store.
 */
const CODE = `
globalThis.vm = async (req) => {
  if (req.type === 'codeConfigReq') {
    return { type: 'codeConfigResOk', cronIntervalSecs: 60 };
  }
  if (req.type === 'objCheckReq') {
    return { type: 'objCheckResOk' };
  }
  if (req.type === 'cronReq') {
    await VM.objPut({
      meta: 'c/' + VM.ctx() + '/tick/' + Date.now() + '/0/0',
      data: new TextEncoder().encode('tick'),
    });
    return { type: 'cronResOk' };
  }
  if (req.type === 'fnReq') {
    return { type: 'fnResOk' };
  }
  throw new Error('unexpected request: ' + req.type);
};
`;

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

/** Delete every key in the R2 bucket. */
async function clearBucket(): Promise<void> {
  let cursor: string | undefined;
  do {
    const res = await env.R2_OBJ.list({ cursor, limit: 1000 });
    const keys = res.objects.map((o) => o.key);
    if (keys.length > 0) {
      await env.R2_OBJ.delete(keys);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
}

/**
 * Park the scheduler's alarm far in the future.
 *
 * The constructor and `invalidate` both arm the alarm ~1s out (prune is
 * considered overdue on a freshly-reset object), which lets the wall clock fire
 * a real tick mid-test. Pushing it out keeps tests deterministic; tests that
 * want the alarm run it explicitly via `runDurableObjectAlarm` or re-arm it by
 * calling `tick` with a fake timestamp.
 */
async function freezeAlarm(): Promise<void> {
  await runInDurableObject(
    env.CRON.getByName(SCHEDULER_NAME),
    (_instance, doState) => doState.storage.setAlarm(FAR_FUTURE_MS),
  );
}

/** Set up a context and configure its code (which pokes the scheduler). */
async function setupCtx(ctx: string, code: string): Promise<void> {
  const setup = new CtxSetup({ c: ctx, t: 5, h: 1048576 });
  await req("/ctx-setup", {
    method: "PUT",
    headers: AUTH,
    body: setup.toMsgpack(),
  });

  const config = new CtxConfig({ c: ctx, l: code });
  await req(`/${ctx}/_vm_/config`, {
    method: "PUT",
    headers: AUTH,
    body: config.toMsgpack(),
  });

  // The config PUT poked `invalidate`, arming the alarm ~1s out; push it back.
  await freezeAlarm();
}

/** Count the context's application (`c`) objects. */
async function countObjects(ctx: string): Promise<number> {
  const row = await env.DB_CTX.prepare(
    "SELECT COUNT(*) AS n FROM obj WHERE sys_prefix = 'c' AND ctx = ?",
  )
    .bind(ctx)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM obj").run();
  await env.DB_CTX.prepare("DELETE FROM ctx_doc").run();
  // The direct DELETE bypasses the store's write-path invalidation.
  clearCtxDocsCache();
  await clearBucket();

  // Scheduler Durable Object storage is shared across tests in this file; reset
  // it so each test starts from a clean scheduler state. The alarm is parked far
  // in the future so the wall clock cannot fire a tick mid-test (see
  // `freezeAlarm`).
  await runInDurableObject(
    env.CRON.getByName(SCHEDULER_NAME),
    async (_instance, doState) => {
      await doState.storage.deleteAll();
      await doState.storage.setAlarm(FAR_FUTURE_MS);
    },
  );
});

describe("scheduler", () => {
  it("marks a context dirty and arms an alarm on invalidate", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    // The reset parked the alarm far out; `invalidate` should re-arm it sooner
    // so the context is resolved promptly.
    const state = await runInDurableObject(stub, async (instance, doState) => {
      await instance.invalidate(CTX);
      return {
        dirty: await doState.storage.get<boolean>("dirty:" + CTX),
        alarm: await doState.storage.getAlarm(),
      };
    });

    expect(state.dirty).toBe(true);
    expect(state.alarm).not.toBeNull();
    expect(state.alarm as number).toBeLessThan(FAR_FUTURE_MS);
  });

  it("resolves codeConfig, then runs cron once it is due", async () => {
    await setupCtx(CTX, CODE);
    const stub = env.CRON.getByName(SCHEDULER_NAME);

    // A far-future base time keeps the alarm `tick` arms in the future, so the
    // wall clock cannot fire a real tick mid-test.
    const B = FAR_SECS;

    // First tick resolves the interval (60s) and stamps last-run at B.
    const afterResolve = await runInDurableObject(
      stub,
      async (instance, doState) => {
        await instance.tick(B);
        return await doState.storage.get<{ iv: number; last: number }>(
          "iv:" + CTX,
        );
      },
    );
    expect(afterResolve?.iv).toBe(60);
    expect(afterResolve?.last).toBe(B);

    // Not yet due: no cron object written.
    expect(await countObjects(CTX)).toBe(0);

    // A later tick is due and should run cron.
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(B + 60);
    });

    expect(await countObjects(CTX)).toBe(1);
  });

  it("backs off a failing codeConfig resolution", async () => {
    const failCtx = "fail-ctx";
    const FAIL_CODE = `
globalThis.vm = async (req) => {
  if (req.type === 'codeConfigReq') {
    throw new Error('boom');
  }
  throw new Error('unexpected request: ' + req.type);
};
`;
    await setupCtx(failCtx, FAIL_CODE);
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    // Far-future timestamps keep the armed alarm in the future so it cannot fire
    // on the real clock and perturb the test.
    const T = FAR_SECS;

    // Two ticks 60s apart: the first resolves (and fails), the second is within
    // the backoff window and must not re-run the guest.
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T);
      await instance.tick(T + 60);
    });

    const failAfterBackoff = await runInDurableObject(
      stub,
      (_instance, doState) =>
        doState.storage.get<number>("resolve-fail:" + failCtx),
    );
    // Stamped at the first failure (T), not overwritten by the skipped tick.
    expect(failAfterBackoff).toBe(T);

    const iv = await runInDurableObject(stub, (_instance, doState) =>
      doState.storage.get<{ iv: number }>("iv:" + failCtx),
    );
    expect(iv?.iv).toBe(0);

    // Past the 300s window the context is retried (and restamped).
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T + 300);
    });
    const failAfterRetry = await runInDurableObject(
      stub,
      (_instance, doState) =>
        doState.storage.get<number>("resolve-fail:" + failCtx),
    );
    expect(failAfterRetry).toBe(T + 300);
  });

  it("runs the alarm when one has been armed", async () => {
    await setupCtx(CTX, CODE);
    // The admin poke armed an alarm; run it once.
    const ran = await runDurableObjectAlarm(env.CRON.getByName(SCHEDULER_NAME));
    expect(ran).toBe(true);
  });

  it("prunes expired objects on its cadence", async () => {
    // Seed an expired application object + payload directly.
    const meta = `c/${CTX}/dead/5/1/1`;
    await env.DB_CTX.prepare(
      `INSERT INTO obj
         (sys_prefix, ctx, app_path, created, expires, byte_length, meta, r2_key)
       VALUES ('c', ?, 'dead', 5, 1, 1, ?, 'obj/stale')`,
    )
      .bind(CTX, meta)
      .run();
    await env.R2_OBJ.put("obj/stale", new Uint8Array([0]));

    const stub = env.CRON.getByName(SCHEDULER_NAME);
    // A far-future time keeps the prune-due alarm from firing on the wall clock.
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(FAR_SECS);
    });

    expect(await countObjects(CTX)).toBe(0);
    expect(await env.R2_OBJ.get("obj/stale")).toBeNull();
  });
});

describe("meters", () => {
  /** Far-future base time; see {@link FAR_SECS}. */
  const T0 = FAR_SECS;

  /** Read an accumulated meter value from the in-memory buffer. */
  async function meterValue(meter: string): Promise<number | undefined> {
    return await runInDurableObject(
      env.CRON.getByName(SCHEDULER_NAME),
      (instance) => instance.getMeterSnapshot()[CTX]?.[meter],
    );
  }

  it("accumulates recorded meters in memory", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    // Record and read in a single callback: the meter buffer is in-memory, so
    // it can be lost to eviction, and a live alarm firing between two DO calls
    // would run `#reportMeters` and clear it. Keeping it one round trip (and so
    // one uninterrupted DO event) makes the assertion deterministic.
    const value = await runInDurableObject(stub, async (instance) => {
      await instance.recordMeters(CTX, [{ meter: "egress_byte", value: 10 }]);
      await instance.recordMeters(CTX, [{ meter: "egress_byte", value: 5 }]);
      return instance.getMeterSnapshot()[CTX]?.egress_byte;
    });

    expect(value).toBe(15);
  });

  it("samples object storage into obj_store_byte_min", async () => {
    await env.DB_CTX.prepare(
      `INSERT INTO obj
         (sys_prefix, ctx, app_path, created, expires, byte_length, meta, r2_key)
       VALUES ('c', ?, 'app', 5, 0, 100, ?, NULL)`,
    )
      .bind(CTX, `c/${CTX}/app/5/0/100`)
      .run();

    const stub = env.CRON.getByName(SCHEDULER_NAME);
    // First tick only records the sample time; the second integrates the
    // elapsed window (300s = 5 minutes at the idle cadence).
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T0);
    });
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T0 + 300);
    });

    // 100 bytes * 5 minutes.
    expect(await meterValue("obj_store_byte_min")).toBe(500);
  });

  it("takes and clears the snapshot on the report cadence", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    await runInDurableObject(stub, async (instance) => {
      await instance.recordMeters(CTX, [{ meter: "egress_byte", value: 42 }]);
      // The first tick reports immediately (no prior report timestamp).
      await instance.tick(T0);
    });

    expect(await meterValue("egress_byte")).toBeUndefined();

    const lastReport = await runInDurableObject(stub, (_instance, doState) =>
      doState.storage.get<number>("lastReport"),
    );
    expect(lastReport).toBe(T0);
  });

  it("does not report again before the cadence elapses", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T0); // first report
      await instance.recordMeters(CTX, [{ meter: "egress_byte", value: 7 }]);
      await instance.tick(T0 + 60); // 60s later: below the 300s cadence
    });

    expect(await meterValue("egress_byte")).toBe(7);
  });

  it("arms the alarm no later than the report cadence", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    const alarm = await runInDurableObject(stub, async (instance, doState) => {
      await instance.tick(T0);
      return doState.storage.getAlarm();
    });

    expect(alarm).not.toBeNull();
    // `getAlarm()` is epoch milliseconds; the delay must not exceed 300s.
    expect((alarm as number) / 1000 - T0).toBeLessThanOrEqual(300);
  });
});
