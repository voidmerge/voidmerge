import { decodeMsgpack, encodeMsgpack } from "./msgpack.js";
import { ObjMeta } from "./obj-meta.js";
import { expectWireObject, requireBytes, requireStr } from "./wire.js";

/**
 * Wire representation of {@link ObjGetResponse}.
 *
 * Mirrors `rs/voidmerge/src/http_server.rs::ObjGetOutput`.
 */
export interface ObjGetResponseWire {
  meta: ObjMeta;
  data: Uint8Array;
}

/**
 * Response body for the object-store get endpoint.
 */
export class ObjGetResponse {
  /**
   * The object metadata path.
   */
  readonly meta: ObjMeta;

  /**
   * The raw object bytes (MessagePack `bin`).
   */
  readonly data: Uint8Array;

  /**
   * Construct a new object get response.
   */
  constructor(input: { meta: ObjMeta; data: Uint8Array }) {
    this.meta = input.meta;
    this.data = input.data;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   */
  toWire(): ObjGetResponseWire {
    return { meta: this.meta, data: this.data };
  }

  /**
   * Build from a plain MessagePack wire object.
   */
  static fromWire(input: unknown): ObjGetResponse {
    const wire = expectWireObject(input, "ObjGetResponse");
    return new ObjGetResponse({
      meta: requireStr(wire, "meta", "ObjGetResponse"),
      data: requireBytes(wire, "data", "ObjGetResponse"),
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
  static fromMsgpack(bytes: Uint8Array): ObjGetResponse {
    return ObjGetResponse.fromWire(decodeMsgpack(bytes));
  }
}
