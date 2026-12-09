import { decodeMsgpack, encodeMsgpack } from "./msgpack.js";
import { expectWireObject, optJson, optStr, optStrArray } from "./wire.js";

/**
 * Wire representation of {@link CtxConfig}.
 *
 * Mirrors `rs/voidmerge/src/server.rs::CtxConfig` using `rmp-serde`'s named
 * representation. Every field has a Rust `skip_serializing_if`, so all fields
 * are optional here.
 */
export interface CtxConfigWire {
  c?: string;
  x?: string[];
  l?: string;
  e?: unknown;
}

/**
 * Context configuration information (`PUT /{ctx}/_vm_/config`).
 */
export class CtxConfig {
  /**
   * The context identifier.
   */
  readonly c: string;

  /**
   * Context admin tokens.
   */
  readonly x: string[];

  /**
   * Javascript code for the context.
   */
  readonly l: string;

  /**
   * Arbitrary JSON environment metadata for the context.
   */
  readonly e: unknown;

  /**
   * Construct a new context config instance.
   */
  constructor(input: { c: string; x?: string[]; l?: string; e?: unknown }) {
    this.c = input.c;
    this.x = input.x ?? [];
    this.l = input.l ?? "";
    this.e = input.e ?? null;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   *
   * Mirrors the server's `skip_serializing_if` behavior: empty `c`, `x`, and
   * `l`, and null `e`, are omitted.
   */
  toWire(): CtxConfigWire {
    const wire: CtxConfigWire = {};
    if (this.c.length > 0) {
      wire.c = this.c;
    }
    if (this.x.length > 0) {
      wire.x = [...this.x];
    }
    if (this.l.length > 0) {
      wire.l = this.l;
    }
    if (this.e !== null && this.e !== undefined) {
      wire.e = this.e;
    }
    return wire;
  }

  /**
   * Build from a plain MessagePack wire object, applying Rust defaults.
   */
  static fromWire(input: unknown): CtxConfig {
    const wire = expectWireObject(input, "CtxConfig");
    return new CtxConfig({
      c: optStr(wire, "c", ""),
      x: optStrArray(wire, "x"),
      l: optStr(wire, "l", ""),
      e: optJson(wire, "e"),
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
  static fromMsgpack(bytes: Uint8Array): CtxConfig {
    return CtxConfig.fromWire(decodeMsgpack(bytes));
  }
}
