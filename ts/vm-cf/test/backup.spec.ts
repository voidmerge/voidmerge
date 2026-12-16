import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import {
  CtxConfig,
  CtxSetup,
  formatObjMeta,
  ObjListResponse,
  type ObjMeta,
} from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCtxDocsCache,
  getCtxConfig,
  getCtxSetup,
  setCtxConfig,
  setCtxSetup,
} from "../src/ctx-store.js";
import { objGet, objPut, type ObjStore } from "../src/obj-store.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "my-ctx";

const store: ObjStore = { db: env.DB_CTX, bucket: env.R2_OBJ };

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

/** Build a context (`c`) object meta path. */
function cMeta(
  appPath: string,
  createdSecs: number,
  byteLength: number,
): ObjMeta {
  return formatObjMeta({
    sysPrefix: "c",
    ctx: CTX,
    appPath,
    createdSecs,
    expiresSecs: 0,
    byteLength,
  });
}

/** Seed a context object with a single byte payload. */
async function putObj(appPath: string, createdSecs: number): Promise<ObjMeta> {
  const meta = cMeta(appPath, createdSecs, 1);
  await objPut(store, meta, new Uint8Array([createdSecs]));
  return meta;
}

/** GET the backup list, decoding the MessagePack response. */
async function list(createdGt = 0, limit = 1000): Promise<ObjMeta[]> {
  const res = await req(
    `/_vm_/obj-backup-list?created-gt=${createdGt}&limit=${limit}`,
    { headers: AUTH },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/msgpack");
  return ObjListResponse.fromMsgpack(new Uint8Array(await res.arrayBuffer()))
    .metaList;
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

beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM obj").run();
  await env.DB_CTX.prepare("DELETE FROM ctx_doc").run();
  // The direct DELETE bypasses the store's write-path invalidation.
  clearCtxDocsCache();
  await clearBucket();
});

