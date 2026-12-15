import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import {
  CtxConfig,
  CtxSetup,
  ObjGetResponse,
  ObjListResponse,
  parseObjMeta,
} from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCtxDocsCache,
  setCtxConfig,
  setCtxSetup,
} from "../src/ctx-store.js";
import type { ObjStore } from "../src/obj-store.js";

const AUTH = { Authorization: "Bearer stub-token" };
const CTX = "my-ctx";

/**
 * Context code that implements the object check (accepting all data except the
 * literal sentinel `deny`), so admin obj-puts exercise the same check path as
 * the guest capability.
 */
const CODE = `
globalThis.vm = async (req) => {
  if (req.type === 'objCheckReq') {
    if (new TextDecoder().decode(req.data) === 'deny') {
      throw new Error('denied by obj check');
    }
    return { type: 'objCheckResOk' };
  }
  throw new Error('unexpected request: ' + req.type);
};
`;

/** The object store backing the test bindings. */
const store: ObjStore = { db: env.DB_CTX, bucket: env.R2_OBJ };

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

/** PUT raw bytes to the object store. */
function put(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = AUTH,
): Promise<Response> {
  return req(path, { method: "PUT", body, headers });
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

  // Every ctxadmin route requires the target context to exist, so seed CTX
  // with a ctx-admin token matching `AUTH`. The config carries object-check
  // code, since the admin obj-put route now runs the context's check.
  await setCtxSetup(store, new CtxSetup({ c: CTX, x: ["stub-token"] }));
  await setCtxConfig(
    store,
    new CtxConfig({ c: CTX, x: ["stub-token"], l: CODE }),
  );
});

/** GET the list endpoint and decode the MessagePack response. */
async function list(
  pathSuffix: string,
  query = "",
): Promise<{ status: number; body?: ObjListResponse }> {
  const res = await req(`/${CTX}/_vm_/obj-list${pathSuffix}${query}`, {
    headers: AUTH,
  });
  if (res.status !== 200) {
    return { status: res.status };
  }
  const body = ObjListResponse.fromMsgpack(
    new Uint8Array(await res.arrayBuffer()),
  );
  return { status: res.status, body };
}

/** GET an object and decode the MessagePack response. */
async function get(
  appPath: string,
): Promise<{ status: number; body?: ObjGetResponse }> {
  const res = await req(`/${CTX}/_vm_/obj-get/${appPath}`, { headers: AUTH });
  if (res.status !== 200) {
    return { status: res.status };
  }
  const body = ObjGetResponse.fromMsgpack(
    new Uint8Array(await res.arrayBuffer()),
  );
  return { status: res.status, body };
}

function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe("auth", () => {
  const routes: [string, RequestInit][] = [
    [`/${CTX}/_vm_/obj-list`, {}],
    [`/${CTX}/_vm_/obj-list/`, {}],
    [`/${CTX}/_vm_/obj-list/hello`, {}],
    [`/${CTX}/_vm_/obj-get/hello`, {}],
    [`/${CTX}/_vm_/obj-put/hello/0/0`, { method: "PUT", body: "hi" }],
  ];

  for (const [path, init] of routes) {
    it(`${init.method ?? "GET"} ${path} requires a bearer token`, async () => {
      const res = await req(path, init);
      expect(res.status).toBe(401);
    });
  }

  it("rejects an invalid ctxadmin token", async () => {
    const res = await req(`/${CTX}/_vm_/obj-list`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(res.status).toBe(401);
  });

  it("accepts a sysadmin token for any context", async () => {
    // `test` is a VM_SYS_ADMIN_TOKENS entry (see vitest.config.mts).
    const res = await req(`/${CTX}/_vm_/obj-list`, {
      headers: { Authorization: "Bearer test" },
    });
    expect(res.status).toBe(200);
  });

  it("accepts a token stored in the context config", async () => {
    await setCtxConfig(store, new CtxConfig({ c: CTX, x: ["config-token"] }));
    const res = await req(`/${CTX}/_vm_/obj-list`, {
      headers: { Authorization: "Bearer config-token" },
    });
    expect(res.status).toBe(200);
  });

  it("returns 404 for an unknown context", async () => {
    const res = await req(`/ghost/_vm_/obj-list`, { headers: AUTH });
    expect(res.status).toBe(404);
  });
});

describe("obj-put / obj-get", () => {
  it("round-trips data and returns the finalized meta as plain text", async () => {
    const before = Date.now() / 1000;
    const putRes = await put(`/${CTX}/_vm_/obj-put/bob/0/0`, bytes("hello"));
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("content-type")).toContain("text/plain");

    const meta = await putRes.text();
    const parts = parseObjMeta(meta);
    expect(parts.sysPrefix).toBe("c");
    expect(parts.ctx).toBe(CTX);
    expect(parts.appPath).toBe("bob");
    expect(parts.expiresSecs).toBe(0);
    expect(parts.byteLength).toBe(5);
    // A zero `created` is stamped with the current time.
    expect(parts.createdSecs).toBeGreaterThanOrEqual(before);
    expect(parts.createdSecs).toBeLessThanOrEqual(Date.now() / 1000);

    const got = await get("bob");
    expect(got.status).toBe(200);
    expect(got.body!.meta).toBe(meta);
    expect(new TextDecoder().decode(got.body!.data)).toBe("hello");
  });

  it("preserves an explicit created timestamp and expiry", async () => {
    const putRes = await put(
      `/${CTX}/_vm_/obj-put/bob/123/9999999999`,
      bytes("hi"),
    );
    expect(putRes.status).toBe(200);
    const meta = await putRes.text();
    const parts = parseObjMeta(meta);
    expect(parts.createdSecs).toBe(123);
    expect(parts.expiresSecs).toBe(9999999999);
    expect(parts.byteLength).toBe(2);
    expect(meta).toBe(`c/${CTX}/bob/123/9999999999/2`);
  });

  it("stores an empty payload", async () => {
    const putRes = await put(`/${CTX}/_vm_/obj-put/empty/0/0`, "");
    expect(putRes.status).toBe(200);
    const meta = await putRes.text();
    expect(parseObjMeta(meta).byteLength).toBe(0);

    const got = await get("empty");
    expect(got.status).toBe(200);
    expect(got.body!.meta).toBe(meta);
    expect(got.body!.data).toEqual(new Uint8Array(0));
  });

  it("returns 404 for an unknown object", async () => {
    const got = await get("nope");
    expect(got.status).toBe(404);
  });

  it("accepts safe app paths and rejects unsafe ones", async () => {
    const ok = await put(`/${CTX}/_vm_/obj-put/a-b_c.d~e/0/0`, bytes("ok"));
    expect(ok.status).toBe(200);
    expect(parseObjMeta(await ok.text()).appPath).toBe("a-b_c.d~e");

    const bad = await put(`/${CTX}/_vm_/obj-put/bad!path/0/0`, bytes("no"));
    expect(bad.status).toBe(400);
  });

  it("runs the context object check and rejects denied data", async () => {
    const res = await put(`/${CTX}/_vm_/obj-put/nope/0/0`, bytes("deny"));
    expect(res.status).toBe(500);

    // Nothing was stored.
    expect((await get("nope")).status).toBe(404);
    const listed = await list("");
    expect(listed.body!.metaList).toEqual([]);
  });

  it("returns 200 with the finalized meta when the object is already expired", async () => {
    // expiresSecs=1 is in the past; the store drops it but the handler still
    // reports the meta path, matching the Rust server.
    const res = await put(`/${CTX}/_vm_/obj-put/dead/1/1`, bytes("x"));
    expect(res.status).toBe(200);
    expect(parseObjMeta(await res.text()).appPath).toBe("dead");

    expect((await get("dead")).status).toBe(404);
  });
});

