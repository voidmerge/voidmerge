import { decodeMsgpack, encodeMsgpack } from "./msgpack.js";
import { ObjMeta } from "./obj-meta.js";
import { expectWireObject, requireStrArray } from "./wire.js";

/**
 * Wire representation of {@link ObjListResponse}.
 *
 * Mirrors `rs/voidmerge/src/http_server.rs::ObjListOutput`.
 */
export interface ObjListResponseWire {
  metaList: ObjMeta[];
}

/**
 * Response body for the object-store list endpoints.
 */
export class ObjListResponse {
  /**
   * The object metadata list.
   */
  readonly metaList: ObjMeta[];

  /**
   * Construct a new object list response.
   */
  constructor(input: { metaList: ObjMeta[] }) {
    this.metaList = input.metaList;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   */
  toWire(): ObjListResponseWire {
    return { metaList: [...this.metaList] };
  }

  /**
   * Build from a plain MessagePack wire object.
   */
  static fromWire(input: unknown): ObjListResponse {
    const wire = expectWireObject(input, "ObjListResponse");
    return new ObjListResponse({
      metaList: requireStrArray(wire, "metaList", "ObjListResponse"),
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
  static fromMsgpack(bytes: Uint8Array): ObjListResponse {
    return ObjListResponse.fromWire(decodeMsgpack(bytes));
  }
}