describe("/_vm_/obj-backup-list", () => {
  it("requires a sysadmin token", async () => {
    expect((await req("/_vm_/obj-backup-list")).status).toBe(401);
    expect(
      (
        await req("/_vm_/obj-backup-list", {
          headers: { Authorization: "Bearer nope" },
        })
      ).status,
    ).toBe(401);
  });

  it("lists context objects", async () => {
    const meta = await putObj("alice", 1);
    expect(await list()).toEqual([meta]);
  });

  it("synthesizes x/d metas from ctx_doc", async () => {
    const setup = new CtxSetup({ c: CTX, x: ["tok"] });
    const config = new CtxConfig({ c: CTX, l: "code" });
    await setCtxSetup(store, setup);
    await setCtxConfig(store, config);

    const metaList = await list();
    expect(metaList).toHaveLength(2);

    const [setupMeta, configMeta] = metaList;
    expect(setupMeta.startsWith(`x/${CTX}/setup/`)).toBe(true);
    expect(setupMeta.endsWith(`/0/${setup.toMsgpack().length}`)).toBe(true);
    expect(configMeta.startsWith(`d/${CTX}/config/`)).toBe(true);
    expect(configMeta.endsWith(`/0/${config.toMsgpack().length}`)).toBe(true);
  });

  it("lists and streams a spilled ctx_doc payload", async () => {
    const config = new CtxConfig({ c: CTX, l: "x".repeat(2000) });
    const bytes = config.toMsgpack();
    expect(bytes.length).toBeGreaterThan(1024);
    await setCtxConfig(store, config);

    const metaList = await list();
    expect(metaList).toHaveLength(1);
    const meta = metaList[0];
    expect(meta.startsWith(`d/${CTX}/config/`)).toBe(true);
    expect(meta.endsWith(`/0/${bytes.length}`)).toBe(true);

    const res = await req(
      `/_vm_/obj-backup-get?meta=${encodeURIComponent(meta)}`,
      {
        headers: AUTH,
      },
    );
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("excludes the s/ sysadmin tokens", async () => {
    await objPut(
      store,
      formatObjMeta({
        sysPrefix: "s",
        ctx: "s",
        appPath: "setup",
        createdSecs: 1,
        expiresSecs: 0,
        byteLength: 1,
      }),
      new Uint8Array([1]),
    );
    expect(await list()).toEqual([]);
  });

  it("pages across obj and ctx_doc via created-gt", async () => {
    await putObj("a", 1);
    await putObj("b", 2);
    await putObj("c", 3);
    await setCtxSetup(store, new CtxSetup({ c: CTX }));

    const seen: ObjMeta[] = [];
    let createdGt = 0;
    for (let i = 0; i < 10; i++) {
      const page = await list(createdGt, 2);
      if (page.length === 0) {
        break;
      }
      for (const meta of page) {
        const created = Number(meta.split("/")[3]);
        if (created > createdGt) {
          createdGt = created;
        }
        seen.push(meta);
      }
    }

    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
  });
});

describe("/_vm_/obj-backup-get", () => {
  it("requires a sysadmin token", async () => {
    const res = await req("/_vm_/obj-backup-get?meta=c%2Fx%2Fy%2F1%2F0%2F1");
    expect(res.status).toBe(401);
  });

  it("returns raw data and the X-VM-Meta header", async () => {
    const meta = await putObj("alice", 1);
    const res = await req(
      `/_vm_/obj-backup-get?meta=${encodeURIComponent(meta)}`,
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(
      "application/octet-stream",
    );
    expect(res.headers.get("x-vm-meta")).toBe(meta);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      new Uint8Array([1]),
    );
  });

  it("reads x/ documents from ctx_doc", async () => {
    const setup = new CtxSetup({ c: CTX, x: ["tok"] });
    await setCtxSetup(store, setup);

    const [meta] = await list();
    const res = await req(
      `/_vm_/obj-backup-get?meta=${encodeURIComponent(meta)}`,
      { headers: AUTH },
    );
    expect(res.status).toBe(200);
    expect(
      CtxSetup.fromMsgpack(new Uint8Array(await res.arrayBuffer())),
    ).toEqual(setup);
  });

  it("rejects the s/ sys-prefix", async () => {
    const res = await req(
      `/_vm_/obj-backup-get?meta=${encodeURIComponent("s/s/setup/1/0/1")}`,
      { headers: AUTH },
    );
    expect(res.status).toBe(404);
  });
});

describe("/_vm_/obj-backup-put", () => {
  it("requires a sysadmin token", async () => {
    const res = await req("/_vm_/obj-backup-put?meta=c%2Fx%2Fy%2F1%2F0%2F1", {
      method: "PUT",
      body: new Uint8Array([1]),
    });
    expect(res.status).toBe(401);
  });

  it("restores a context object with its created stamp", async () => {
    const meta = cMeta("alice", 42, 1);
    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent(meta)}`,
      { method: "PUT", headers: AUTH, body: new Uint8Array([9]) },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(meta);

    const got = await objGet(store, meta);
    expect(got.meta).toBe(meta);
    expect(got.data).toEqual(new Uint8Array([9]));
  });

  it("routes x/ restores into ctx_doc", async () => {
    const setup = new CtxSetup({ c: "other", x: ["tok"] });
    const data = setup.toMsgpack();
    const meta = formatObjMeta({
      sysPrefix: "x",
      ctx: "other",
      appPath: "setup",
      createdSecs: 123,
      expiresSecs: 0,
      byteLength: data.length,
    });

    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent(meta)}`,
      { method: "PUT", headers: AUTH, body: data },
    );
    expect(res.status).toBe(200);

    expect(await getCtxSetup(store, "other")).toEqual(setup);
  });

  it("routes d/ restores into ctx_doc", async () => {
    const config = new CtxConfig({ c: "other", l: "code" });
    const data = config.toMsgpack();
    const meta = formatObjMeta({
      sysPrefix: "d",
      ctx: "other",
      appPath: "config",
      createdSecs: 456,
      expiresSecs: 0,
      byteLength: data.length,
    });

    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent(meta)}`,
      { method: "PUT", headers: AUTH, body: data },
    );
    expect(res.status).toBe(200);

    expect(await getCtxConfig(store, "other")).toEqual(config);
  });

  it("rejects the s/ sys-prefix", async () => {
    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent("s/s/setup/1/0/1")}`,
      { method: "PUT", headers: AUTH, body: new Uint8Array([1]) },
    );
    expect(res.status).toBe(400);
  });

  it("rejects an x/ meta that is not the setup singleton", async () => {
    const data = new CtxSetup({ c: "other" }).toMsgpack();
    const meta = formatObjMeta({
      sysPrefix: "x",
      ctx: "other",
      appPath: "other",
      createdSecs: 1,
      expiresSecs: 0,
      byteLength: data.length,
    });
    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent(meta)}`,
      { method: "PUT", headers: AUTH, body: data },
    );
    expect(res.status).toBe(400);
  });

  it("keeps a newer incumbent ctx_doc on an older restore", async () => {
    const newer = new CtxSetup({ c: "other", x: ["new"] });
    await setCtxSetup(store, newer);

    const older = new CtxSetup({ c: "other", x: ["old"] });
    const data = older.toMsgpack();
    const meta = formatObjMeta({
      sysPrefix: "x",
      ctx: "other",
      appPath: "setup",
      createdSecs: 1,
      expiresSecs: 0,
      byteLength: data.length,
    });

    const res = await req(
      `/_vm_/obj-backup-put?meta=${encodeURIComponent(meta)}`,
      { method: "PUT", headers: AUTH, body: data },
    );
    expect(res.status).toBe(200);

    expect(await getCtxSetup(store, "other")).toEqual(newer);
  });
});
