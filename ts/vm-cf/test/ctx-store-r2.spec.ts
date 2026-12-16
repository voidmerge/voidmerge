import { env } from "cloudflare:workers";
import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCtxDocsCache,
  getCtxConfig,
  getCtxDoc,
  getCtxSetup,
  rmCtxDocs,
  setCtxConfig,
  setCtxDoc,
  setCtxSetup,
} from "../src/ctx-store.js";
import { MAX_INLINE_BYTES, type ObjStore } from "../src/obj-store.js";

const CTX = "my-ctx";

const store: ObjStore = { db: env.DB_CTX, bucket: env.R2_OBJ };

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

/** Every key currently in the R2 bucket, sorted. */
async function r2Keys(): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const res = await env.R2_OBJ.list({ cursor, limit: 1000 });
    for (const o of res.objects) {
      out.push(o.key);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return out.sort();
}

/** Read the raw `ctx_doc` row for `(ctx, kind)`, or `null`. */
async function rowFor(
  kind: string,
  ctx = CTX,
): Promise<{
  data: Uint8Array;
  r2_key: string | null;
  byte_length: number;
} | null> {
  const row = await env.DB_CTX.prepare(
    "SELECT data, r2_key, byte_length FROM ctx_doc WHERE ctx = ? AND kind = ?",
  )
    .bind(ctx, kind)
    .first<{
      data: ArrayBuffer | null;
      r2_key: string | null;
      byte_length: number;
    }>();
  if (row === null) {
    return null;
  }
  return {
    data: row.data === null ? new Uint8Array(0) : new Uint8Array(row.data),
    r2_key: row.r2_key,
    byte_length: row.byte_length,
  };
}

/** A config whose MessagePack encoding exceeds `MAX_INLINE_BYTES`. */
function bigConfig(char = "x"): CtxConfig {
  return new CtxConfig({ c: CTX, l: char.repeat(2000) });
}

beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM ctx_doc").run();
  // The direct DELETE bypasses the store's write-path invalidation.
  clearCtxDocsCache();
  await clearBucket();
});

describe("schema", () => {
  it("has the ctx_doc.r2_key and byte_length columns", async () => {
    const cols = await env.DB_CTX.prepare("PRAGMA table_info(ctx_doc)").all<{
      name: string;
    }>();
    const names = cols.results.map((c) => c.name);
    expect(names).toContain("r2_key");
    expect(names).toContain("byte_length");
  });
});

