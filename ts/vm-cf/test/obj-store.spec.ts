import { env } from "cloudflare:workers";
import {
  formatObjMeta,
  parseObjMeta,
  type ObjMeta,
} from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_INLINE_BYTES,
  objGet,
  objKey,
  objList,
  objMeter,
  objPrune,
  objPut,
  objRm,
  type ObjStore,
} from "../src/obj-store.js";

const CTX = "AAAA";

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

// Storage is shared across the tests in this file, so start each test from a
// clean slate (the migrated schema persists).
beforeEach(async () => {
  await env.DB_CTX.prepare("DELETE FROM obj").run();
  await clearBucket();
});

/** Build a context (`c`) object meta path. */
function meta(
  appPath: string,
  createdSecs: number,
  expiresSecs = 0,
  byteLength = 0,
): ObjMeta {
  return formatObjMeta({
    sysPrefix: "c",
    ctx: CTX,
    appPath,
    createdSecs,
    expiresSecs,
    byteLength,
  });
}

function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

const empty = new Uint8Array(0);

/**
 * A payload larger than `MAX_INLINE_BYTES` (so it takes the R2 path), with
 * distinct byte values so a mismatched read is visible.
 */
function big(n = 2000): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = i % 256;
  }
  return out;
}

/** Read the index row for a meta's identity. */
async function rowFor(m: ObjMeta): Promise<{
  meta: string;
  r2_key: string | null;
  small_blob: Uint8Array | null;
} | null> {
  const { sysPrefix, ctx, appPath } = parseObjMeta(m);
  const row = await env.DB_CTX.prepare(
    "SELECT meta, r2_key, small_blob FROM obj WHERE sys_prefix = ? AND ctx = ? AND app_path = ?",
  )
    .bind(sysPrefix, ctx, appPath)
    .first<{
      meta: string;
      r2_key: string | null;
      small_blob: ArrayBuffer | null;
    }>();
  if (row === null) {
    return null;
  }
  return {
    meta: row.meta,
    r2_key: row.r2_key,
    small_blob: row.small_blob === null ? null : new Uint8Array(row.small_blob),
  };
}

