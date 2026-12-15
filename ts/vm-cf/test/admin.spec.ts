import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { CtxConfig, CtxSetup, formatObjMeta } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCtxDocsCache,
  getCtxConfig,
  getCtxSetup,
} from "../src/ctx-store.js";
import type { StripeUsageConfig } from "../src/meter.js";
import { objList, objPut, type ObjStore } from "../src/obj-store.js";
import { SCHEDULER_NAME } from "../src/scheduler.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "my-ctx";

const store: ObjStore = { db: env.DB_CTX, bucket: env.R2_OBJ };

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

/** PUT a CtxSetup document. */
function putSetup(
  setup: CtxSetup,
  headers: Record<string, string> = AUTH,
): Promise<Response> {
  return req("/ctx-setup", {
    method: "PUT",
    body: setup.toMsgpack(),
    headers,
  });
}

/** PUT a CtxConfig document to `pathCtx`'s config route. */
function putConfig(
  pathCtx: string,
  config: CtxConfig,
  headers: Record<string, string> = AUTH,
): Promise<Response> {
  return req(`/${pathCtx}/_vm_/config`, {
    method: "PUT",
    body: config.toMsgpack(),
    headers,
  });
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

// Storage is shared across the tests in this file, so start each test from a
// clean slate (the migrated schema persists).
beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM obj").run();
  await env.DB_CTX.prepare("DELETE FROM ctx_doc").run();
  // The direct DELETE bypasses the store's write-path invalidation.
  clearCtxDocsCache();
  await clearBucket();
});

