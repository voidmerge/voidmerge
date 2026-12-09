import { ObjGetResponse } from "./obj-get-response.js";
import { hexToBytes } from "./test-util.js";

describe("ObjGetResponse", () => {
  it("round trips", () => {
    const res = new ObjGetResponse({
      meta: "c/my-ctx/hello/1735689600.0/0/5",
      data: new Uint8Array([1, 2, 3, 4, 5]),
    });
    const parsed = ObjGetResponse.fromMsgpack(res.toMsgpack());
    expect(parsed.meta).toEqual(res.meta);
    expect(parsed.data).toEqual(res.data);
    expect(parsed).toEqual(res);
  });

  it("keeps data as a Uint8Array", () => {
    const res = new ObjGetResponse({
      meta: "c/my-ctx/hello/1735689600.0/0/2",
      data: new Uint8Array([0xde, 0xad]),
    });
    expect(ObjGetResponse.fromMsgpack(res.toMsgpack()).data).toBeInstanceOf(
      Uint8Array,
    );
  });

  it("parses rmp-serde named output", () => {
    // {"meta":"c/x/y/1/0/5","data":<bin 0x01 0x02>}
    const bytes = hexToBytes(
      "82 a4 6d 65 74 61 ab 63 2f 78 2f 79 2f 31 2f 30 2f 35" +
        " a4 64 61 74 61 c4 02 01 02",
    );
    const res = ObjGetResponse.fromMsgpack(bytes);
    expect(res.meta).toEqual("c/x/y/1/0/5");
    expect(res.data).toEqual(new Uint8Array([1, 2]));
  });

  it("rejects a missing data field", () => {
    expect(() =>
      ObjGetResponse.fromMsgpack(hexToBytes("81 a4 6d 65 74 61 a1 78")),
    ).toThrow();
  });
});
