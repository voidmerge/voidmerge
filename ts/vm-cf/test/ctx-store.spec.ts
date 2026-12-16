import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCtxDocsCache,
  getCtxConfig,
  getCtxDocs,
  getCtxSetup,
  invalidateCtxDocs,
  requestDocsMemo,
} from "../src/ctx-store.js";
import type { ObjStore } from "../src/obj-store.js";

const CTX = "my-ctx";

/**
 * A stub object store whose D1 `prepare` records every statement it is asked to
 * run and returns the given `ctx_doc` rows for any query.
 *
 * Lets the tests assert how many D1 round trips a read costs without a real
 * database.
 */
function stubStore(rows: { kind: string; data: Uint8Array }[]): {
  store: ObjStore;
  statements: string[];
} {
  const statements: string[] = [];
  const db = {
    prepare(query: string) {
      statements.push(query);
      return {
        bind() {
          return {
            async all() {
              // `r2_key: null` keeps every stub row on the inline path.
              return { results: rows.map((r) => ({ r2_key: null, ...r })) };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { store: { db, bucket: {} as R2Bucket }, statements };
}

// The isolate-level cache is module state shared across this file's tests.
beforeEach(() => {
  clearCtxDocsCache();
});

describe("getCtxDocs", () => {
  it("loads and decodes both documents in a single statement", async () => {
    const setup = new CtxSetup({ c: CTX, x: ["tok"], t: 3.5, h: 2097152 });
    const config = new CtxConfig({ c: CTX, x: ["tok"], l: "code" });
    const { store, statements } = stubStore([
      { kind: "setup", data: setup.toMsgpack() },
      { kind: "config", data: config.toMsgpack() },
    ]);

    const docs = await getCtxDocs(store, CTX);

    expect(docs.setup).toEqual(setup);
    expect(docs.config).toEqual(config);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("FROM ctx_doc");
  });

  it("returns nulls when the context has no documents", async () => {
    const { store } = stubStore([]);
    expect(await getCtxDocs(store, CTX)).toEqual({ setup: null, config: null });
  });

  it("shares one read across getCtxSetup and getCtxConfig", async () => {
    const setup = new CtxSetup({ c: CTX });
    const config = new CtxConfig({ c: CTX, l: "code" });
    const { store, statements } = stubStore([
      { kind: "setup", data: setup.toMsgpack() },
      { kind: "config", data: config.toMsgpack() },
    ]);

    expect(await getCtxSetup(store, CTX)).toEqual(setup);
    expect(await getCtxConfig(store, CTX)).toEqual(config);
    expect(statements).toHaveLength(1);
  });
});

describe("isolate-level cache", () => {
  it("serves repeated reads without touching D1 until invalidated", async () => {
    const setup = new CtxSetup({ c: CTX });
    const { store, statements } = stubStore([
      { kind: "setup", data: setup.toMsgpack() },
    ]);

    await getCtxDocs(store, CTX);
    await getCtxDocs(store, CTX);
    expect(statements).toHaveLength(1);

    invalidateCtxDocs(CTX);
    await getCtxDocs(store, CTX);
    expect(statements).toHaveLength(2);
  });
});

describe("per-request memo", () => {
  it("avoids D1 even after the isolate cache is dropped", async () => {
    const setup = new CtxSetup({ c: CTX });
    const { store, statements } = stubStore([
      { kind: "setup", data: setup.toMsgpack() },
    ]);
    const memo = requestDocsMemo({});

    await getCtxDocs(store, CTX, memo);
    clearCtxDocsCache();
    await getCtxDocs(store, CTX, memo);

    expect(statements).toHaveLength(1);
  });

  it("is invalidated when a write bumps the write epoch", async () => {
    const setup = new CtxSetup({ c: CTX });
    const { store, statements } = stubStore([
      { kind: "setup", data: setup.toMsgpack() },
    ]);
    const memo = requestDocsMemo({});

    await getCtxDocs(store, CTX, memo);
    // A write path invalidates the isolate cache *and* the memo.
    invalidateCtxDocs(CTX);
    await getCtxDocs(store, CTX, memo);

    expect(statements).toHaveLength(2);
  });
});
