# @voidmerge/voidmerge-cli

The VoidMerge command line tool (`vm`).

This is a private package: it is published alongside the repository release
artifacts but is not intended for direct consumption as a library. It is a
TypeScript reimplementation of the Rust `vm` binary, built on
[`@voidmerge/voidmerge-client`](https://www.npmjs.com/package/@voidmerge/voidmerge-client)
and `@voidmerge/voidmerge-types`.

## Commands

The initial implementation covers the non-server commands:

- `health` — execute a health check against a server.
- `ctx-setup` — setup a context (sysadmin).
- `ctx-config` — configure a context (ctxadmin).
- `obj-list` — list objects in a context store (ctxadmin).
- `obj-get` — get an object from a context store (ctxadmin).
- `obj-put` — put an object into a context store (ctxadmin).
- `version`, `help`.

`serve` and `test` are intentionally not implemented (they require the Rust
server runtime); the backup/restore commands are deferred.

Run `vm <command> --help` for options. Every option can also be supplied via
the documented `VM_*` environment variable.

## Build

```sh
npm run build
```

## Test

```sh
npm test
```
