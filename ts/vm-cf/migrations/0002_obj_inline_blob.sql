-- Migration number: 0002 	 2026-12-15T00:00:00.000Z

-- Store small object payloads inline in D1 instead of R2.
--
-- At put time, a non-empty payload of at most `MAX_INLINE_BYTES` (1024 bytes,
-- see `src/obj-store.ts`) is written to `small_blob` and its `r2_key` is left
-- NULL, avoiding an R2 Class B operation and the extra round trip. Larger
-- payloads keep using the content-addressed R2 bucket (`r2_key`), and empty
-- payloads are stored in neither.
--
-- The column is nullable and defaults to NULL, so pre-existing rows and any row
-- written by an older deploy keep reading from R2 via the `r2_key` fallback;
-- they migrate to inline storage only when re-put.
ALTER TABLE obj ADD COLUMN small_blob BLOB;
