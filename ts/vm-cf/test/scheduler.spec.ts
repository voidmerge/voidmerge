import { env } from "cloudflare:workers";
import {
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import { SCHEDULER_NAME } from "../src/scheduler.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "sched-ctx";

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
  await clearBucket();

  // Scheduler Durable Object storage is shared across tests in this file; reset
  // it so each test starts from a clean scheduler state.
  await runInDurableObject(
    env.CRON.getByName(SCHEDULER_NAME),
    async (_instance, doState) => {
      await doState.storage.deleteAll();
    },
  );
});

describe("scheduler", () => {
  it("marks a context dirty and arms an alarm on invalidate", async () => {
    await setupCtx(CTX, CODE);

    const state = await runInDurableObject(
      env.CRON.getByName(SCHEDULER_NAME),
      async (_instance, doState) => {
        return {
          dirty: await doState.storage.get<boolean>("dirty:" + CTX),
          alarm: await doState.storage.getAlarm(),
        };
      },
    );

    expect(state.dirty).toBe(true);
    expect(state.alarm).not.toBeNull();
  });

  it("resolves codeConfig, then runs cron once it is due", async () => {
    await setupCtx(CTX, CODE);
    const stub = env.CRON.getByName(SCHEDULER_NAME);

    // First tick resolves the interval (60s) and stamps last-run at 1000.
    const afterResolve = await runInDurableObject(
      stub,
      async (instance, doState) => {
        await instance.tick(1000);
        return {
          iv: await doState.storage.get<number>("iv:" + CTX),
          last: await doState.storage.get<number>("last:" + CTX),
        };
      },
    );
    expect(afterResolve.iv).toBe(60);
    expect(afterResolve.last).toBe(1000);

    // Not yet due: no cron object written.
    expect(await countObjects(CTX)).toBe(0);

    // A later tick is due and should run cron.
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(2000);
    });

    expect(await countObjects(CTX)).toBe(1);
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
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(10_000);
    });

    expect(await countObjects(CTX)).toBe(0);
    expect(await env.R2_OBJ.get("obj/stale")).toBeNull();
  });
});

describe("meters", () => {
  /**
   * A far-future timestamp (seconds). Tests pass fake `now` values to
   * `tick`; using one far in the future keeps the alarm it arms in the future
   * (a past alarm fires immediately and re-runs the tick with the real clock).
   */
  const T0 = 5_000_000_000;

  /** Read an accumulated meter value from scheduler storage. */
  async function meterValue(meter: string): Promise<number | undefined> {
    return await runInDurableObject(
      env.CRON.getByName(SCHEDULER_NAME),
      (_instance, doState) =>
        doState.storage.get<number>(`meter:${CTX}:${meter}`),
    );
  }

  it("accumulates recorded meters in storage", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    await runInDurableObject(stub, async (instance) => {
      await instance.recordMeter(CTX, "egress_byte", 10);
      await instance.recordMeter(CTX, "egress_byte", 5);
    });

    expect(await meterValue("egress_byte")).toBe(15);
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
    // First tick only records the sample time; the second integrates 1 minute.
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T0);
    });
    await runInDurableObject(stub, async (instance) => {
      await instance.tick(T0 + 60);
    });

    // 100 bytes * 1 minute.
    expect(await meterValue("obj_store_byte_min")).toBe(100);
  });

  it("takes and clears the snapshot on the report cadence", async () => {
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    await runInDurableObject(stub, async (instance) => {
      await instance.recordMeter(CTX, "egress_byte", 42);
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
      await instance.recordMeter(CTX, "egress_byte", 7);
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
