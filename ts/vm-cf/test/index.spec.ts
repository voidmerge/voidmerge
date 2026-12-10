import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { CtxSetup } from "@voidmerge/voidmerge-types";
import { beforeAll, describe, it, expect } from "vitest";
import { setCtxSetup } from "../src/ctx-store.js";

const AUTH = { Authorization: "Bearer test" };
const ORIGIN = "https://client.example";
const CTX = "my-ctx";

// ctxadmin routes 404 for an unknown context, so the smoke tests below need
// `my-ctx` to exist.
beforeAll(async () => {
  await setCtxSetup(
    { db: env.DB_CTX, bucket: env.R2_OBJ },
    new CtxSetup({ c: CTX, x: ["ctx-token"] }),
  );
});

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

describe("health", () => {
  it("GET / responds with Ok", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Ok");
  });

  it("reflects the request Origin", async () => {
    const res = await req("/", { headers: { Origin: ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  it("mirrors Access-Control-Request-Headers on preflight", async () => {
    const res = await req("/some/_vm_/obj-list", {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "authorization,content-type",
    );
  });
});

describe("admin", () => {
  it("PUT /ctx-setup requires a bearer token", async () => {
    const res = await req("/ctx-setup", { method: "PUT" });
    expect(res.status).toBe(401);
  });

  it("PUT /ctx-setup rejects a malformed body once authorized", async () => {
    const res = await req("/ctx-setup", { method: "PUT", headers: AUTH });
    expect(res.status).toBe(400);
  });

  it("rejects a non-sysadmin token on a sysadmin route", async () => {
    const res = await req("/_vm_/obj-backup-full", {
      headers: { Authorization: "Bearer nope" },
    });
    expect(res.status).toBe(401);
  });

  it("accepts any configured sysadmin token, trimming whitespace", async () => {
    const res = await req("/_vm_/obj-backup-full", {
      headers: { Authorization: "Bearer second-admin" },
    });
    expect(res.status).toBe(501);
  });

  it("PUT /:ctx/_vm_/config rejects a malformed body once authorized", async () => {
    const res = await req("/my-ctx/_vm_/config", {
      method: "PUT",
      headers: AUTH,
    });
    expect(res.status).toBe(400);
  });

  it("GET /_vm_/obj-backup-full (and trailing slash) is stubbed", async () => {
    for (const path of ["/_vm_/obj-backup-full", "/_vm_/obj-backup-full/"]) {
      const res = await req(path, { headers: AUTH });
      expect(res.status).toBe(501);
    }
  });

  it("GET /_vm_/obj-restore-full (and trailing slash) is stubbed", async () => {
    for (const path of ["/_vm_/obj-restore-full", "/_vm_/obj-restore-full/"]) {
      const res = await req(path, { headers: AUTH });
      expect(res.status).toBe(501);
    }
  });
});

describe("object store", () => {
  const routes: [string, RequestInit][] = [
    ["/my-ctx/_vm_/obj-list", {}],
    ["/my-ctx/_vm_/obj-list/", {}],
    ["/my-ctx/_vm_/obj-list/hello", {}],
    ["/my-ctx/_vm_/obj-get/hello", {}],
    ["/my-ctx/_vm_/obj-put/hello/0/0", { method: "PUT", body: "hi" }],
  ];

  for (const [path, init] of routes) {
    it(`${init.method ?? "GET"} ${path} requires a bearer token`, async () => {
      const res = await req(path, init);
      expect(res.status).toBe(401);
    });
  }
});

describe("messaging", () => {
  it("GET /:ctx/_vm_/msg-listen/:msg_id requires a WebSocket upgrade", async () => {
    const res = await req("/my-ctx/_vm_/msg-listen/chan-1");
    expect(res.status).toBe(426);
  });
});

describe("functions", () => {
  it("invoking at an unknown context root is 404", async () => {
    for (const path of ["/my-ctx", "/my-ctx/"]) {
      const res = await req(path);
      expect(res.status).toBe(404);
    }
  });

  it("invoking an unknown context with a sub-path is 404 (catch-all)", async () => {
    const res = await req("/my-ctx/some/deep/path");
    expect(res.status).toBe(404);
  });

  it("does not swallow reserved _vm_ routes", async () => {
    const res = await req("/my-ctx/_vm_/obj-list", { headers: AUTH });
    expect(res.status).toBe(200);
    // Sanity: without a token the reserved route's auth still applies, which a
    // function catch-all would not do.
    const denied = await req("/my-ctx/_vm_/obj-list");
    expect(denied.status).toBe(401);
  });
});
