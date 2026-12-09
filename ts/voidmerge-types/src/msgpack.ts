/**
 * Low-level MessagePack helpers.
 *
 * The VoidMerge server encodes MessagePack via `rmp-serde`'s *named*
 * representation (structs become maps keyed by their wire field names) and
 * never emits `msgpackr` "records". We therefore use the pre-configured
 * `msgpackr/pack` and `msgpackr/unpack` entry points, both of which have
 * `useRecords: false`.
 */
import { pack } from "msgpackr/pack";
import { unpack } from "msgpackr/unpack";

/**
 * Serialize a plain value to MessagePack.
 *
 * The result is always a fresh `Uint8Array` (msgpackr reuses an internal
 * backing buffer between calls, so we copy out of it).
 */
export function encodeMsgpack(value: unknown): Uint8Array {
  return new Uint8Array(pack(value));
}

/**
 * Deserialize a MessagePack value.
 *
 * Maps are returned as plain objects and `bin` values as `Uint8Array`.
 */
export function decodeMsgpack(bytes: Uint8Array): unknown {
  return unpack(bytes);
}
