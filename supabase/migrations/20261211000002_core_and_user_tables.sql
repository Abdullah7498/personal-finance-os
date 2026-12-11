-- M4-A Migration 0002: Option A Core & User-Scope Tables, Constraints, Indexes & Triggers.
-- Planning/receipt tables (budgets, goals, recurring, receipts, categorization) deferred to later milestones.
-- Refs: docs/specs/data-model.md §3–9, ADR-0010, ADR-0011, ADR-0012, ADR-0014, ADR-0020.

-- =============================================================================
-- 1. LEDGERS & USER-SCOPE TABLES
-- =============================================================================

CREATE TABLE pfos.ledgers (
  id uuid PRIMARY KEY,
  name text NOT NULL DEFAULT 'Personal' CHECK (length(name) BETWEEN 1 AND 60),
  kind text NOT NULL DEFAULT 'personal' CHECK (kind = 'personal'),
  reporting_currency char(3) NOT NULL DEFAULT 'PKR' REFERENCES pfos.currencies(code),
  timezone text NOT NULL DEFAULT 'Asia/Karachi' CHECK (length(timezone) BETWEEN 1 AND 64),
  month_start_day smallint NOT NULL DEFAULT 1 CHECK (month_start_day BETWEEN 1 AND 28),
  week_start smallint NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 1 AND 7),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL, -- plain uuid, NO FK/cascade to auth.users (ADR-0020)
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pfos.ledger_members (
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'owner' CHECK (role = 'owner'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ledger_id, user_id)
);

CREATE TABLE pfos.profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name text CHECK (display_name IS NULL OR (length(display_name) BETWEEN 1 AND 80)),
  locale text NOT NULL DEFAULT 'en-PK' CHECK (length(locale) BETWEEN 2 AND 35),
  number_grouping text NOT NULL DEFAULT 'intl' CHECK (number_grouping IN ('intl', 'south_asian')),
  currency_display text NOT NULL DEFAULT 'symbol' CHECK (currency_display IN ('symbol', 'code')),
  default_ledger_id uuid REFERENCES pfos.ledgers(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pfos.user_settings (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 80),
  value jsonb NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, key)
);

CREATE TABLE pfos.devices (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('android', 'ios')),
  os_version text CHECK (os_version IS NULL OR length(os_version) <= 40),
  model text CHECK (model IS NULL OR length(model) <= 40),
  app_version text CHECK (app_version IS NULL OR length(app_version) <= 40),
  protocol_version smallint NOT NULL DEFAULT 1 CHECK (protocol_version >= 1),
  schema_version smallint NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  display_name text CHECK (display_name IS NULL OR length(display_name) <= 60),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  last_push_at timestamptz,
  last_pull_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, id)
);

-- =============================================================================
-- 2. LEDGER-SCOPED CORE FINANCIAL TABLES
-- =============================================================================

CREATE TABLE pfos.accounts (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  kind text NOT NULL CHECK (kind IN ('cash','bank','mobile_wallet','credit_card','savings','investment','loan','other')),
  currency_code char(3) NOT NULL REFERENCES pfos.currencies(code),
  institution text CHECK (institution IS NULL OR length(institution) <= 60),
  icon text CHECK (icon IS NULL OR length(icon) <= 60),
  color text CHECK (color IS NULL OR length(color) <= 60),
  include_in_net_worth boolean NOT NULL DEFAULT true,
  credit_limit_minor bigint CHECK (credit_limit_minor IS NULL OR (credit_limit_minor >= 0 AND credit_limit_minor <= 1000000000000000)),
  sort_key text NOT NULL DEFAULT 'a0' CHECK (length(sort_key) BETWEEN 1 AND 40),
  notes text CHECK (notes IS NULL OR length(notes) <= 500),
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
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (credit_limit_minor IS NULL OR kind = 'credit_card')
);

CREATE TABLE pfos.categories (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  parent_id uuid REFERENCES pfos.categories(id),
  icon text CHECK (icon IS NULL OR length(icon) <= 60),
  color text CHECK (color IS NULL OR length(color) <= 60),
  slug text CHECK (slug IS NULL OR length(slug) <= 60),
  is_system boolean NOT NULL DEFAULT false,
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
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS NULL OR parent_id != id)
);

CREATE TABLE pfos.merchants (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  normalized_name text NOT NULL CHECK (length(normalized_name) BETWEEN 1 AND 80),
  default_category_id uuid REFERENCES pfos.categories(id),
  archived_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ledger_id, normalized_name)
);

CREATE TABLE pfos.tags (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
  normalized_name text NOT NULL CHECK (length(normalized_name) BETWEEN 1 AND 30),
  color text CHECK (color IS NULL OR length(color) <= 60),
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
  UNIQUE (ledger_id, normalized_name)
);

