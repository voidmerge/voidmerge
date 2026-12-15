# @voidmerge/voidmerge-cli

[![NPM CLI Version](https://img.shields.io/npm/v/%40voidmerge%2Fvoidmerge-cli?label=voidmerge-cli)](https://www.npmjs.com/package/@voidmerge/voidmerge-cli)

The VoidMerge command line tool (`vm`).

This is a TypeScript reimplementation of the Rust `vm` binary, built on
[`@voidmerge/voidmerge-client`](https://www.npmjs.com/package/@voidmerge/voidmerge-client)
and
[`@voidmerge/voidmerge-types`](https://www.npmjs.com/package/@voidmerge/voidmerge-types).

## Install

```sh
npm install -g @voidmerge/voidmerge-cli
```

## Commands

The initial implementation covers the non-server commands:

- `health` — execute a health check against a server.
- `ctx-setup` — setup a context (sysadmin).
- `ctx-config` — configure a context (ctxadmin).
- `obj-list` — list objects in a context store (ctxadmin).
- `obj-get` — get an object from a context store (ctxadmin).
- `obj-put` — put an object into a context store (ctxadmin).
- `obj-backup` — stream a single context's objects as tar to stdout (ctxadmin).
  Both this and the Rust CLI default to tar streaming; the Rust CLI
  additionally accepts `--zip-file` to write a local zip archive.
- `obj-restore` — restore a single context's objects from tar on stdin
  (ctxadmin). Both this and the Rust CLI default to tar streaming; the Rust CLI
  additionally accepts `--zip-file` to read a local zip archive. Entries are
  written into `--context`, so an archive from one context can be restored into
  another. Restore is a merge, not a wipe: an existing object with a newer
  `created_secs` is kept.
- `obj-backup-stream` — stream a full server backup as tar to stdout (sysadmin).
- `obj-restore-stream` — restore a full server backup from tar on stdin
  (sysadmin). Restore is a merge, not a wipe: an existing object with a newer
  `created_secs` is kept.
- `version`, `help`.

`serve` and `test` are intentionally not implemented (they require the Rust
server runtime); the local-zip `obj-backup-full`/`obj-restore-full` commands are
deferred.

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
