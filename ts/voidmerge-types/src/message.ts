import { decodeMsgpack, encodeMsgpack } from "./msgpack.js";
import {
  expectWireObject,
  requireBytes,
  requireStr,
  requireType,
} from "./wire.js";

/**
 * Wire representation of {@link MessageApp}.
 */
export interface MessageAppWire {
  type: "app";
  msg: Uint8Array;
}

/**
 * Wire representation of {@link MessagePeer}.
 */
export interface MessagePeerWire {
  type: "peer";
  msgId: string;
  msg: Uint8Array;
}

/**
 * Wire representation of {@link Message}.
 */
export type MessageWire = MessageAppWire | MessagePeerWire;

/**
 * A message sent by the context application.
 */
export class MessageApp {
  /**
   * Type marker.
   */
  readonly type: "app" = "app";

  /**
   * The message payload.
   */
  readonly msg: Uint8Array;

  /**
   * Construct a new app message.
   */
  constructor(input: { msg: Uint8Array }) {
    this.msg = input.msg;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   */
  toWire(): MessageAppWire {
    return { type: "app", msg: this.msg };
  }

  /**
   * Build from a plain MessagePack wire object.
   */
  static fromWire(input: unknown): MessageApp {
    const wire = expectWireObject(input, "MessageApp");
    requireType(wire, "app", "MessageApp");
    return new MessageApp({
      msg: requireBytes(wire, "msg", "MessageApp"),
    });
  }

  /**
   * Serialize to MessagePack.
   */
  toMsgpack(): Uint8Array {
    return encodeMsgpack(this.toWire());
  }

  /**
   * Parse from MessagePack.
   */
  static fromMsgpack(bytes: Uint8Array): MessageApp {
    return MessageApp.fromWire(decodeMsgpack(bytes));
  }
}

/**
 * A message received from a remote peer client.
 */
export class MessagePeer {
  /**
   * Type marker.
   */
  readonly type: "peer" = "peer";

  /**
   * The `msgId` of the remote peer.
   */
  readonly msgId: string;

  /**
   * The message payload.
   */
  readonly msg: Uint8Array;

  /**
   * Construct a new peer message.
   */
  constructor(input: { msgId: string; msg: Uint8Array }) {
    this.msgId = input.msgId;
    this.msg = input.msg;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   */
  toWire(): MessagePeerWire {
    return { type: "peer", msgId: this.msgId, msg: this.msg };
  }

  /**
   * Build from a plain MessagePack wire object.
   */
  static fromWire(input: unknown): MessagePeer {
    const wire = expectWireObject(input, "MessagePeer");
    requireType(wire, "peer", "MessagePeer");
    return new MessagePeer({
      msgId: requireStr(wire, "msgId", "MessagePeer"),
      msg: requireBytes(wire, "msg", "MessagePeer"),
    });
  }

  /**
   * Serialize to MessagePack.
   */
  toMsgpack(): Uint8Array {
    return encodeMsgpack(this.toWire());
  }

  /**
   * Parse from MessagePack.
   */
  static fromMsgpack(bytes: Uint8Array): MessagePeer {
    return MessagePeer.fromWire(decodeMsgpack(bytes));
  }
}

/**
 * A VoidMerge message delivered over the `msg-listen` WebSocket.
 *
 * This is an internally-tagged (`type`) union matching the server's
 * `#[serde(tag = "type")]` enum.
 */
export type Message = MessageApp | MessagePeer;

/**
 * Helpers for the {@link Message} union.
 */
export const Message = {
  /**
   * Convert a message to its plain MessagePack wire object.
   */
  toWire(msg: Message): MessageWire {
    return msg.toWire();
  },

  /**
   * Build a message from a plain MessagePack wire object, dispatching on the
   * `type` discriminant.
   */
  fromWire(input: unknown): Message {
    const wire = expectWireObject(input, "Message");
    if (wire.type === "app") {
      return MessageApp.fromWire(wire);
    }
    if (wire.type === "peer") {
      return MessagePeer.fromWire(wire);
    }
    throw new Error(
      `invalid Message: unknown type ${JSON.stringify(wire.type)}`,
    );
  },

  /**
   * Serialize a message to MessagePack.
   */
  toMsgpack(msg: Message): Uint8Array {
    return encodeMsgpack(Message.toWire(msg));
  },

  /**
   * Parse a message from MessagePack.
   */
  fromMsgpack(bytes: Uint8Array): Message {
    return Message.fromWire(decodeMsgpack(bytes));
  },
};
