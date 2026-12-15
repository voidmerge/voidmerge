# @voidmerge/voidmerge-types

[![NPM Types Version](https://img.shields.io/npm/v/%40voidmerge%2Fvoidmerge-types?label=voidmerge-types)](https://www.npmjs.com/package/@voidmerge/voidmerge-types)

MessagePack wire types for the [VoidMerge](https://voidmerge.com) HTTP API.

The VoidMerge Rust server encodes several request bodies and responses as
**MessagePack** using `rmp-serde`'s _named_ representation: structs are encoded
as maps keyed by their short wire field names (for example `CtxSetup` uses the
keys `c`, `d`, `x`, `t`, and `h`). This package provides class-based types that
can serialize to and parse from that exact encoding.

Each type exposes:

- `toWire()` / `fromWire()` — convert to and from the plain MessagePack object.
- `toMsgpack()` / `fromMsgpack(bytes)` — convert to and from `Uint8Array`.

## Encoding notes

- We use the pre-configured `msgpackr/pack` and `msgpackr/unpack` entry points,
  both of which have `useRecords: false`, matching the server (rmp-serde never
  emits msgpackr "records").
- Serialization mirrors the server's `skip_serializing_if` behavior. Some fields
  are always emitted even when they hold their default value (`CtxSetup.t` and
  `CtxSetup.h`); others are omitted when empty (`CtxSetup.c`, `CtxSetup.d`,
  `CtxSetup.x`, and all optional `CtxConfig` fields).
- `ObjMeta` is transparent (a plain string) on the wire; `parseObjMeta` and
  `formatObjMeta` helpers are provided for its path components.
- MessagePack `bin` values map to `Uint8Array`.

## Usage

```ts
import { CtxSetup } from "@voidmerge/voidmerge-types";

const setup = new CtxSetup({ c: "my-ctx", x: ["secret"] });
const bytes = setup.toMsgpack(); // application/msgpack body

const parsed = CtxSetup.fromMsgpack(bytes);
```
