import { CtxConfig } from "./ctx-config.js";
import { hexToBytes } from "./test-util.js";

describe("CtxConfig", () => {
  it("round trips", () => {
    const config = new CtxConfig({
      c: "my-ctx",
      x: ["token"],
      l: "export function onFn() {}",
      e: { hello: "world", count: 3 },
    });
    expect(CtxConfig.fromMsgpack(config.toMsgpack())).toEqual(config);
  });

  it("mirrors rust skip semantics on the wire", () => {
    expect(new CtxConfig({ c: "my-ctx" }).toWire()).toEqual({ c: "my-ctx" });
  });

  it("omits empty/null fields", () => {
    expect(new CtxConfig({ c: "", x: [], l: "", e: null }).toWire()).toEqual(
      {},
    );
  });

  it("parses rmp-serde named output", () => {
    // {"c":"my-ctx"}
    const config = CtxConfig.fromMsgpack(
      hexToBytes("81 a1 63 a6 6d 79 2d 63 74 78"),
    );
    expect(config).toEqual(
      new CtxConfig({ c: "my-ctx", x: [], l: "", e: null }),
    );
  });

  it("preserves arbitrary JSON environment", () => {
    const config = new CtxConfig({
      c: "my-ctx",
      e: { nested: [1, "two", true, null] },
    });
    expect(CtxConfig.fromMsgpack(config.toMsgpack()).e).toEqual({
      nested: [1, "two", true, null],
    });
  });
});
