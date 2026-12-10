-- Migration number: 0001 	 2026-12-09T17:21:12.693Z

-- Object index, mirroring rs/voidmerge/src/memindex.rs. Payload bytes live in
-- the R2_OBJ bucket; this table is only the index.
--
-- Identity is (sys_prefix, ctx, app_path) -- MemIndex's `Pfx`. `created` is the
-- ordering key (OrderMap's f64 seconds). `meta` is the full ObjMeta string kept
-- verbatim (it may have fewer than the six components ObjMeta::new produces).
-- `r2_key` points at the payload blob, or is NULL for an empty payload.
CREATE TABLE obj (
  sys_prefix  TEXT    NOT NULL,
  ctx         TEXT    NOT NULL,
  app_path    TEXT    NOT NULL,
  created     REAL    NOT NULL,
  expires     REAL    NOT NULL DEFAULT 0,
  byte_length INTEGER NOT NULL DEFAULT 0,
  meta        TEXT    NOT NULL,
  r2_key      TEXT,
  PRIMARY KEY (sys_prefix, ctx, app_path)
) WITHOUT ROWID;

-- ordered `list` scan (BTreeMap<Order,..> equivalent). Leading `created` serves
-- the global/backup scan; trailing key cols let per-ctx scans seek then walk.
CREATE INDEX obj_created_idx ON obj (created, sys_prefix, ctx, app_path);

-- only rows that can expire
CREATE INDEX obj_expires_idx ON obj (expires) WHERE expires > 0;