/** Insert an index row directly (to seed pre-existing/expired state). */
async function seedRow(
  m: ObjMeta,
  r2Key: string | null,
  smallBlob: Uint8Array | null = null,
): Promise<void> {
  const { sysPrefix, ctx, appPath, createdSecs, expiresSecs, byteLength } =
    parseObjMeta(m);
  await env.DB_CTX.prepare(
    `INSERT INTO obj
       (sys_prefix, ctx, app_path, created, expires, byte_length, meta, r2_key, small_blob)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sysPrefix,
      ctx,
      appPath,
      createdSecs,
      expiresSecs,
      byteLength,
      m,
      r2Key,
      smallBlob,
    )
    .run();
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

describe("schema", () => {
  it("has the obj table from the applied migration", async () => {
    const row = await env.DB_CTX.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'obj'",
    ).first<{ name: string }>();
    expect(row?.name).toBe("obj");
  });

  it("has the obj.small_blob column from the applied migration", async () => {
    const cols = await env.DB_CTX.prepare("PRAGMA table_info(obj)").all<{
      name: string;
    }>();
    expect(cols.results.map((c) => c.name)).toContain("small_blob");
  });
});

describe("objPut / objGet", () => {
  it("round-trips data and stores the meta verbatim", async () => {
    const data = bytes("hello");
    const m = meta("bob", 1, 0, data.length);

    await objPut(store, m, data);

    const got = await objGet(store, m);
    expect(got.meta).toBe(m);
    expect(got.data).toEqual(data);
  });

  it("throws not-found for an unknown path", async () => {
    await expect(objGet(store, meta("nope", 1))).rejects.toThrow(
      /Could not locate/,
    );
  });

  it("returns the stored meta even when queried with a different created value", async () => {
    const data = bytes("hello");
    const stored = meta("bob", 100, 0, data.length);
    await objPut(store, stored, data);

    const got = await objGet(store, meta("bob", 0));
    expect(got.meta).toBe(stored);
  });

  it("drops an already-expired incoming meta", async () => {
    const data = bytes("expired");
    await objPut(store, meta("bob", 1, 1, data.length), data);

    expect(await rowFor(meta("bob", 1))).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });

  it("throws when byte_length does not match the payload", async () => {
    const data = bytes("hello");
    await expect(
      objPut(store, meta("bob", 1, 0, data.length + 1), data),
    ).rejects.toThrow(/byte_length/);
  });

  it("stores an empty payload without a blob or r2 key", async () => {
    const m = meta("empty", 1, 0, 0);
    await objPut(store, m, empty);

    const row = await rowFor(m);
    expect(row).not.toBeNull();
    expect(row!.r2_key).toBeNull();
    expect(row!.small_blob).toBeNull();
    expect(await r2Keys()).toEqual([]);

    const got = await objGet(store, m);
    expect(got.meta).toBe(m);
    expect(got.data).toEqual(empty);
  });

  it("stores a payload at the inline limit in D1, not R2", async () => {
    const data = big(MAX_INLINE_BYTES);
    const m = meta("small", 1, 0, data.length);
    await objPut(store, m, data);

    const row = await rowFor(m);
    expect(row!.r2_key).toBeNull();
    expect(row!.small_blob).toEqual(data);
    expect(await r2Keys()).toEqual([]);

    const got = await objGet(store, m);
    expect(got.meta).toBe(m);
    expect(got.data).toEqual(data);
  });

  it("stores a payload one byte over the inline limit in R2", async () => {
    const data = big(MAX_INLINE_BYTES + 1);
    const m = meta("large", 1, 0, data.length);
    await objPut(store, m, data);

    const row = await rowFor(m);
    expect(row!.small_blob).toBeNull();
    expect(row!.r2_key).toBe(await objKey(m, data));
    expect(await r2Keys()).toEqual([row!.r2_key!]);

    const got = await objGet(store, m);
    expect(got.meta).toBe(m);
    expect(got.data).toEqual(data);
  });

  it("rejects an empty app path", async () => {
    await expect(objPut(store, meta("", 1), empty)).rejects.toThrow(/appPath/);
  });
});

describe("objList", () => {
  it("orders by created seconds ascending and filters by prefix", async () => {
    await objPut(store, meta("a", 10), empty);
    await objPut(store, meta("b", 20), empty);
    await objPut(store, meta("z", 5), empty);

    const list = await objList(
      store,
      { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
      -Number.MAX_VALUE,
      1000,
    );
    expect(list).toEqual([meta("z", 5), meta("a", 10), meta("b", 20)]);
  });

  it("excludes items outside the prefix", async () => {
    await objPut(store, meta("a", 10), empty);
    const other = formatObjMeta({
      sysPrefix: "c",
      ctx: "BBBB",
      appPath: "a",
      createdSecs: 10,
      expiresSecs: 0,
      byteLength: 1,
    });
    await objPut(store, other, bytes("a"));

    const list = await objList(
      store,
      { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
      -Number.MAX_VALUE,
      1000,
    );
    expect(list).toEqual([meta("a", 10)]);
  });

  it("filters with a strict created_gt", async () => {
    await objPut(store, meta("a", 10), empty);
    await objPut(store, meta("b", 20), empty);

    expect(
      await objList(
        store,
        { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
        10,
        1000,
      ),
    ).toEqual([meta("b", 20)]);
  });

  it("returns every item sharing the limit-boundary created time", async () => {
    await objPut(store, meta("a", 5), empty);
    await objPut(store, meta("b", 5), empty);
    await objPut(store, meta("c", 5), empty);
    await objPut(store, meta("d", 10), empty);

    const list = await objList(
      store,
      { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
      -Number.MAX_VALUE,
      2,
    );
    expect(list.slice().sort()).toEqual(
      [meta("a", 5), meta("b", 5), meta("c", 5)].sort(),
    );
    expect(list).toHaveLength(3);
  });

  it("returns nothing for a non-positive limit", async () => {
    await objPut(store, meta("a", 10), empty);
    expect(
      await objList(
        store,
        { sysPrefix: "c", ctx: CTX, appPathPrefix: "" },
        -Number.MAX_VALUE,
        0,
      ),
    ).toEqual([]);
  });

  it("filters by app_path prefix using the primary key", async () => {
    await objPut(store, meta("bob", 10), empty);
    await objPut(store, meta("banana", 11), empty);
    await objPut(store, meta("carol", 12), empty);

    const list = await objList(
      store,
      { sysPrefix: "c", ctx: CTX, appPathPrefix: "b" },
      -Number.MAX_VALUE,
      1000,
    );
    expect(list).toEqual([meta("bob", 10), meta("banana", 11)]);
  });

  it("does not scan the obj table for a per-ctx list", async () => {
    const plan = await env.DB_CTX.prepare(
      `EXPLAIN QUERY PLAN
       SELECT created FROM obj
       WHERE created > ? AND sys_prefix = ? AND ctx = ?
         AND app_path >= ? AND app_path < ?
       ORDER BY created ASC LIMIT 1 OFFSET ?`,
    )
      .bind(-Number.MAX_VALUE, "c", CTX, "", "\uffff", 0)
      .all<{ detail: string }>();

    const details = plan.results.map((r) => r.detail).join("\n");
    // A full table scan shows as `SCAN obj`; an indexed lookup is `SEARCH obj
    // USING ...`. The per-ctx list must take the latter.
    expect(details).toMatch(/SEARCH obj USING/);
    expect(details).not.toMatch(/SCAN obj/);
  });
});

