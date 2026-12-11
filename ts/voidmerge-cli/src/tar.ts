import { Buffer } from "node:buffer";

/**
 * A tar block size, in bytes.
 */
const BLOCK_SIZE = 512;

/**
 * The maximum name length that fits in a ustar header's `name` field.
 */
const NAME_MAX = 100;

/**
 * Bytes needed to pad `size` up to the next {@link BLOCK_SIZE} boundary.
 */
function padToBlock(size: number): number {
  const rem = size % BLOCK_SIZE;
  return rem === 0 ? 0 : BLOCK_SIZE - rem;
}

/**
 * Write a `length`-byte octal field (digits followed by a NUL terminator).
 */
function writeOctal(
  block: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const text = value.toString(8).padStart(length - 1, "0");
  block.write(text, offset, length - 1, "ascii");
  block[offset + length - 1] = 0;
}

/**
 * Build a single 512-byte ustar/GNU header block.
 *
 * The name is truncated to the 100-byte `name` field; long names are carried by
 * a preceding GNU long-name (`L`) entry (see {@link createTarGnu}).
 */
function makeHeader(name: string, size: number, type: "0" | "L"): Buffer {
  const block = Buffer.alloc(BLOCK_SIZE);
  const nameLength = Math.min(Buffer.byteLength(name, "utf8"), NAME_MAX);
  block.write(name, 0, nameLength, "utf8");

  writeOctal(block, 100, 8, 0o644); // mode
  writeOctal(block, 108, 8, 0); // uid
  writeOctal(block, 116, 8, 0); // gid
  writeOctal(block, 124, 12, size); // size
  writeOctal(block, 136, 12, 0); // mtime

  block.write(type, 156, 1, "ascii");

  // GNU magic + version ("ustar  \0").
  block.write("ustar  \0", 257, 8, "binary");

  // Checksum: the field is spaces while the sum is computed.
  block.write("        ", 148, 8, "ascii");
  let sum = 0;
  for (const b of block) {
    sum += b;
  }
  block.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  block[154] = 0;
  block[155] = 0x20;

  return block;
}

/**
 * Create a tar archive from `{ name, data }` entries.
 *
 * Unlike `nanotar`'s `createTar`, this emits a GNU long-name (`L`) entry
 * whenever a name exceeds the 100-byte ustar limit, so raw `ObjMeta` entry
 * names survive regardless of length. Both the Rust `tar` crate and
 * `nanotar`'s parser understand GNU long names, keeping backups portable.
 */
export function createTarGnu(
  files: { name: string; data: Uint8Array }[],
): Buffer {
  const chunks: Buffer[] = [];

  for (const file of files) {
    const nameBytes = Buffer.from(file.name, "utf8");

    if (nameBytes.length > NAME_MAX) {
      const longName = Buffer.concat([nameBytes, Buffer.from([0])]);
      chunks.push(makeHeader("././@LongLink", longName.length, "L"));
      chunks.push(longName);
      chunks.push(Buffer.alloc(padToBlock(longName.length)));
    }

    const data = Buffer.from(file.data);
    chunks.push(makeHeader(file.name, data.length, "0"));
    chunks.push(data);
    chunks.push(Buffer.alloc(padToBlock(data.length)));
  }

  // Two zero blocks terminate the archive.
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));

  return Buffer.concat(chunks);
}