describe("obj-list", () => {
  it("lists all metadata ordered by created, as msgpack", async () => {
    await put(`/${CTX}/_vm_/obj-put/a/10/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/b/20/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/z/5/0`, bytes(""));

    const res = await list("");
    expect(res.status).toBe(200);
    expect(res.body!.metaList.map((m) => parseObjMeta(m).appPath)).toEqual([
      "z",
      "a",
      "b",
    ]);
  });

  it("accepts a trailing slash", async () => {
    await put(`/${CTX}/_vm_/obj-put/a/10/0`, bytes(""));
    const res = await list("/");
    expect(res.status).toBe(200);
    expect(res.body!.metaList).toHaveLength(1);
  });

  it("sets the msgpack content type", async () => {
    const res = await req(`/${CTX}/_vm_/obj-list`, { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/msgpack");
  });

  it("filters by app-path prefix", async () => {
    await put(`/${CTX}/_vm_/obj-put/bob/10/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/banana/11/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/carol/12/0`, bytes(""));

    const res = await list("/b");
    expect(res.status).toBe(200);
    expect(
      res.body!.metaList.map((m) => parseObjMeta(m).appPath).sort(),
    ).toEqual(["banana", "bob"]);
  });

  it("filters with created-gt and limit", async () => {
    await put(`/${CTX}/_vm_/obj-put/a/10/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/b/20/0`, bytes(""));
    await put(`/${CTX}/_vm_/obj-put/c/30/0`, bytes(""));

    const gt = await list("", "?created-gt=10");
    expect(gt.body!.metaList.map((m) => parseObjMeta(m).appPath)).toEqual([
      "b",
      "c",
    ]);

    const limited = await list("", "?limit=1");
    expect(limited.body!.metaList.map((m) => parseObjMeta(m).appPath)).toEqual([
      "a",
    ]);
  });

  it("clamps limit to 1000", async () => {
    // Seed 1001 rows directly to keep the test fast.
    const stmts = [];
    for (let i = 1; i <= 1001; i++) {
      stmts.push(
        env.DB_CTX.prepare(
          `INSERT INTO obj
             (sys_prefix, ctx, app_path, created, expires, byte_length, meta, r2_key)
           VALUES ('c', ?, ?, ?, 0, 0, ?, NULL)`,
        ).bind(CTX, `p${i}`, i, `c/${CTX}/p${i}/${i}/0/0`),
      );
    }
    await env.DB_CTX.batch(stmts);

    const res = await list("", "?limit=5000");
    expect(res.status).toBe(200);
    expect(res.body!.metaList).toHaveLength(1000);
  });

  it("rejects non-numeric query parameters", async () => {
    expect((await list("", "?created-gt=abc")).status).toBe(400);
    expect((await list("", "?limit=abc")).status).toBe(400);
    expect((await list("", "?created-gt=")).status).toBe(400);
  });
});
