/**
 * Coerce a D1 BLOB value into a `Uint8Array`.
 *
 * D1 exposes BLOBs as `ArrayBuffer`; tolerate the array/view shapes too.
 */
export function toBytes(
  value: ArrayBuffer | ArrayBufferView | number[],
): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(value);
}
