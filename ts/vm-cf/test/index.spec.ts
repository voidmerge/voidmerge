import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";

const AUTH = { Authorization: "Bearer stub-token" };
const ORIGIN = "https://client.example";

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

  it("PUT /ctx-setup is stubbed once authorized", async () => {
    const res = await req("/ctx-setup", { method: "PUT", headers: AUTH });
    expect(res.status).toBe(501);
    expect(await res.text()).toBe("Not Implemented");
  });

  it("PUT /:ctx/_vm_/config is stubbed once authorized", async () => {
    const res = await req("/my-ctx/_vm_/config", {
      method: "PUT",
      headers: AUTH,
    });
    expect(res.status).toBe(501);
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
    it(`${init.method ?? "GET"} ${path} is stubbed once authorized`, async () => {
      const res = await req(path, { ...init, headers: AUTH });
      expect(res.status).toBe(501);
    });
  }

  it("requires a bearer token", async () => {
    const res = await req("/my-ctx/_vm_/obj-list");
    expect(res.status).toBe(401);
  });
});

describe("messaging", () => {
  it("GET /:ctx/_vm_/msg-listen/:msg_id is stubbed", async () => {
    const res = await req("/my-ctx/_vm_/msg-listen/chan-1");
    expect(res.status).toBe(501);
  });
});

describe("functions", () => {
  it("invoking at the context root is stubbed", async () => {
    for (const path of ["/my-ctx", "/my-ctx/"]) {
      const res = await req(path);
      expect(res.status).toBe(501);
    }
  });

  it("invoking with a sub-path is stubbed (catch-all)", async () => {
    const res = await req("/my-ctx/some/deep/path");
    expect(res.status).toBe(501);
  });

  it("does not swallow reserved _vm_ routes", async () => {
    const res = await req("/my-ctx/_vm_/obj-list", { headers: AUTH });
    expect(res.status).toBe(501);
    // Sanity: without a token the reserved route's auth still applies, which a
    // function catch-all would not do.
    const denied = await req("/my-ctx/_vm_/obj-list");
    expect(denied.status).toBe(401);
  });
});
