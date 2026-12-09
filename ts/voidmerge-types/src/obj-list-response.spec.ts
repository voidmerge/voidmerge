import { ObjListResponse } from "./obj-list-response.js";
import { encodeMsgpack } from "./msgpack.js";

describe("ObjListResponse", () => {
  it("round trips", () => {
    const res = new ObjListResponse({
      metaList: [
        "c/my-ctx/hello/1735689600.0/0/5",
        "c/my-ctx/world/1735689601.0/0/11",
      ],
    });
    expect(ObjListResponse.fromMsgpack(res.toMsgpack())).toEqual(res);
  });

  it("uses the metaList wire key", () => {
    expect(
      new ObjListResponse({ metaList: ["c/x/a/uwu/1/0/5"] }).toWire(),
    ).toEqual({
      metaList: ["c/x/a/uwu/1/0/5"],
    });
  });

  it("accepts an empty list", () => {
    const res = ObjListResponse.fromMsgpack(encodeMsgpack({ metaList: [] }));
    expect(res.metaList).toEqual([]);
  });

  it("rejects a missing metaList", () => {
    expect(() => ObjListResponse.fromMsgpack(encodeMsgpack({}))).toThrow();
  });

  it("rejects non-string entries", () => {
    expect(() =>
      ObjListResponse.fromMsgpack(encodeMsgpack({ metaList: [1, 2] })),
    ).toThrow();
  });
});
