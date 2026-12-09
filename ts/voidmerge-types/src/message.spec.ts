import { Message, MessageApp, MessagePeer } from "./message.js";
import { encodeMsgpack } from "./msgpack.js";
import { hexToBytes } from "./test-util.js";

describe("Message", () => {
  it("round trips an app message", () => {
    const msg = new MessageApp({ msg: new Uint8Array([1, 2, 3]) });
    const parsed = Message.fromMsgpack(msg.toMsgpack());
    expect(parsed).toBeInstanceOf(MessageApp);
    expect(parsed).toEqual(msg);
  });

  it("round trips a peer message", () => {
    const msg = new MessagePeer({
      msgId: "peer-1",
      msg: new Uint8Array([4, 5, 6]),
    });
    const parsed = Message.fromMsgpack(msg.toMsgpack());
    expect(parsed).toBeInstanceOf(MessagePeer);
    expect(parsed).toEqual(msg);
  });

  it("dispatches on the type discriminant", () => {
    expect(
      Message.fromWire({ type: "app", msg: new Uint8Array() }),
    ).toBeInstanceOf(MessageApp);
    expect(
      Message.fromWire({ type: "peer", msgId: "x", msg: new Uint8Array() }),
    ).toBeInstanceOf(MessagePeer);
  });

  it("uses the camelCase msgId wire key", () => {
    expect(
      new MessagePeer({ msgId: "p", msg: new Uint8Array() }).toWire(),
    ).toEqual({ type: "peer", msgId: "p", msg: new Uint8Array() });
  });

  it("parses rmp-serde named output (app)", () => {
    // {"type":"app","msg":<bin 0x01 0x02>}
    const bytes = hexToBytes(
      "82 a4 74 79 70 65 a3 61 70 70 a3 6d 73 67 c4 02 01 02",
    );
    const msg = Message.fromMsgpack(bytes);
    expect(msg).toBeInstanceOf(MessageApp);
    expect(msg.msg).toEqual(new Uint8Array([1, 2]));
  });

  it("parses rmp-serde named output (peer)", () => {
    // {"type":"peer","msgId":"x","msg":<bin 0x01 0x02>}
    const bytes = hexToBytes(
      "83 a4 74 79 70 65 a4 70 65 65 72" +
        " a5 6d 73 67 49 64 a1 78" +
        " a3 6d 73 67 c4 02 01 02",
    );
    const msg = Message.fromMsgpack(bytes);
    expect(msg).toBeInstanceOf(MessagePeer);
    expect((msg as MessagePeer).msgId).toEqual("x");
    expect(msg.msg).toEqual(new Uint8Array([1, 2]));
  });

  it("rejects an unknown type", () => {
    expect(() =>
      Message.fromMsgpack(
        encodeMsgpack({ type: "nope", msg: new Uint8Array() }),
      ),
    ).toThrow();
  });
});
