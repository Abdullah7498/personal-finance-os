-- M5-B Migration 0005: M6 Schema Parity (credit card metadata, budgets, savings goals,
-- receipts + R2 storage_path), Forced RLS policies, and updated sole-owner deletion purge.
-- Refs: docs/specs/data-model.md §5.4–5.7, ADR-0010, ADR-0016, ADR-0020.

-- =============================================================================
-- 1. SCHEMA PARITY ALTERS ON EXISTING M4-A TABLES
-- =============================================================================

ALTER TABLE pfos.accounts
  ADD COLUMN IF NOT EXISTS billing_cycle_day smallint
    CHECK (billing_cycle_day IS NULL OR (billing_cycle_day BETWEEN 1 AND 28)),
  ADD COLUMN IF NOT EXISTS payment_due_day smallint
    CHECK (payment_due_day IS NULL OR (payment_due_day BETWEEN 1 AND 28));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accounts_billing_cycle_day_credit_card_chk'
      AND conrelid = 'pfos.accounts'::regclass
  ) THEN
    ALTER TABLE pfos.accounts
      ADD CONSTRAINT accounts_billing_cycle_day_credit_card_chk
      CHECK (billing_cycle_day IS NULL OR kind = 'credit_card');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accounts_payment_due_day_credit_card_chk'
      AND conrelid = 'pfos.accounts'::regclass
  ) THEN
    ALTER TABLE pfos.accounts
      ADD CONSTRAINT accounts_payment_due_day_credit_card_chk
      CHECK (payment_due_day IS NULL OR kind = 'credit_card');
  END IF;
END
$$;

ALTER TABLE pfos.profiles
  ADD COLUMN IF NOT EXISTS avatar_url text
    CHECK (avatar_url IS NULL OR length(avatar_url) <= 512);

-- =============================================================================
-- 2. M6 PLANNING & RECEIPT TABLES IN PRIVATE `pfos` SCHEMA
-- =============================================================================

