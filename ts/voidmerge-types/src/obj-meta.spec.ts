import { formatObjMeta, parseObjMeta } from "./obj-meta.js";

describe("ObjMeta", () => {
  it("parses a full path", () => {
    expect(parseObjMeta("c/my-ctx/hello/1735689600.0/0/5")).toEqual({
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "hello",
      createdSecs: 1735689600,
      expiresSecs: 0,
      byteLength: 5,
    });
  });

  it("parses an app path containing slashes", () => {
    expect(parseObjMeta("c/my-ctx/a/b/c/1/2/3")).toEqual({
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "a/b/c",
      createdSecs: 1,
      expiresSecs: 2,
      byteLength: 3,
    });
  });

  it("round trips through format", () => {
    const parts = {
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "hello/world",
      createdSecs: 1735689600,
      expiresSecs: 0,
      byteLength: 5,
    };
    expect(parseObjMeta(formatObjMeta(parts))).toEqual(parts);
  });

  it("rejects a malformed path", () => {
    expect(() => parseObjMeta("c/my-ctx")).toThrow();
  });
});