describe("objPut replacement rules", () => {
  it("a newer created replaces the incumbent and deletes its blob", async () => {
    const oldData = big(2000);
    const newData = big(3000);
    const oldMeta = meta("bob", 10, 0, oldData.length);
    const newMeta = meta("bob", 20, 0, newData.length);

    await objPut(store, oldMeta, oldData);
    const oldRow = await rowFor(oldMeta);
    expect(oldRow).not.toBeNull();

    await objPut(store, newMeta, newData);

    const row = await rowFor(newMeta);
    expect(row?.meta).toBe(newMeta);
    expect(row?.r2_key).toBe(await objKey(newMeta, newData));
    expect(await env.R2_OBJ.get(oldRow!.r2_key!)).toBeNull();
  });

  it("an older created loses and its blob is deleted", async () => {
    const newData = big(2000);
    const oldData = big(3000);
    const newMeta = meta("bob", 20, 0, newData.length);
    const oldMeta = meta("bob", 10, 0, oldData.length);

    await objPut(store, newMeta, newData);
    await objPut(store, oldMeta, oldData);

    const row = await rowFor(newMeta);
    expect(row?.meta).toBe(newMeta);
    expect(row?.r2_key).toBe(await objKey(newMeta, newData));
    expect(await r2Keys()).toEqual([row!.r2_key!]);
  });

  it("an equal created keeps the incumbent", async () => {
    const firstData = big(2000);
    const secondData = big(3000);
    const firstMeta = meta("bob", 10, 0, firstData.length);
    const secondMeta = meta("bob", 10, 0, secondData.length);

    await objPut(store, firstMeta, firstData);
    await objPut(store, secondMeta, secondData);

    const row = await rowFor(firstMeta);
    expect(row?.meta).toBe(firstMeta);
    expect(row?.r2_key).toBe(await objKey(firstMeta, firstData));
    expect(await r2Keys()).toEqual([row!.r2_key!]);
  });

  it("replaces an expired incumbent even with an older created", async () => {
    const staleMeta = meta("bob", 30, 1);
    await seedRow(staleMeta, "obj/stale");

    const data = big(2000);
    const freshMeta = meta("bob", 10, 0, data.length);
    await objPut(store, freshMeta, data);

    const row = await rowFor(freshMeta);
    expect(row?.meta).toBe(freshMeta);
    expect(row?.r2_key).toBe(await objKey(freshMeta, data));
  });

  it("handles transitions between empty and non-empty payloads", async () => {
    const emptyMeta = meta("bob", 10, 0, 0);
    await objPut(store, emptyMeta, empty);
    const emptyRow = await rowFor(emptyMeta);
    expect(emptyRow!.r2_key).toBeNull();
    expect(emptyRow!.small_blob).toBeNull();
    expect(await r2Keys()).toEqual([]);

    const data = big(2000);
    const realMeta = meta("bob", 20, 0, data.length);
    await objPut(store, realMeta, data);
    const realRow = await rowFor(realMeta);
    expect(realRow!.r2_key).toBe(await objKey(realMeta, data));
    expect(await r2Keys()).toEqual([realRow!.r2_key!]);

    const backMeta = meta("bob", 30, 0, 0);
    await objPut(store, backMeta, empty);
    expect((await rowFor(backMeta))!.r2_key).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });

  it("transitions between inline and R2 storage cleanly", async () => {
    const small = big(MAX_INLINE_BYTES);
    const smallMeta = meta("bob", 10, 0, small.length);
    await objPut(store, smallMeta, small);
    expect((await rowFor(smallMeta))!.small_blob).toEqual(small);
    expect(await r2Keys()).toEqual([]);

    // inline -> R2: the R2 blob appears, the inline blob is cleared.
    const large = big(3000);
    const largeMeta = meta("bob", 20, 0, large.length);
    await objPut(store, largeMeta, large);
    const largeRow = await rowFor(largeMeta);
    expect(largeRow!.small_blob).toBeNull();
    expect(largeRow!.r2_key).toBe(await objKey(largeMeta, large));
    expect(await r2Keys()).toEqual([largeRow!.r2_key!]);

    // R2 -> inline: the R2 blob is removed, the inline blob is set.
    const small2 = big(MAX_INLINE_BYTES - 1);
    const small2Meta = meta("bob", 30, 0, small2.length);
    await objPut(store, small2Meta, small2);
    const small2Row = await rowFor(small2Meta);
    expect(small2Row!.r2_key).toBeNull();
    expect(small2Row!.small_blob).toEqual(small2);
    expect(await r2Keys()).toEqual([]);

    const got = await objGet(store, small2Meta);
    expect(got.meta).toBe(small2Meta);
    expect(got.data).toEqual(small2);
  });
});