describe("PUT /ctx-setup", () => {
  it("requires a bearer token", async () => {
    const res = await putSetup(new CtxSetup({ c: CTX }), {});
    expect(res.status).toBe(401);
  });

  it("rejects an invalid sysadmin token", async () => {
    const res = await putSetup(new CtxSetup({ c: CTX }), {
      Authorization: "Bearer wrong-token",
    });
    expect(res.status).toBe(401);
  });

  it("rejects a malformed body", async () => {
    const res = await req("/ctx-setup", {
      method: "PUT",
      headers: AUTH,
      // A bare MessagePack string, not a map.
      body: new Uint8Array([0xa1, 0x63]),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an unsafe context name", async () => {
    const res = await putSetup(new CtxSetup({ c: "bad!ctx" }));
    expect(res.status).toBe(400);
  });

  it("rejects an unsafe admin token", async () => {
    const res = await putSetup(new CtxSetup({ c: CTX, x: ["bad token"] }));
    expect(res.status).toBe(400);
  });

  it("rejects an out-of-range max heap", async () => {
    expect((await putSetup(new CtxSetup({ c: CTX, h: 1000 }))).status).toBe(
      400,
    );
    expect((await putSetup(new CtxSetup({ c: CTX, h: 1e18 }))).status).toBe(
      400,
    );
  });

  it("stores a valid setup and returns Ok", async () => {
    const setup = new CtxSetup({
      c: CTX,
      x: ["token-a", "token-b"],
      t: 12.5,
      h: 1048576,
    });

    const res = await putSetup(setup);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Ok");

    expect(await getCtxSetup(store, CTX)).toEqual(setup);
  });

  it("replaces an existing setup", async () => {
    await putSetup(new CtxSetup({ c: CTX, x: ["old"] }));
    const updated = new CtxSetup({ c: CTX, x: ["new"], t: 30, h: 2097152 });
    expect((await putSetup(updated)).status).toBe(200);

    expect(await getCtxSetup(store, CTX)).toEqual(updated);
  });

  it("deletes the context, its documents, objects, and payloads", async () => {
    await putSetup(new CtxSetup({ c: CTX, x: ["ctx-admin"] }));
    await putConfig(CTX, new CtxConfig({ c: CTX, l: "code" }));

    const meta = formatObjMeta({
      sysPrefix: "c",
      ctx: CTX,
      appPath: "alice",
      createdSecs: 1,
      expiresSecs: 0,
      byteLength: 5,
    });
    await objPut(store, meta, new TextEncoder().encode("hello"));

    const res = await putSetup(new CtxSetup({ c: CTX, d: true }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Ok");

    expect(await getCtxSetup(store, CTX)).toBeNull();
    expect(await getCtxConfig(store, CTX)).toBeNull();
    expect(
      await objList(
        store,
        { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
        0,
        100,
      ),
    ).toEqual([]);

    // The context's payload blob is gone from R2.
    const listed = await env.R2_OBJ.list();
    expect(listed.objects).toHaveLength(0);
  });

  it("deleting an unknown context is idempotent", async () => {
    const first = await putSetup(new CtxSetup({ c: CTX, d: true }));
    expect(first.status).toBe(200);
    const second = await putSetup(new CtxSetup({ c: CTX, d: true }));
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("Ok");
  });

  it("delete requires a sysadmin token", async () => {
    await putSetup(new CtxSetup({ c: CTX }));
    const res = await putSetup(new CtxSetup({ c: CTX, d: true }), {
      Authorization: "Bearer wrong-token",
    });
    expect(res.status).toBe(401);
    // The context is untouched.
    expect(await getCtxSetup(store, CTX)).not.toBeNull();
  });

  it("delete rejects an unsafe context name", async () => {
    const res = await putSetup(new CtxSetup({ c: "bad!ctx", d: true }));
    expect(res.status).toBe(400);
  });

  it("delete forgets the context in the scheduler", async () => {
    await putSetup(new CtxSetup({ c: CTX }));

    // Populate a resolved interval so there is scheduler state to clear.
    const stub = env.CRON.getByName(SCHEDULER_NAME);
    await runInDurableObject(stub, async (_instance, doState) => {
      await doState.storage.put(`iv:${CTX}`, { iv: 60, last: 0 });
      await doState.storage.put(`dirty:${CTX}`, true);
      await doState.storage.put(`resolve-fail:${CTX}`, 1);
    });

    expect((await putSetup(new CtxSetup({ c: CTX, d: true }))).status).toBe(
      200,
    );

    const left = await runInDurableObject(stub, async (_instance, doState) => {
      return {
        iv: await doState.storage.get(`iv:${CTX}`),
        dirty: await doState.storage.get(`dirty:${CTX}`),
        fail: await doState.storage.get(`resolve-fail:${CTX}`),
      };
    });
    expect(left).toEqual({ iv: undefined, dirty: undefined, fail: undefined });
  });
});

describe("PUT /:ctx/_vm_/config", () => {
  it("requires a bearer token", async () => {
    await putSetup(new CtxSetup({ c: CTX }));
    const res = await putConfig(CTX, new CtxConfig({ c: CTX }), {});
    expect(res.status).toBe(401);
  });

  it("rejects a token that is neither sysadmin nor ctxadmin", async () => {
    await putSetup(new CtxSetup({ c: CTX, x: ["ctx-admin-token"] }));
    const res = await putConfig(CTX, new CtxConfig({ c: CTX }), {
      Authorization: "Bearer wrong-token",
    });
    expect(res.status).toBe(401);
  });

  it("accepts a ctxadmin token from the context setup", async () => {
    await putSetup(new CtxSetup({ c: CTX, x: ["ctx-admin-token"] }));
    const res = await putConfig(CTX, new CtxConfig({ c: CTX }), {
      Authorization: "Bearer ctx-admin-token",
    });
    expect(res.status).toBe(200);
  });

  it("rejects a malformed body", async () => {
    const res = await req(`/${CTX}/_vm_/config`, {
      method: "PUT",
      headers: AUTH,
      body: new Uint8Array([0xa1, 0x63]),
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unsafe context name", async () => {
    // Mirrors Rust: the target context is looked up before validation, so an
    // unsafe (and therefore unstored) name is a 404, not a 400.
    const res = await putConfig(CTX, new CtxConfig({ c: "bad!ctx" }));
    expect(res.status).toBe(404);
  });

  it("rejects an unsafe admin token", async () => {
    await putSetup(new CtxSetup({ c: CTX }));
    const res = await putConfig(
      CTX,
      new CtxConfig({ c: CTX, x: ["bad token"] }),
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 when the context is not set up", async () => {
    const res = await putConfig("ghost", new CtxConfig({ c: "ghost" }));
    expect(res.status).toBe(404);
  });

  it("stores a valid config after setup and returns Ok", async () => {
    await putSetup(new CtxSetup({ c: CTX }));

    const config = new CtxConfig({
      c: CTX,
      x: ["admin-token"],
      l: "export default () => 'hi';",
      e: { KEY: "value" },
    });
    const res = await putConfig(CTX, config);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Ok");

    expect(await getCtxConfig(store, CTX)).toEqual(config);
  });

  it("targets the body's c field, not the path segment", async () => {
    await putSetup(new CtxSetup({ c: CTX }));

    const config = new CtxConfig({ c: CTX, l: "code" });
    const res = await putConfig("other-ctx", config);
    expect(res.status).toBe(200);

    expect(await getCtxConfig(store, CTX)).toEqual(config);
    expect(await getCtxConfig(store, "other-ctx")).toBeNull();
  });
});

const STRIPE: StripeUsageConfig = {
  stripeVersion: "2025-11-17.clover",
  urlSession: "https://api.stripe.test/v2/billing/meter_event_session",
  urlEvent: "https://meter-events.stripe.test/v2/billing/meter_event_stream",
  tokens: [
    {
      token: "sk_test_123",
      requireLive: false,
      customers: [{ customer: "cus_1", contexts: [CTX] }],
    },
  ],
};

/** Delete the stored stripe config from the scheduler Durable Object. */
async function clearStripeConfig(): Promise<void> {
  await runInDurableObject(
    env.CRON.getByName(SCHEDULER_NAME),
    async (_instance, doState) => {
      await doState.storage.delete("stripeConfig");
    },
  );
}

describe("/_vm_/stripe-config", () => {
  beforeEach(clearStripeConfig);

  it("requires a bearer token on GET", async () => {
    const res = await req("/_vm_/stripe-config");
    expect(res.status).toBe(401);
  });

  it("rejects an invalid sysadmin token on GET", async () => {
    const res = await req("/_vm_/stripe-config", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
  });

  it("requires a bearer token on PUT", async () => {
    const res = await req("/_vm_/stripe-config", {
      method: "PUT",
      body: JSON.stringify(STRIPE),
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when no config is set", async () => {
    const res = await req("/_vm_/stripe-config", { headers: AUTH });
    expect(res.status).toBe(404);
  });

  it("stores and returns the config verbatim", async () => {
    const put = await req("/_vm_/stripe-config", {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify(STRIPE),
    });
    expect(put.status).toBe(200);
    expect(await put.text()).toBe("Ok");

    const get = await req("/_vm_/stripe-config", { headers: AUTH });
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual(STRIPE);
  });

  it("replaces an existing config", async () => {
    const put = (body: unknown) =>
      req("/_vm_/stripe-config", {
        method: "PUT",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    await put(STRIPE);
    const updated = { ...STRIPE, stripeVersion: "2026-01-01" };
    expect((await put(updated)).status).toBe(200);

    const get = await req("/_vm_/stripe-config", { headers: AUTH });
    expect(await get.json()).toEqual(updated);
  });

  it("rejects a malformed config", async () => {
    const res = await req("/_vm_/stripe-config", {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ stripeVersion: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects invalid JSON", async () => {
    const res = await req("/_vm_/stripe-config", {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  });
});
