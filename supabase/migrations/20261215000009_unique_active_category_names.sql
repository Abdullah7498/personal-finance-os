-- Prevent duplicate active names of the same kind and parent in a ledger.
CREATE UNIQUE INDEX idx_categories_active_name
  ON pfos.categories (ledger_id, kind, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(btrim(name)))
  WHERE deleted_at IS NULL AND archived_at IS NULL;