CREATE TABLE pfos.transactions (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  type text NOT NULL CHECK (type IN ('income','expense','refund','transfer','adjustment','opening_balance')),
  status text NOT NULL DEFAULT 'cleared' CHECK (status IN ('cleared','pending','void')),
  occurred_at timestamptz NOT NULL,
  local_date date NOT NULL,
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  description text CHECK (description IS NULL OR length(description) <= 140),
  merchant_id uuid REFERENCES pfos.merchants(id),
  notes text CHECK (notes IS NULL OR length(notes) <= 2000),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','recurring','receipt','import','backup_restore')),
  recurring_occurrence_id uuid,
  duplicate_of_id uuid REFERENCES pfos.transactions(id),
  duplicate_status text NOT NULL DEFAULT 'none' CHECK (duplicate_status IN ('none','suspected','dismissed')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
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
  CHECK (duplicate_of_id IS NULL OR duplicate_of_id != id)
);

CREATE TABLE pfos.transaction_lines (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  transaction_id uuid NOT NULL REFERENCES pfos.transactions(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position >= 0 AND position < 50),
  role text NOT NULL CHECK (role IN ('primary','split','transfer_out','transfer_in')),
  account_id uuid NOT NULL REFERENCES pfos.accounts(id),
  category_id uuid REFERENCES pfos.categories(id),
  amount_minor bigint NOT NULL CHECK (amount_minor != 0 AND abs(amount_minor) <= 1000000000000000),
  currency_code char(3) NOT NULL REFERENCES pfos.currencies(code),
  reporting_currency char(3) NOT NULL REFERENCES pfos.currencies(code),
  fx_rate numeric(24,12) NOT NULL CHECK (fx_rate > 0),
  fx_rate_source text NOT NULL CHECK (fx_rate_source IN ('identity','provider_open_er_api','provider_currency_api','cached','manual','implied_transfer')),
  fx_rate_date date NOT NULL,
  reporting_amount_minor bigint NOT NULL CHECK (abs(reporting_amount_minor) <= 1000000000000000),
  memo text CHECK (memo IS NULL OR length(memo) <= 140),
  UNIQUE (transaction_id, position),
  CHECK (
    (fx_rate_source = 'identity' AND currency_code = reporting_currency AND fx_rate = 1)
    OR (fx_rate_source != 'identity' AND currency_code != reporting_currency)
  )
);

CREATE TABLE pfos.transaction_tags (
  transaction_id uuid NOT NULL REFERENCES pfos.transactions(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES pfos.tags(id),
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  PRIMARY KEY (transaction_id, tag_id)
);

CREATE TABLE pfos.transaction_revisions (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  transaction_id uuid NOT NULL REFERENCES pfos.transactions(id), -- NOT cascading; outlives soft-deleted tx
  revision integer NOT NULL CHECK (revision >= 1),
  reason text NOT NULL CHECK (reason IN ('create','edit','void','unvoid','delete','restore','merge','conflict_resolution')),
  snapshot jsonb NOT NULL,
  changed_fields text[] NOT NULL,
  mutation_id uuid,
  device_id uuid,
  actor_user_id uuid NOT NULL, -- plain uuid, NO FK/cascade to auth.users (ADR-0020)
  hlc text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 0,
  UNIQUE (transaction_id, revision)
);

CREATE TABLE pfos.sync_conflicts (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  entity text NOT NULL CHECK (length(entity) BETWEEN 1 AND 40),
  entity_id uuid NOT NULL,
  mutation_id uuid NOT NULL,
  device_id uuid NOT NULL,
  actor_user_id uuid NOT NULL, -- plain uuid, NO FK/cascade to auth.users
  base_version bigint,
  server_version bigint NOT NULL,
  fields text[] NOT NULL,
  server_snapshot jsonb NOT NULL,
  client_snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolution text CHECK (resolution IS NULL OR resolution IN ('kept_server','kept_client','edited')),
  resolved_by uuid, -- plain uuid, NO FK/cascade to auth.users
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 3. SERVER-ONLY IDEMPOTENCY LEDGER
-- =============================================================================

CREATE TABLE pfos.sync_mutations (
  mutation_id uuid PRIMARY KEY,
  user_id uuid NOT NULL, -- plain uuid; purged explicitly on account deletion
  device_id uuid NOT NULL,
  scope_type text NOT NULL CHECK (scope_type IN ('user', 'ledger')),
  scope_id uuid NOT NULL,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('applied','merged','duplicate','conflict','rejected')),
  result_version bigint,
  conflict_id uuid,
  error_code text,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 4. INDEXES (data-model.md §9)
-- =============================================================================

CREATE INDEX idx_profiles_user_version ON pfos.profiles (user_id, version);
CREATE INDEX idx_user_settings_user_version ON pfos.user_settings (user_id, version);
CREATE INDEX idx_devices_user_version ON pfos.devices (user_id, version);
CREATE INDEX idx_ledger_members_user_status ON pfos.ledger_members (user_id, status);
CREATE INDEX idx_ledger_members_user_version ON pfos.ledger_members (user_id, version);

CREATE INDEX idx_ledgers_id_version ON pfos.ledgers (id, version);
CREATE INDEX idx_accounts_ledger_version ON pfos.accounts (ledger_id, version);
CREATE INDEX idx_categories_ledger_version ON pfos.categories (ledger_id, version);
CREATE UNIQUE INDEX idx_categories_ledger_slug ON pfos.categories (ledger_id, slug) WHERE slug IS NOT NULL;
CREATE INDEX idx_merchants_ledger_version ON pfos.merchants (ledger_id, version);
CREATE INDEX idx_tags_ledger_version ON pfos.tags (ledger_id, version);
CREATE INDEX idx_transactions_ledger_version ON pfos.transactions (ledger_id, version);
CREATE INDEX idx_transactions_ledger_date ON pfos.transactions (ledger_id, local_date);
CREATE UNIQUE INDEX idx_transactions_recurring_occ ON pfos.transactions (recurring_occurrence_id) WHERE recurring_occurrence_id IS NOT NULL;
CREATE INDEX idx_transaction_lines_tx ON pfos.transaction_lines (transaction_id);
CREATE INDEX idx_transaction_lines_account ON pfos.transaction_lines (account_id);
CREATE INDEX idx_transaction_revisions_ledger_version ON pfos.transaction_revisions (ledger_id, version);
CREATE INDEX idx_sync_conflicts_ledger_status ON pfos.sync_conflicts (ledger_id, status);
CREATE INDEX idx_sync_conflicts_ledger_version ON pfos.sync_conflicts (ledger_id, version);
CREATE INDEX idx_sync_mutations_received_at ON pfos.sync_mutations (received_at);
CREATE INDEX idx_sync_mutations_scope ON pfos.sync_mutations (scope_type, scope_id);

-- =============================================================================
-- 5. SAFETY TRIGGERS (ADVISORY-LOCK VERSIONING, IMMUTABLE REVISIONS, FX PARITY)
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.trg_assign_user_scope_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pfos
AS $$
BEGIN
  PERFORM pfos.assert_scope_lock_held('user', NEW.user_id);
  NEW.version := nextval('pfos.sync_version_seq');
  NEW.server_updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION pfos.trg_assign_ledger_scope_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_ledger_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'ledgers' THEN
    v_ledger_id := NEW.id;
  ELSE
    v_ledger_id := NEW.ledger_id;
  END IF;

  PERFORM pfos.assert_scope_lock_held('ledger', v_ledger_id);
  NEW.version := nextval('pfos.sync_version_seq');
  IF TG_TABLE_NAME != 'transaction_revisions' THEN
    NEW.server_updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION pfos.trg_block_revision_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  -- Explicit sole-owner account deletion purge sets a transaction-local GUC inside
  -- service_role-only pfos.execute_account_deletion. All other UPDATE/DELETE attempts fail closed.
  IF TG_OP = 'DELETE'
     AND pg_catalog.current_setting('pfos.allow_account_deletion_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'pfos.transaction_revisions rows are immutable and cannot be %d', lower(TG_OP)
    USING ERRCODE = 'PF203';
END;
$$;

CREATE OR REPLACE FUNCTION pfos.trg_guard_implied_transfer_line()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_tx_type text;
BEGIN
  IF NEW.fx_rate_source = 'implied_transfer' THEN
    SELECT type INTO v_tx_type FROM pfos.transactions WHERE id = NEW.transaction_id;
    IF v_tx_type IS DISTINCT FROM 'transfer' THEN
      RAISE EXCEPTION 'fx_rate_source implied_transfer is only permitted on cross-currency transfers'
        USING ERRCODE = 'PF201';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- User-scope version triggers
CREATE TRIGGER trg_profiles_version BEFORE INSERT OR UPDATE ON pfos.profiles
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_user_scope_version();
CREATE TRIGGER trg_user_settings_version BEFORE INSERT OR UPDATE ON pfos.user_settings
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_user_scope_version();
CREATE TRIGGER trg_devices_version BEFORE INSERT OR UPDATE ON pfos.devices
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_user_scope_version();
CREATE TRIGGER trg_ledger_members_version BEFORE INSERT OR UPDATE ON pfos.ledger_members
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_user_scope_version();

-- Ledger-scope version triggers
CREATE TRIGGER trg_ledgers_version BEFORE INSERT OR UPDATE ON pfos.ledgers
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_accounts_version BEFORE INSERT OR UPDATE ON pfos.accounts
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_categories_version BEFORE INSERT OR UPDATE ON pfos.categories
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_merchants_version BEFORE INSERT OR UPDATE ON pfos.merchants
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_tags_version BEFORE INSERT OR UPDATE ON pfos.tags
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_transactions_version BEFORE INSERT OR UPDATE ON pfos.transactions
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_transaction_revisions_version BEFORE INSERT ON pfos.transaction_revisions
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
CREATE TRIGGER trg_sync_conflicts_version BEFORE INSERT OR UPDATE ON pfos.sync_conflicts
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();

-- Immutable revisions trigger
CREATE TRIGGER trg_transaction_revisions_immutable
  BEFORE UPDATE OR DELETE ON pfos.transaction_revisions
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_block_revision_mutation();

-- Cross-currency implied_transfer guard trigger
CREATE TRIGGER trg_transaction_lines_implied_transfer
  BEFORE INSERT OR UPDATE ON pfos.transaction_lines
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_guard_implied_transfer_line();
