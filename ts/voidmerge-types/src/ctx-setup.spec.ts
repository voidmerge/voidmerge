import { CtxSetup } from "./ctx-setup.js";
import { hexToBytes } from "./test-util.js";

describe("CtxSetup", () => {
  it("round trips", () => {
    const setup = new CtxSetup({
      c: "my-ctx",
      d: true,
      x: ["token-a", "token-b"],
      t: 12.5,
      h: 1048576,
    });
    expect(CtxSetup.fromMsgpack(setup.toMsgpack())).toEqual(setup);
  });

  it("applies spec defaults", () => {
    const setup = new CtxSetup({ c: "my-ctx" });
    expect(setup.d).toEqual(false);
    expect(setup.x).toEqual([]);
    expect(setup.t).toEqual(10.0);
    expect(setup.h).toEqual(33554432);
  });

  it("mirrors rust skip semantics on the wire", () => {
    expect(new CtxSetup({ c: "my-ctx" }).toWire()).toEqual({
      c: "my-ctx",
      t: 10,
      h: 33554432,
    });
  });

  it("omits empty/default fields", () => {
    expect(new CtxSetup({ c: "" }).toWire()).toEqual({
      t: 10,
      h: 33554432,
    });
  });

  it("parses rmp-serde named output (float64 t, uint32 h)", () => {
    // {"c":"my-ctx","t":10.0,"h":33554432}
    const bytes = hexToBytes(
      "83 a1 63 a6 6d 79 2d 63 74 78" +
        " a1 74 cb 40 24 00 00 00 00 00 00" +
        " a1 68 ce 02 00 00 00",
    );
    const setup = CtxSetup.fromMsgpack(bytes);
    expect(setup.c).toEqual("my-ctx");
    expect(setup.d).toEqual(false);
    expect(setup.x).toEqual([]);
    expect(setup.t).toEqual(10.0);
    expect(setup.h).toEqual(33554432);
  });

  it("rejects a non-map payload", () => {
    expect(() => CtxSetup.fromMsgpack(new Uint8Array([0xa1, 0x63]))).toThrow();
  });
});
