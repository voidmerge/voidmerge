-- Migration number: 0003 	 2026-12-16T00:00:00.000Z

-- Store large context-document payloads in R2 instead of D1.
--
-- At write time, a non-empty payload of at most `MAX_INLINE_BYTES` (1024 bytes,
-- see `src/obj-store.ts`) stays inline in `ctx_doc.data`, with `r2_key` NULL.
-- Larger payloads are written to the content-addressed R2 bucket under a
-- `ctx-doc/` key, `r2_key` points at the blob, and `data` holds an empty blob
-- placeholder (the column stays NOT NULL). This mirrors the `obj` table's
-- `small_blob` vs `r2_key` split (`migrations/0002_obj_inline_blob.sql`).
--
-- `byte_length` mirrors the payload size regardless of where it lives, so
-- `objBackupList` can synthesize `x/`/`d/` metas without reading the payload.
--
-- Both columns are nullable/defaulted, so pre-existing rows (and any row written
-- by an older deploy) keep reading from `data` via the `r2_key IS NULL` fallback;
-- they migrate to their correct placement only when re-written.
--
-- `byte_length` is authoritative only for spilled rows (`r2_key IS NOT NULL`).
-- A row written by an older deploy (which predates this column) defaults it to
-- 0 while keeping its payload inline, so readers must fall back to
-- `length(data)` when `r2_key IS NULL` (see `objBackupList`).
ALTER TABLE ctx_doc ADD COLUMN r2_key TEXT;
ALTER TABLE ctx_doc ADD COLUMN byte_length INTEGER NOT NULL DEFAULT 0;

-- Existing rows are all inline; record their sizes.
UPDATE ctx_doc SET byte_length = length(data);