describe("ctx_doc inline/spill placement", () => {
  it("keeps a small document inline in D1", async () => {
    const setup = new CtxSetup({ c: CTX, x: ["tok"] });
    await setCtxSetup(store, setup);

    const row = await rowFor("setup");
    expect(row).not.toBeNull();
    expect(row!.r2_key).toBeNull();
    expect(row!.data.length).toBeGreaterThan(0);
    expect(row!.byte_length).toBe(setup.toMsgpack().length);
    expect(await r2Keys()).toEqual([]);

    expect(await getCtxSetup(store, CTX)).toEqual(setup);
  });

  it("spills a document one byte over the limit to R2", async () => {
    const config = bigConfig();
    const bytes = config.toMsgpack();
    expect(bytes.length).toBeGreaterThan(MAX_INLINE_BYTES);

    await setCtxConfig(store, config);

    const row = await rowFor("config");
    expect(row!.r2_key).not.toBeNull();
    expect(row!.data.length).toBe(0);
    expect(row!.byte_length).toBe(bytes.length);
    expect(await r2Keys()).toEqual([row!.r2_key!]);

    expect(await getCtxConfig(store, CTX)).toEqual(config);
  });

  it("round-trips a spilled raw document via getCtxDoc", async () => {
    const data = new Uint8Array(MAX_INLINE_BYTES + 1).fill(7);
    await setCtxDoc(store, "setup", CTX, 42, data);

    const doc = await getCtxDoc(store, "setup", CTX);
    expect(doc).not.toBeNull();
    expect(doc!.created).toBe(42);
    expect(doc!.data).toEqual(data);
    expect(await r2Keys()).toHaveLength(1);
  });

  it("replaces a large document with a small one without leaking the blob", async () => {
    await setCtxConfig(store, bigConfig());
    const largeKey = (await rowFor("config"))!.r2_key!;
    expect(await r2Keys()).toEqual([largeKey]);

    await setCtxConfig(store, new CtxConfig({ c: CTX, l: "small" }));

    const row = await rowFor("config");
    expect(row!.r2_key).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });

  it("spills a document that grows past the limit", async () => {
    await setCtxConfig(store, new CtxConfig({ c: CTX, l: "small" }));
    expect(await r2Keys()).toEqual([]);

    await setCtxConfig(store, bigConfig());
    expect(await r2Keys()).toHaveLength(1);
  });

  it("uses a distinct key for identical content at a different created stamp", async () => {
    const data = new Uint8Array(MAX_INLINE_BYTES + 1).fill(3);

    await setCtxDoc(store, "config", CTX, 100, data);
    const first = (await rowFor("config"))!.r2_key!;

    await setCtxDoc(store, "config", CTX, 200, data);
    const second = (await rowFor("config"))!.r2_key!;

    // A `created`-less key would reuse `first`, so a later winner could
    // reference a blob a loser had deleted (the delete-on-loss race).
    expect(second).not.toBe(first);
    expect(await r2Keys()).toEqual([second]);

    const doc = await getCtxDoc(store, "config", CTX);
    expect(doc!.created).toBe(200);
    expect(doc!.data).toEqual(data);
  });

  it("deletes spilled blobs when the context is removed", async () => {
    await setCtxConfig(store, bigConfig());
    await setCtxSetup(store, new CtxSetup({ c: CTX, x: ["tok"] }));
    expect(await r2Keys()).toHaveLength(1);

    await rmCtxDocs(store, CTX);

    expect(await rowFor("config")).toBeNull();
    expect(await rowFor("setup")).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });

  it("does not clobber a newer incumbent on a losing restore", async () => {
    const newer = bigConfig("x");
    await setCtxConfig(store, newer);
    const incumbentKey = (await rowFor("config"))!.r2_key!;

    // Distinct large content with an older `created` stamp; the guard rejects it.
    const older = bigConfig("y");
    await setCtxDoc(store, "config", CTX, 1, older.toMsgpack());

    expect(await getCtxConfig(store, CTX)).toEqual(newer);
    expect(await r2Keys()).toEqual([incumbentKey]);
  });
});

describe("setCtxDoc concurrent-identical-content race", () => {
  /**
   * A store that models a losing write racing an identical winner.
   *
   * The out-of-transaction `first()` pre-read returns a stale key, while the
   * single-transaction `batch()` incumbent SELECT observes the key a concurrent
   * winner of the same content committed. `deleted` records every blob removal,
   * so the test can assert the loser does not delete the shared key.
   */
  function racingStore(): { store: ObjStore; deleted: string[] } {
    const deleted: string[] = [];
    let writtenKey: string | null = null;

    const db = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                // Stale pre-read: the key from before the concurrent winner.
                return { r2_key: "stale-key" };
              },
              async all() {
                return { results: [] };
              },
            };
          },
        };
      },
      async batch() {
        return [
          { results: [{ r2_key: writtenKey }] },
          { results: [] }, // the conditional upsert lost
        ];
      },
    } as unknown as D1Database;

    const bucket = {
      async put(key: string) {
        writtenKey = key;
      },
      async delete(key: string | string[]) {
        for (const k of Array.isArray(key) ? key : [key]) {
          deleted.push(k);
        }
      },
      async get() {
        return null;
      },
    } as unknown as R2Bucket;

    return { store: { db, bucket }, deleted };
  }

  it("keeps the shared blob when the losing write's key matches the winner's", async () => {
    const { store: racing, deleted } = racingStore();

    await setCtxDoc(
      racing,
      "config",
      CTX,
      5,
      new Uint8Array(MAX_INLINE_BYTES + 1).fill(1),
    );

    expect(deleted).toEqual([]);
  });
});
