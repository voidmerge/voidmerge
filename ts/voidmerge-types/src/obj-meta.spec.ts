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

  it("treats appPath as a single segment (matching rust)", () => {
    // The rust accessor is `split('/').nth(2)`, so a `/` in the app path
    // shifts the numeric components rather than extending the app path.
    expect(parseObjMeta("c/my-ctx/a/b/1/2/3")).toEqual({
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "a",
      createdSecs: 0,
      expiresSecs: 1,
      byteLength: 2,
    });
  });

  it("round trips through format", () => {
    const parts = {
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "hello",
      createdSecs: 1735689600,
      expiresSecs: 0,
      byteLength: 5,
    };
    expect(parseObjMeta(formatObjMeta(parts))).toEqual(parts);
  });

  it("floors byteLength and clamps negatives to zero", () => {
    expect(parseObjMeta("c/x/a/1/0/5.9").byteLength).toEqual(5);
    expect(parseObjMeta("c/x/a/1/0/-3").byteLength).toEqual(0);
  });

  it("defaults missing components to zero (matching rust accessors)", () => {
    expect(parseObjMeta("c/my-ctx")).toEqual({
      sysPrefix: "c",
      ctx: "my-ctx",
      appPath: "",
      createdSecs: 0,
      expiresSecs: 0,
      byteLength: 0,
    });
  });
});
