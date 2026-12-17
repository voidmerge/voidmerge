import { SELF } from "cloudflare:test";
import { CtxConfig, CtxSetup } from "@voidmerge/voidmerge-types";
import { describe, expect, it } from "vitest";
import { IS_EU_COUNTRY_HEADER, withEuCountryHeader } from "../src/region.js";

const AUTH = { Authorization: "Bearer test" };
const CTX = "region-ctx";

/**
 * A context whose function echoes the value of the EU-country header it
 * receives, so the test can assert what was forwarded into the sandbox.
 */
const CODE = `
globalThis.vm = async (req) => {
  if (req.type !== 'fnReq') throw new Error('unexpected request: ' + req.type);
  const value = (req.headers && req.headers['${IS_EU_COUNTRY_HEADER}']) || '';
  return { type: 'fnResOk', body: new TextEncoder().encode(value) };
};
`;

/** A stand-in `Request` carrying Cloudflare geo data (or none). */
function fakeReq(cf?: Record<string, unknown>): Request {
  return { cf } as unknown as Request;
}

describe("withEuCountryHeader", () => {
  it("sets the header when the edge reports an EU country", () => {
    const headers = withEuCountryHeader({}, fakeReq({ isEUCountry: "1" }));
    expect(headers[IS_EU_COUNTRY_HEADER]).toBe("1");
  });

  it("omits the header for a non-EU country", () => {
    const headers = withEuCountryHeader({}, fakeReq({ country: "US" }));
    expect(headers[IS_EU_COUNTRY_HEADER]).toBeUndefined();
  });

  it("omits the header when cf is absent", () => {
    const headers = withEuCountryHeader({}, fakeReq());
    expect(headers[IS_EU_COUNTRY_HEADER]).toBeUndefined();
  });

  it("drops a spoofed client-supplied value", () => {
    const headers = withEuCountryHeader(
      { [IS_EU_COUNTRY_HEADER]: "1" },
      fakeReq({ country: "US" }),
    );
    expect(headers[IS_EU_COUNTRY_HEADER]).toBeUndefined();
  });

  it("overwrites a spoofed client-supplied value when EU", () => {
    const headers = withEuCountryHeader(
      { [IS_EU_COUNTRY_HEADER]: "0" },
      fakeReq({ isEUCountry: "1" }),
    );
    expect(headers[IS_EU_COUNTRY_HEADER]).toBe("1");
  });
});

/** Register a context whose code echoes the forwarded header. */
async function setupCtx(): Promise<void> {
  await SELF.fetch("https://server.example/ctx-setup", {
    method: "PUT",
    headers: AUTH,
    body: new CtxSetup({ c: CTX, t: 5, h: 1048576 }).toMsgpack(),
  });
  await SELF.fetch(`https://server.example/${CTX}/_vm_/config`, {
    method: "PUT",
    headers: AUTH,
    body: new CtxConfig({ c: CTX, l: CODE }).toMsgpack(),
  });
}

describe("edge geo header end to end", () => {
  it("forwards isEUCountry=1 into context code", async () => {
    await setupCtx();
    const res = await SELF.fetch(`https://server.example/${CTX}`, {
      cf: { isEUCountry: "1" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("1");
  });

  it("omits the header for a request with no EU country signal", async () => {
    await setupCtx();
    const res = await SELF.fetch(`https://server.example/${CTX}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});
