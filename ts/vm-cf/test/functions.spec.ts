import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import { clearCtxDocsCache } from "../src/ctx-store.js";
import { SCHEDULER_NAME } from "../src/scheduler.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "fn-ctx";

/**
 * A raw (`globalThis.VM`) context script. It exercises the object store and the
 * object-check callback without depending on `@voidmerge/voidmerge-code`.
 */
const CODE = `
globalThis.vm = async (req) => {
  if (req.type === 'objCheckReq') {
    const s = new TextDecoder().decode(req.data);
    if (s === 'deny') throw new Error('denied by obj check');
    return { type: 'objCheckResOk' };
  }
  if (req.type !== 'fnReq') throw new Error('unexpected request: ' + req.type);

  const body = new TextDecoder().decode(req.body);

  if (req.path === 'echo') {
    return {
      type: 'fnResOk',
      status: 201,
      body: new TextEncoder().encode('echo:' + body),
      headers: { 'x-echo': 'yes' },
    };
  }

  if (req.path === 'root' || req.path === '') {
    return { type: 'fnResOk' };
  }

  if (req.path === 'put') {
    const input = JSON.parse(body);
    const { meta } = await VM.objPut({
      meta: 'c/' + VM.ctx() + '/' + input.appPath + '/0/0/0',
      data: new TextEncoder().encode(input.value),
    });
    return { type: 'fnResOk', body: new TextEncoder().encode(meta) };
  }

  if (req.path === 'get') {
    const { data } = await VM.objGet({
      meta: 'c/' + VM.ctx() + '/' + body + '/0/0/0',
    });
    return { type: 'fnResOk', body: data };
  }

  if (req.path === 'get-only') {
    // Fetch without echoing: the empty response body records no fn egress, so
    // any egress_byte meter must come from the VM.objGet capability itself.
    await VM.objGet({ meta: 'c/' + VM.ctx() + '/' + body + '/0/0/0' });
    return { type: 'fnResOk' };
  }

  if (req.path === 'list') {
    const { metaList } = await VM.objList({
      appPathPrefix: body,
      createdGt: 0,
      limit: 1000,
    });
    return { type: 'fnResOk', body: new TextEncoder().encode(JSON.stringify(metaList)) };
  }

  throw new Error('unknown path: ' + req.path);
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

/** Set up a context and configure its code. */
async function setupCtx(ctx: string = CTX): Promise<void> {
  const setup = new CtxSetup({ c: ctx, t: 5, h: 1048576 });
  await req("/ctx-setup", {
    method: "PUT",
    headers: AUTH,
    body: setup.toMsgpack(),
  });

  const config = new CtxConfig({ c: ctx, l: CODE });
  await req(`/${ctx}/_vm_/config`, {
    method: "PUT",
    headers: AUTH,
    body: config.toMsgpack(),
  });
}

/** Invoke `path` on the context. */
function fn(
  path: string,
  init: RequestInit = {},
  ctx: string = CTX,
): Promise<Response> {
  return req(`/${ctx}/${path}`, init);
}

beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM obj").run();
  await env.DB_CTX.prepare("DELETE FROM ctx_doc").run();
  // The direct DELETE bypasses the store's write-path invalidation.
  clearCtxDocsCache();
  await clearBucket();
});

describe("context function invocation", () => {
  it("returns 404 for an unknown context", async () => {
    const res = await fn("echo", { method: "PUT", body: "hi" }, "ghost");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("invalid context: ghost");
  });

  it("invokes the context root with an empty path", async () => {
    await setupCtx();
    const res = await req(`/${CTX}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("evaluates user code after globalThis.VM is installed", async () => {
    // Top-level `VM.ctx()` mirrors how `@voidmerge/voidmerge-code` builds an
    // `ObjMeta` at module scope, and must run after the wrapper installs VM.
    const code = `
      const here = globalThis.VM.ctx();
      globalThis.vm = async (req) => {
        if (req.type !== 'fnReq') throw new Error('unexpected: ' + req.type);
        return { type: 'fnResOk', body: new TextEncoder().encode(here) };
      };
    `;
    const ctx = "fn-ctx-toplevel";
    await req("/ctx-setup", {
      method: "PUT",
      headers: AUTH,
      body: new CtxSetup({ c: ctx, t: 5, h: 1048576 }).toMsgpack(),
    });
    await req(`/${ctx}/_vm_/config`, {
      method: "PUT",
      headers: AUTH,
      body: new CtxConfig({ c: ctx, l: code }).toMsgpack(),
    });

    const res = await req(`/${ctx}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ctx);
  });

  it("passes the method, body, and returns status/headers", async () => {
    await setupCtx();
    const res = await fn("echo", { method: "PUT", body: "hi" });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("echo:hi");
    expect(res.headers.get("x-echo")).toBe("yes");
  });

  it("round-trips an object through VM.objPut/objGet", async () => {
    await setupCtx();

    const put = await fn("put", {
      method: "PUT",
      body: JSON.stringify({ appPath: "item", value: "hello" }),
    });
    expect(put.status).toBe(200);
    const meta = await put.text();
    expect(meta.startsWith(`c/${CTX}/item/`)).toBe(true);

    const get = await fn("get", { method: "PUT", body: "item" });
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("hello");
  });

  it("runs the object check and rejects invalid data", async () => {
    await setupCtx();

    const denied = await fn("put", {
      method: "PUT",
      body: JSON.stringify({ appPath: "nope", value: "deny" }),
    });
    expect(denied.status).toBe(500);

    const list = await fn("list", { method: "PUT", body: "" });
    expect(JSON.parse(await list.text())).toEqual([]);
  });

  it("accepts data the object check approves", async () => {
    await setupCtx();
    await fn("put", {
      method: "PUT",
      body: JSON.stringify({ appPath: "ok", value: "fine" }),
    });

    const list = await fn("list", { method: "PUT", body: "" });
    const metaList = JSON.parse(await list.text()) as string[];
    expect(metaList).toHaveLength(1);
    expect(metaList[0].startsWith(`c/${CTX}/ok/`)).toBe(true);
  });

  it("keeps contexts isolated", async () => {
    await setupCtx(CTX);
    await setupCtx("other-ctx");

    await fn(
      "put",
      {
        method: "PUT",
        body: JSON.stringify({ appPath: "secret", value: "s" }),
      },
      "other-ctx",
    );

    const list = await fn("list", { method: "PUT", body: "" }, CTX);
    expect(JSON.parse(await list.text())).toEqual([]);
  });

  it("reuses the cached worker's VmOps stub across requests", async () => {
    const ctx = "reuse-ctx";
    await setupCtx(ctx);

    // Request 1 loads the cached worker, minting the `env.VM_OPS` stub.
    const put = await fn(
      "put",
      {
        method: "PUT",
        body: JSON.stringify({ appPath: "shared", value: "payload" }),
      },
      ctx,
    );
    expect(put.status).toBe(200);

    // Request 2 is a cache hit, so the isolate still holds request 1's stub.
    // `get-only` returns an empty body, so it records no fn egress; the only
    // `egress_byte` can come from the reused stub's `VM.objGet`, which records
    // via `this.ctx.waitUntil`. A recorded meter therefore proves the reused
    // stub is live, not just that the call did not throw.
    const get = await fn("get-only", { method: "PUT", body: "shared" }, ctx);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("");

    const egress = await pollMeter(ctx, "egress_byte");
    // The objGet charge is at least the payload length (meta path + data).
    expect(egress).toBeGreaterThanOrEqual("payload".length);
  });

  it("records a meter for an invocation", async () => {
    const ctx = "meter-ctx";
    await setupCtx(ctx);

    await fn("echo", { method: "PUT", body: "hi" }, ctx);

    // The meter update is fire-and-forget via `waitUntil`, so poll briefly.
    const egress = await pollMeter(ctx, "egress_byte");
    // body "echo:hi" (7) + header "x-echo: yes" name+value (9).
    expect(egress).toBeGreaterThanOrEqual(16);

    const fnMibMilli = await pollMeter(ctx, "fn_mib_milli");
    // 1 MiB heap * >= 100ms / 1048576.
    expect(fnMibMilli).toBeGreaterThanOrEqual(100);
  });
});

/** Poll the scheduler's in-memory meter buffer for an accumulated value. */
async function pollMeter(
  ctx: string,
  meter: string,
): Promise<number | undefined> {
  const stub = env.CRON.getByName(SCHEDULER_NAME);
  for (let i = 0; i < 50; i++) {
    const value = await runInDurableObject(
      stub,
      (instance) => instance.getMeterSnapshot()[ctx]?.[meter],
    );
    if (typeof value === "number") {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}
