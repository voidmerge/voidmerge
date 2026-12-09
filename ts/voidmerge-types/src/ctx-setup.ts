import { decodeMsgpack, encodeMsgpack } from "./msgpack.js";
import {
  expectWireObject,
  optBool,
  optNum,
  optStr,
  optStrArray,
} from "./wire.js";

/**
 * Wire representation of {@link CtxSetup}.
 *
 * Mirrors `rs/voidmerge/src/server.rs::CtxSetup` using `rmp-serde`'s named
 * representation. Fields with a Rust `skip_serializing_if` are optional here;
 * `t` and `h` are always present.
 */
export interface CtxSetupWire {
  c?: string;
  d?: boolean;
  x?: string[];
  t: number;
  h: number;
}

/**
 * Context setup information (`PUT /ctx-setup`).
 */
export class CtxSetup {
  /**
   * The context identifier.
   */
  readonly c: string;

  /**
   * If true, all other properties are ignored and the context is deleted.
   */
  readonly d: boolean;

  /**
   * Context admin tokens.
   */
  readonly x: string[];

  /**
   * Timeout, in seconds, for function invocations.
   */
  readonly t: number;

  /**
   * Maximum heap size, in bytes, for function invocations.
   */
  readonly h: number;

  /**
   * Construct a new context setup instance.
   */
  constructor(input: {
    c: string;
    d?: boolean;
    x?: string[];
    t?: number;
    h?: number;
  }) {
    this.c = input.c;
    this.d = input.d ?? false;
    this.x = input.x ?? [];
    this.t = input.t ?? 10.0;
    this.h = input.h ?? 33554432;
    Object.freeze(this);
  }

  /**
   * Convert to the plain MessagePack wire object.
   *
   * Mirrors the server's `skip_serializing_if` behavior: empty/default `c`,
   * `d`, and `x` are omitted, while `t` and `h` are always present.
   */
  toWire(): CtxSetupWire {
    const wire: CtxSetupWire = {} as CtxSetupWire;
    if (this.c.length > 0) {
      wire.c = this.c;
    }
    if (this.d) {
      wire.d = true;
    }
    if (this.x.length > 0) {
      wire.x = [...this.x];
    }
    wire.t = this.t;
    wire.h = this.h;
    return wire;
  }

  /**
   * Build from a plain MessagePack wire object, applying Rust defaults.
   */
  static fromWire(input: unknown): CtxSetup {
    const wire = expectWireObject(input, "CtxSetup");
    return new CtxSetup({
      c: optStr(wire, "c", ""),
      d: optBool(wire, "d", false),
      x: optStrArray(wire, "x"),
      t: optNum(wire, "t", 10.0),
      h: optNum(wire, "h", 33554432),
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
  static fromMsgpack(bytes: Uint8Array): CtxSetup {
    return CtxSetup.fromWire(decodeMsgpack(bytes));
  }
}