CREATE TABLE IF NOT EXISTS pfos.budgets (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  period text NOT NULL DEFAULT 'monthly' CHECK (period IN ('weekly','monthly','yearly')),
  currency_code char(3) NOT NULL REFERENCES pfos.currencies(code),
  overall_limit_minor bigint CHECK (overall_limit_minor IS NULL OR (overall_limit_minor > 0 AND overall_limit_minor <= 1000000000000000)),
  starts_on date NOT NULL,
  ends_on date,
  rollover text NOT NULL DEFAULT 'none' CHECK (rollover IN ('none','surplus','surplus_and_deficit')),
  alert_thresholds jsonb NOT NULL DEFAULT '[80,100]'::jsonb,
  sort_key text NOT NULL DEFAULT 'a0' CHECK (length(sort_key) BETWEEN 1 AND 40),
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pfos.budget_items (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  budget_id uuid NOT NULL REFERENCES pfos.budgets(id) ON DELETE CASCADE,
  category_id uuid NOT NULL REFERENCES pfos.categories(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000000000),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (budget_id, category_id)
);

CREATE TABLE IF NOT EXISTS pfos.budget_period_overrides (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  budget_item_id uuid NOT NULL REFERENCES pfos.budget_items(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0 AND amount_minor <= 1000000000000000),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (budget_item_id, period_start)
);

CREATE TABLE IF NOT EXISTS pfos.savings_goals (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  target_amount_minor bigint NOT NULL CHECK (target_amount_minor > 0 AND target_amount_minor <= 1000000000000000),
  currency_code char(3) NOT NULL REFERENCES pfos.currencies(code),
  target_date date,
  tracking text NOT NULL DEFAULT 'contributions' CHECK (tracking IN ('contributions','linked_account')),
  linked_account_id uuid REFERENCES pfos.accounts(id),
  starting_amount_minor bigint NOT NULL DEFAULT 0 CHECK (starting_amount_minor >= 0 AND starting_amount_minor <= 1000000000000000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','achieved','archived')),
  achieved_at timestamptz,
  icon text CHECK (icon IS NULL OR length(icon) <= 60),
  color text CHECK (color IS NULL OR length(color) <= 60),
  notes text CHECK (notes IS NULL OR length(notes) <= 500),
  sort_key text NOT NULL DEFAULT 'a0' CHECK (length(sort_key) BETWEEN 1 AND 40),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((tracking = 'linked_account' AND linked_account_id IS NOT NULL) OR (tracking = 'contributions' AND linked_account_id IS NULL))
);

CREATE TABLE IF NOT EXISTS pfos.goal_contributions (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  goal_id uuid NOT NULL REFERENCES pfos.savings_goals(id) ON DELETE CASCADE,
  amount_minor bigint NOT NULL CHECK (amount_minor != 0 AND abs(amount_minor) <= 1000000000000000),
  currency_code char(3) NOT NULL REFERENCES pfos.currencies(code),
  fx_rate_to_goal numeric(24,12) NOT NULL DEFAULT 1 CHECK (fx_rate_to_goal > 0),
  goal_amount_minor bigint NOT NULL CHECK (goal_amount_minor != 0 AND abs(goal_amount_minor) <= 1000000000000000),
  contributed_on date NOT NULL,
  transaction_id uuid REFERENCES pfos.transactions(id) ON DELETE SET NULL,
  note text CHECK (note IS NULL OR length(note) <= 140),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pfos.receipts (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  transaction_id uuid REFERENCES pfos.transactions(id) ON DELETE SET NULL,
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 15000000),
  width integer NOT NULL DEFAULT 0 CHECK (width >= 0),
  height integer NOT NULL DEFAULT 0 CHECK (height >= 0),
  captured_at timestamptz NOT NULL,
  ocr_engine text CHECK (ocr_engine IS NULL OR length(ocr_engine) <= 60),
  ocr_status text NOT NULL DEFAULT 'pending' CHECK (ocr_status IN ('pending','done','failed','skipped')),
  ocr_text text CHECK (ocr_text IS NULL OR length(ocr_text) <= 20000),
  parsed jsonb,
  parse_version integer,
  storage_path text CHECK (
    storage_path IS NULL OR storage_path ~ '^users/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/receipts/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
  ),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 3. INDEXES & VERSION TRIGGERS
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_budgets_ledger_version ON pfos.budgets (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_budget_items_ledger_version ON pfos.budget_items (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_budget_items_budget ON pfos.budget_items (budget_id);
CREATE INDEX IF NOT EXISTS idx_budget_overrides_ledger_version ON pfos.budget_period_overrides (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_savings_goals_ledger_version ON pfos.savings_goals (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_goal_contributions_ledger_version ON pfos.goal_contributions (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_goal_contributions_goal ON pfos.goal_contributions (goal_id, contributed_on DESC);
CREATE INDEX IF NOT EXISTS idx_receipts_ledger_version ON pfos.receipts (ledger_id, version);
CREATE INDEX IF NOT EXISTS idx_receipts_tx ON pfos.receipts (transaction_id) WHERE transaction_id IS NOT NULL AND deleted_at IS NULL;

CREATE TRIGGER trg_budgets_version BEFORE INSERT OR UPDATE ON pfos.budgets
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_budget_items_version BEFORE INSERT OR UPDATE ON pfos.budget_items
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_budget_period_overrides_version BEFORE INSERT OR UPDATE ON pfos.budget_period_overrides
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_savings_goals_version BEFORE INSERT OR UPDATE ON pfos.savings_goals
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_goal_contributions_version BEFORE INSERT OR UPDATE ON pfos.goal_contributions
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_receipts_version BEFORE INSERT OR UPDATE ON pfos.receipts
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();

-- =============================================================================
-- 4. FORCED RLS & LEAST-PRIVILEGE GRANTS
-- =============================================================================

REVOKE ALL ON
  pfos.budgets,
  pfos.budget_items,
  pfos.budget_period_overrides,
  pfos.savings_goals,
  pfos.goal_contributions,
  pfos.receipts
FROM PUBLIC, anon, authenticated, pfos_sync;

GRANT SELECT, INSERT, UPDATE ON
  pfos.budgets,
  pfos.budget_items,
  pfos.budget_period_overrides,
  pfos.savings_goals,
  pfos.goal_contributions,
  pfos.receipts
TO pfos_sync;

ALTER TABLE pfos.budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.budgets FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.budget_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.budget_items FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.budget_period_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.budget_period_overrides FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.savings_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.savings_goals FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.goal_contributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.goal_contributions FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.receipts FORCE ROW LEVEL SECURITY;

CREATE POLICY budgets_select ON pfos.budgets FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY budgets_insert ON pfos.budgets FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY budgets_update ON pfos.budgets FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY budget_items_select ON pfos.budget_items FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY budget_items_insert ON pfos.budget_items FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY budget_items_update ON pfos.budget_items FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY budget_period_overrides_select ON pfos.budget_period_overrides FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY budget_period_overrides_insert ON pfos.budget_period_overrides FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY budget_period_overrides_update ON pfos.budget_period_overrides FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY savings_goals_select ON pfos.savings_goals FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY savings_goals_insert ON pfos.savings_goals FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY savings_goals_update ON pfos.savings_goals FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY goal_contributions_select ON pfos.goal_contributions FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY goal_contributions_insert ON pfos.goal_contributions FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY goal_contributions_update ON pfos.goal_contributions FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY receipts_select ON pfos.receipts FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY receipts_insert ON pfos.receipts FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY receipts_update ON pfos.receipts FOR UPDATE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor')) WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

-- =============================================================================
-- 5. UPDATE SOLE-OWNER ACCOUNT DELETION PURGE + RECEIPT PRESIGN AUTHZ RPC
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.execute_account_deletion(target_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_rec record;
  v_other_owners integer;
  v_other_active integer;
  v_blocking_ledgers uuid[] := ARRAY[]::uuid[];
  v_delete_ledgers uuid[] := ARRAY[]::uuid[];
  v_detach_ledgers uuid[] := ARRAY[]::uuid[];
  v_lid uuid;
BEGIN
  IF target_user_id IS NULL THEN
    RAISE EXCEPTION 'target_user_id is required' USING ERRCODE = 'PF140';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('user', target_user_id));

  FOR v_rec IN
    SELECT lm.ledger_id, lm.role
    FROM pfos.ledger_members lm
    JOIN pfos.ledgers l ON l.id = lm.ledger_id
    WHERE lm.user_id = target_user_id AND lm.status = 'active'
    ORDER BY lm.ledger_id ASC
    FOR UPDATE OF lm, l
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('ledger', v_rec.ledger_id));

    SELECT
      count(*) FILTER (WHERE user_id != target_user_id AND status = 'active' AND role = 'owner'),
      count(*) FILTER (WHERE user_id != target_user_id AND status = 'active')
    INTO v_other_owners, v_other_active
    FROM pfos.ledger_members
    WHERE ledger_id = v_rec.ledger_id;

    IF v_rec.role = 'owner' AND v_other_owners = 0 AND v_other_active > 0 THEN
      v_blocking_ledgers := array_append(v_blocking_ledgers, v_rec.ledger_id);
    ELSIF v_rec.role = 'owner' AND v_other_active = 0 THEN
      v_delete_ledgers := array_append(v_delete_ledgers, v_rec.ledger_id);
    ELSE
      v_detach_ledgers := array_append(v_detach_ledgers, v_rec.ledger_id);
    END IF;
  END LOOP;

  IF array_length(v_blocking_ledgers, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete account while sole owner of shared ledger(s): %', v_blocking_ledgers
      USING ERRCODE = 'PF301';
  END IF;

  PERFORM pg_catalog.set_config('pfos.allow_account_deletion_purge', 'on', true);

  DELETE FROM pfos.profiles WHERE user_id = target_user_id;

  -- Case 1: Explicit topological delete of sole-owner ledgers (including M6 receipts/goals/budgets).
  FOREACH v_lid IN ARRAY v_delete_ledgers LOOP
    DELETE FROM pfos.sync_conflicts WHERE ledger_id = v_lid;
    DELETE FROM pfos.sync_mutations WHERE scope_type = 'ledger' AND scope_id = v_lid;
    DELETE FROM pfos.receipts WHERE ledger_id = v_lid;
    DELETE FROM pfos.goal_contributions WHERE ledger_id = v_lid;
    DELETE FROM pfos.savings_goals WHERE ledger_id = v_lid;
    DELETE FROM pfos.budget_period_overrides WHERE ledger_id = v_lid;
    DELETE FROM pfos.budget_items WHERE ledger_id = v_lid;
    DELETE FROM pfos.budgets WHERE ledger_id = v_lid;
    DELETE FROM pfos.transaction_revisions WHERE ledger_id = v_lid;
    DELETE FROM pfos.transaction_tags WHERE ledger_id = v_lid;
    DELETE FROM pfos.transaction_lines WHERE ledger_id = v_lid;
    DELETE FROM pfos.transactions WHERE ledger_id = v_lid;
    DELETE FROM pfos.tags WHERE ledger_id = v_lid;
    DELETE FROM pfos.merchants WHERE ledger_id = v_lid;
    UPDATE pfos.categories SET parent_id = NULL WHERE ledger_id = v_lid;
    DELETE FROM pfos.categories WHERE ledger_id = v_lid;
    DELETE FROM pfos.accounts WHERE ledger_id = v_lid;
    DELETE FROM pfos.ledger_members WHERE ledger_id = v_lid;
    DELETE FROM pfos.ledgers WHERE id = v_lid;
  END LOOP;

  -- Case 3: Detach membership only (preserve shared data).
  DELETE FROM pfos.ledger_members WHERE user_id = target_user_id;

  DELETE FROM pfos.sync_mutations WHERE user_id = target_user_id;
  DELETE FROM pfos.devices WHERE user_id = target_user_id;
  DELETE FROM pfos.user_settings WHERE user_id = target_user_id;

  RETURN jsonb_build_object(
    'deleted_ledger_ids', to_jsonb(v_delete_ledgers),
    'detached_ledger_ids', to_jsonb(v_detach_ledgers)
  );
END;
$$;

-- Service-role-only authorization helper called by `receipt-presign` Edge Function to verify
-- membership + receipt existence + storage_path prefix before signing an R2 URL.
CREATE OR REPLACE FUNCTION api.authorize_receipt_access_v1(
  p_user_id uuid,
  p_receipt_id uuid,
  p_action text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_receipt pfos.receipts%ROWTYPE;
  v_role text;
  v_ext text;
  v_expected_prefix text;
BEGIN
  IF session_user NOT IN ('postgres', 'supabase_admin', 'service_role')
     AND pg_catalog.current_setting('role', true) NOT IN ('postgres', 'supabase_admin', 'service_role')
     AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') != 'service_role' THEN
    RAISE EXCEPTION 'Forbidden: service_role required' USING ERRCODE = 'PF205';
  END IF;

  IF p_user_id IS NULL OR p_receipt_id IS NULL OR p_action NOT IN ('put', 'get') THEN
    RAISE EXCEPTION 'Invalid receipt authorization parameters' USING ERRCODE = 'PF140';
  END IF;

  SELECT * INTO v_receipt FROM pfos.receipts WHERE id = p_receipt_id;
  IF NOT FOUND OR v_receipt.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'not_found');
  END IF;

  SELECT lm.role INTO v_role
  FROM pfos.ledger_members lm
  WHERE lm.ledger_id = v_receipt.ledger_id
    AND lm.user_id = p_user_id
    AND lm.status = 'active';

  IF v_role IS NULL THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'not_member');
  END IF;

  IF p_action = 'put' AND v_role NOT IN ('owner', 'editor') THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'insufficient_role');
  END IF;

  v_ext := CASE v_receipt.mime
    WHEN 'image/png' THEN 'png'
    WHEN 'image/webp' THEN 'webp'
    ELSE 'jpg'
  END;
  v_expected_prefix := 'users/' || lower(p_user_id::text) || '/receipts/';

  IF v_receipt.storage_path IS NOT NULL AND left(v_receipt.storage_path, length(v_expected_prefix)) != v_expected_prefix THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'cross_user_storage_path');
  END IF;

  RETURN jsonb_build_object(
    'authorized', true,
    'ledger_id', v_receipt.ledger_id,
    'mime', v_receipt.mime,
    'byte_size', v_receipt.byte_size,
    'content_hash', v_receipt.content_hash,
    'storage_path', COALESCE(
      v_receipt.storage_path,
      v_expected_prefix || lower(v_receipt.id::text) || '.' || v_ext
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION api.authorize_receipt_access_v1(uuid, uuid, text) FROM PUBLIC, anon, authenticated, pfos_sync;
GRANT EXECUTE ON FUNCTION api.authorize_receipt_access_v1(uuid, uuid, text) TO service_role;