describe("objRm", () => {
  it("removes the row and its blob, and is idempotent", async () => {
    const data = bytes("bye");
    const m = meta("bob", 10, 0, data.length);
    await objPut(store, m, data);

    await objRm(store, m);
    expect(await rowFor(m)).toBeNull();
    expect(await r2Keys()).toEqual([]);

    await objRm(store, m); // missing is not an error
  });

  it("removes a large object's R2 blob", async () => {
    const data = big(2000);
    const m = meta("bob", 10, 0, data.length);
    await objPut(store, m, data);
    expect(await r2Keys()).toHaveLength(1);

    await objRm(store, m);
    expect(await rowFor(m)).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });
});

describe("objPrune", () => {
  it("removes expired rows and keeps live ones", async () => {
    const liveData = big(2000);
    const liveMeta = meta("live", 10, 0, liveData.length);
    await objPut(store, liveMeta, liveData);

    const expiredMeta = meta("dead", 5, 1);
    await seedRow(expiredMeta, "obj/stale");

    await objPrune(store);

    expect(await rowFor(liveMeta)).not.toBeNull();
    expect(await rowFor(expiredMeta)).toBeNull();
    expect(await r2Keys()).toEqual([(await rowFor(liveMeta))!.r2_key!]);
  });

  it("prunes an expired inline object", async () => {
    const deadMeta = meta("dead", 5, 1, MAX_INLINE_BYTES);
    await seedRow(deadMeta, null, big(MAX_INLINE_BYTES));

    await objPrune(store);

    expect(await rowFor(deadMeta)).toBeNull();
    expect(await r2Keys()).toEqual([]);
  });
});

describe("objMeter", () => {
  it("sums byte_length per ctx for sys_prefix 'c' only", async () => {
    await objPut(store, meta("a", 10, 0, 3), bytes("abc"));
    await objPut(store, meta("b", 10, 0, 5), bytes("abcde"));

    const otherCtx = formatObjMeta({
      sysPrefix: "c",
      ctx: "BBBB",
      appPath: "a",
      createdSecs: 10,
      expiresSecs: 0,
      byteLength: 7,
    });
    await objPut(store, otherCtx, bytes("abcdefg"));

    const sys = formatObjMeta({
      sysPrefix: "s",
      ctx: "s",
      appPath: "setup",
      createdSecs: 10,
      expiresSecs: 0,
      byteLength: 1,
    });
    await objPut(store, sys, bytes("x"));

    expect(await objMeter(store)).toEqual({ AAAA: 8, BBBB: 7 });
  });
});

describe("objKey", () => {
  it("is deterministic and content-addressed", async () => {
    const m = meta("bob", 10, 0, 5);
    expect(await objKey(m, bytes("hello"))).toBe(
      await objKey(m, bytes("hello")),
    );
    expect(await objKey(m, bytes("hello"))).not.toBe(
      await objKey(m, bytes("other")),
    );
  });

  it("reuses a single blob for an identical repeated put", async () => {
    const data = big(2000);
    const m = meta("bob", 10, 0, data.length);

    await objPut(store, m, data);
    await objPut(store, m, data);

    expect(await r2Keys()).toHaveLength(1);
  });

  it("performs no R2 write for a small inline put", async () => {
    let puts = 0;
    const counting = {
      put: async () => {
        puts++;
        return {};
      },
      delete: async () => {},
    } as unknown as R2Bucket;

    await objPut(
      { db: store.db, bucket: counting },
      meta("bob", 10, 0, 5),
      bytes("hello"),
    );
    expect(puts).toBe(0);
  });

  it("performs no R2 write for an identical repeated put", async () => {
    const data = big(2000);
    const m = meta("bob", 10, 0, data.length);
    await objPut(store, m, data);

    // Wrap the bucket to count writes on the repeat.
    let puts = 0;
    const counting = {
      put: async (...args: unknown[]) => {
        puts++;
        return (store.bucket.put as (...a: unknown[]) => Promise<unknown>)(
          ...args,
        );
      },
      delete: (...args: unknown[]) =>
        (store.bucket.delete as (...a: unknown[]) => Promise<unknown>)(...args),
    } as unknown as R2Bucket;

    await objPut({ db: store.db, bucket: counting }, m, data);
    expect(puts).toBe(0);

    // A genuinely new revision still writes.
    const next = meta("bob", 20, 0, data.length);
    await objPut({ db: store.db, bucket: counting }, next, data);
    expect(puts).toBe(1);
  });
});
