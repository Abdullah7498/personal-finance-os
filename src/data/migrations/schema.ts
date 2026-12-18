/**
 * Versioned local SQLite STRICT schema migrations matching docs/specs/data-model.md.
 * No cloud Supabase migrations are created in M3.
 */
import { listActiveCurrencies } from '@/core/currency';
import type { SqlDriver } from '@/data/db/driver';

export interface LocalMigration {
  readonly version: number;
  readonly name: string;
  readonly checksumInput: string;
  up(driver: SqlDriver): void;
}

const INITIAL_SCHEMA_SQL = `
CREATE TABLE currencies (
  code TEXT PRIMARY KEY CHECK (length(code) = 3),
  numeric_code INTEGER NOT NULL,
  minor_unit INTEGER NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
) STRICT;

CREATE TABLE ledgers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  kind TEXT NOT NULL DEFAULT 'personal' CHECK (kind = 'personal'),
  reporting_currency TEXT NOT NULL REFERENCES currencies(code),
  timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  month_start_day INTEGER NOT NULL DEFAULT 1 CHECK (month_start_day BETWEEN 1 AND 28),
  week_start INTEGER NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 1 AND 7),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  kind TEXT NOT NULL CHECK (kind IN ('cash','bank','mobile_wallet','credit_card','savings','investment','loan','other')),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  institution TEXT CHECK (institution IS NULL OR length(institution) <= 60),
  icon TEXT,
  color TEXT,
  include_in_net_worth INTEGER NOT NULL DEFAULT 1 CHECK (include_in_net_worth IN (0, 1)),
  credit_limit_minor INTEGER CHECK (credit_limit_minor IS NULL OR (credit_limit_minor >= 0 AND credit_limit_minor <= 1000000000000000)),
  sort_key TEXT NOT NULL DEFAULT 'a0',
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  CHECK (credit_limit_minor IS NULL OR kind = 'credit_card')
) STRICT;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  parent_id TEXT REFERENCES categories(id),
  icon TEXT,
  color TEXT,
  slug TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  is_unmodified_seed INTEGER NOT NULL DEFAULT 0 CHECK (is_unmodified_seed IN (0, 1)),
  sort_key TEXT NOT NULL DEFAULT 'a0',
  archived_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  CHECK (parent_id IS NULL OR parent_id != id)
) STRICT;

CREATE TABLE merchants (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  normalized_name TEXT NOT NULL,
  default_category_id TEXT REFERENCES categories(id),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(ledger_id, normalized_name)
) STRICT;

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
  normalized_name TEXT NOT NULL,
  color TEXT,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(ledger_id, normalized_name)
) STRICT;

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  type TEXT NOT NULL CHECK (type IN ('income','expense','refund','transfer','adjustment','opening_balance')),
  status TEXT NOT NULL DEFAULT 'cleared' CHECK (status IN ('cleared','pending','void')),
  occurred_at INTEGER NOT NULL,
  local_date TEXT NOT NULL CHECK (length(local_date) = 10),
  timezone TEXT NOT NULL,
  description TEXT CHECK (description IS NULL OR length(description) <= 140),
  merchant_id TEXT REFERENCES merchants(id),
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','recurring','receipt','import','backup_restore')),
  recurring_occurrence_id TEXT,
  duplicate_of_id TEXT REFERENCES transactions(id),
  duplicate_status TEXT NOT NULL DEFAULT 'none' CHECK (duplicate_status IN ('none','suspected','dismissed')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  CHECK (duplicate_of_id IS NULL OR duplicate_of_id != id)
) STRICT;

CREATE TABLE transaction_lines (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  role TEXT NOT NULL CHECK (role IN ('primary','split','transfer_out','transfer_in')),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  category_id TEXT REFERENCES categories(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor != 0 AND abs(amount_minor) <= 1000000000000000),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  reporting_currency TEXT NOT NULL REFERENCES currencies(code),
  fx_rate TEXT NOT NULL CHECK (length(fx_rate) > 0 AND fx_rate != '0'),
  fx_rate_source TEXT NOT NULL CHECK (fx_rate_source IN ('identity','provider_open_er_api','provider_currency_api','cached','manual','implied_transfer')),
  fx_rate_date TEXT NOT NULL CHECK (length(fx_rate_date) = 10),
  reporting_amount_minor INTEGER NOT NULL CHECK (abs(reporting_amount_minor) <= 1000000000000000),
  memo TEXT CHECK (memo IS NULL OR length(memo) <= 140),
  UNIQUE(transaction_id, position),
  CHECK ((fx_rate_source = 'identity') = (currency_code = reporting_currency AND fx_rate = '1'))
) STRICT;

CREATE TABLE transaction_tags (
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id),
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  PRIMARY KEY (transaction_id, tag_id)
) STRICT;

CREATE TABLE transaction_revisions (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  reason TEXT NOT NULL CHECK (reason IN ('create','edit','void','unvoid','delete','restore','merge','conflict_resolution')),
  snapshot TEXT NOT NULL,
  changed_fields TEXT NOT NULL,
  mutation_id TEXT,
  device_id TEXT,
  actor_user_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  is_provisional INTEGER NOT NULL DEFAULT 1 CHECK (is_provisional IN (0, 1)),
  UNIQUE(transaction_id, revision)
) STRICT;

CREATE TRIGGER trg_transaction_revisions_no_update
BEFORE UPDATE ON transaction_revisions
WHEN OLD.is_provisional = 0
BEGIN
  SELECT RAISE(ABORT, 'Canonical transaction_revisions rows are immutable');
END;

CREATE TRIGGER trg_transaction_revisions_no_delete
BEFORE DELETE ON transaction_revisions
WHEN OLD.is_provisional = 0
BEGIN
  SELECT RAISE(ABORT, 'Canonical transaction_revisions rows cannot be deleted');
END;

CREATE TABLE sync_conflicts (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  base_version INTEGER,
  server_version INTEGER NOT NULL,
  fields TEXT NOT NULL,
  server_snapshot TEXT NOT NULL,
  client_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolution TEXT CHECK (resolution IS NULL OR resolution IN ('kept_server','kept_client','edited')),
  resolved_by TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE TABLE sync_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  mutation_id TEXT NOT NULL UNIQUE,
  parent_mutation_id TEXT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'ledger')),
  scope_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  base_version INTEGER,
  hlc TEXT NOT NULL,
  changed_fields TEXT NOT NULL,
  field_hlcs TEXT NOT NULL DEFAULT '{}',
  data TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_flight','rejected')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  CHECK (parent_mutation_id IS NULL OR parent_mutation_id != mutation_id)
) STRICT;

CREATE TABLE sync_inbox (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'ledger')),
  scope_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  row TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, version)
) STRICT;

CREATE TABLE sync_scopes (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'ledger')),
  scope_id TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  inbox_cursor INTEGER NOT NULL DEFAULT 0,
  last_pull_at INTEGER,
  last_push_at INTEGER,
  status TEXT NOT NULL DEFAULT 'idle',
  PRIMARY KEY (scope_type, scope_id)
) STRICT;

CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
) STRICT;

CREATE TABLE device_prefs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE exchange_rates (
  base TEXT NOT NULL REFERENCES currencies(code),
  quote TEXT NOT NULL REFERENCES currencies(code),
  rate_date TEXT NOT NULL CHECK (length(rate_date) = 10),
  source TEXT NOT NULL,
  rate TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (base, quote, rate_date, source)
) STRICT;

CREATE TABLE account_balance_cache (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  balance_minor INTEGER NOT NULL CHECK (abs(balance_minor) <= 1000000000000000),
  cleared_balance_minor INTEGER NOT NULL CHECK (abs(cleared_balance_minor) <= 1000000000000000),
  computed_through_version INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 1 CHECK (stale IN (0, 1))
) STRICT;

CREATE INDEX idx_accounts_ledger ON accounts(ledger_id);
CREATE INDEX idx_categories_ledger ON categories(ledger_id);
CREATE UNIQUE INDEX idx_categories_ledger_slug ON categories(ledger_id, slug) WHERE slug IS NOT NULL;
CREATE INDEX idx_tx_ledger_date ON transactions(ledger_id, local_date DESC, id);
CREATE INDEX idx_tx_merchant ON transactions(merchant_id);
CREATE UNIQUE INDEX idx_tx_recurring_occ ON transactions(recurring_occurrence_id) WHERE recurring_occurrence_id IS NOT NULL;
CREATE INDEX idx_tx_lines_account ON transaction_lines(account_id);
CREATE INDEX idx_tx_lines_category ON transaction_lines(category_id);
CREATE INDEX idx_tx_lines_tx ON transaction_lines(transaction_id);
CREATE INDEX idx_tx_revisions_tx ON transaction_revisions(transaction_id, revision);
CREATE INDEX idx_sync_outbox_status_seq ON sync_outbox(status, seq);
CREATE INDEX idx_sync_outbox_entity ON sync_outbox(entity, entity_id);
CREATE INDEX idx_sync_conflicts_ledger_status ON sync_conflicts(ledger_id, status);
`;

const USER_SCOPE_AND_TRANSFER_GUARDS_SQL = `
CREATE TABLE profiles (
  user_id TEXT PRIMARY KEY,
  display_name TEXT CHECK (display_name IS NULL OR (length(display_name) BETWEEN 1 AND 80)),
  locale TEXT NOT NULL DEFAULT 'en-PK',
  number_grouping TEXT NOT NULL DEFAULT 'intl' CHECK (number_grouping IN ('intl', 'south_asian')),
  currency_display TEXT NOT NULL DEFAULT 'symbol' CHECK (currency_display IN ('symbol', 'code')),
  default_ledger_id TEXT REFERENCES ledgers(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE TABLE user_settings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(user_id, key)
) STRICT;

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  os_version TEXT CHECK (os_version IS NULL OR length(os_version) <= 40),
  model TEXT CHECK (model IS NULL OR length(model) <= 40),
  app_version TEXT CHECK (app_version IS NULL OR length(app_version) <= 40),
  protocol_version INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL DEFAULT 1,
  display_name TEXT CHECK (display_name IS NULL OR length(display_name) <= 60),
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  last_push_at INTEGER,
  last_pull_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(user_id, id)
) STRICT;

CREATE TABLE ledger_members (
  ledger_id TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner' CHECK (role = 'owner'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  joined_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  extra TEXT,
  PRIMARY KEY (ledger_id, user_id)
) STRICT;

CREATE INDEX idx_user_settings_user ON user_settings(user_id);
CREATE INDEX idx_devices_user ON devices(user_id);
CREATE INDEX idx_ledger_members_user_status ON ledger_members(user_id, status);

CREATE TRIGGER trg_tx_lines_implied_transfer_insert
BEFORE INSERT ON transaction_lines
WHEN NEW.fx_rate_source = 'implied_transfer'
BEGIN
  SELECT CASE
    WHEN (SELECT type FROM transactions WHERE id = NEW.transaction_id) != 'transfer'
    THEN RAISE(ABORT, 'fx_rate_source implied_transfer is only permitted on transfer transactions')
  END;
END;

CREATE TRIGGER trg_tx_lines_implied_transfer_update
BEFORE UPDATE ON transaction_lines
WHEN NEW.fx_rate_source = 'implied_transfer'
BEGIN
  SELECT CASE
    WHEN (SELECT type FROM transactions WHERE id = NEW.transaction_id) != 'transfer'
    THEN RAISE(ABORT, 'fx_rate_source implied_transfer is only permitted on transfer transactions')
  END;
END;

CREATE TRIGGER trg_tx_lines_reporting_currency_identity_insert
BEFORE INSERT ON transaction_lines
WHEN NEW.currency_code = NEW.reporting_currency
  AND (NEW.fx_rate_source != 'identity' OR NEW.fx_rate != '1')
BEGIN
  SELECT RAISE(ABORT, 'Reporting-currency lines must use fx_rate_source identity and fx_rate 1');
END;

CREATE TRIGGER trg_tx_lines_reporting_currency_identity_update
BEFORE UPDATE ON transaction_lines
WHEN NEW.currency_code = NEW.reporting_currency
  AND (NEW.fx_rate_source != 'identity' OR NEW.fx_rate != '1')
BEGIN
  SELECT RAISE(ABORT, 'Reporting-currency lines must use fx_rate_source identity and fx_rate 1');
END;
`;

const BUDGETS_AND_SAVINGS_GOALS_SQL = `
CREATE TABLE budgets (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period IN ('weekly','monthly','yearly')),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  overall_limit_minor INTEGER CHECK (overall_limit_minor IS NULL OR (overall_limit_minor > 0 AND overall_limit_minor <= 1000000000000000)),
  starts_on TEXT NOT NULL CHECK (length(starts_on) = 10),
  ends_on TEXT CHECK (ends_on IS NULL OR length(ends_on) = 10),
  rollover TEXT NOT NULL DEFAULT 'none' CHECK (rollover IN ('none','surplus','surplus_and_deficit')),
  alert_thresholds TEXT NOT NULL DEFAULT '[80,100]',
  sort_key TEXT NOT NULL DEFAULT 'a0',
  archived_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE TABLE budget_items (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  budget_id TEXT NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES categories(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000000000),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(budget_id, category_id)
) STRICT;

CREATE TABLE budget_period_overrides (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  budget_item_id TEXT NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
  period_start TEXT NOT NULL CHECK (length(period_start) = 10),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0 AND amount_minor <= 1000000000000000),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  UNIQUE(budget_item_id, period_start)
) STRICT;

CREATE TABLE savings_goals (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  target_amount_minor INTEGER NOT NULL CHECK (target_amount_minor > 0 AND target_amount_minor <= 1000000000000000),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  target_date TEXT CHECK (target_date IS NULL OR length(target_date) = 10),
  tracking TEXT NOT NULL DEFAULT 'contributions' CHECK (tracking IN ('contributions','linked_account')),
  linked_account_id TEXT REFERENCES accounts(id),
  starting_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (starting_amount_minor >= 0 AND starting_amount_minor <= 1000000000000000),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','achieved','archived')),
  achieved_at INTEGER,
  icon TEXT,
  color TEXT,
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  sort_key TEXT NOT NULL DEFAULT 'a0',
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT,
  CHECK ((tracking = 'linked_account' AND linked_account_id IS NOT NULL) OR (tracking = 'contributions' AND linked_account_id IS NULL))
) STRICT;

CREATE TABLE goal_contributions (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  goal_id TEXT NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor != 0 AND abs(amount_minor) <= 1000000000000000),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  fx_rate_to_goal TEXT NOT NULL DEFAULT '1' CHECK (length(fx_rate_to_goal) > 0 AND fx_rate_to_goal != '0'),
  goal_amount_minor INTEGER NOT NULL CHECK (goal_amount_minor != 0 AND abs(goal_amount_minor) <= 1000000000000000),
  contributed_on TEXT NOT NULL CHECK (length(contributed_on) = 10),
  transaction_id TEXT REFERENCES transactions(id),
  note TEXT CHECK (note IS NULL OR length(note) <= 140),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE INDEX idx_budgets_ledger ON budgets(ledger_id);
CREATE INDEX idx_budget_items_budget ON budget_items(budget_id);
CREATE INDEX idx_budget_overrides_item ON budget_period_overrides(budget_item_id, period_start);
CREATE INDEX idx_savings_goals_ledger ON savings_goals(ledger_id);
CREATE INDEX idx_goal_contributions_goal ON goal_contributions(goal_id, contributed_on DESC);
`;

const RECEIPTS_SQL = `
CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL REFERENCES ledgers(id),
  transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 15000000),
  width INTEGER NOT NULL DEFAULT 0 CHECK (width >= 0),
  height INTEGER NOT NULL DEFAULT 0 CHECK (height >= 0),
  captured_at INTEGER NOT NULL,
  ocr_engine TEXT,
  ocr_status TEXT NOT NULL DEFAULT 'pending' CHECK (ocr_status IN ('pending', 'done', 'failed', 'skipped')),
  ocr_text TEXT CHECK (ocr_text IS NULL OR length(ocr_text) <= 20000),
  parsed TEXT,
  parse_version INTEGER,
  storage_path TEXT,
  local_uri TEXT,
  local_present INTEGER NOT NULL DEFAULT 1 CHECK (local_present IN (0, 1)),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  field_clock TEXT NOT NULL DEFAULT '{}',
  last_mutation_id TEXT,
  origin_device_id TEXT NOT NULL,
  extra TEXT
) STRICT;

CREATE INDEX idx_receipts_ledger ON receipts(ledger_id);
CREATE INDEX idx_receipts_transaction ON receipts(transaction_id) WHERE transaction_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX idx_receipts_ledger_hash ON receipts(ledger_id, content_hash);
`;

export const LOCAL_MIGRATIONS: readonly LocalMigration[] = [
  {
    version: 1,
    name: '0001_initial_schema',
    checksumInput: INITIAL_SCHEMA_SQL,
    up(driver: SqlDriver) {
      driver.exec(INITIAL_SCHEMA_SQL);
    },
  },
  {
    version: 2,
    name: '0002_seed_currencies',
    checksumInput: 'seed_iso_4217_currencies_v1',
    up(driver: SqlDriver) {
      const currencies = listActiveCurrencies();
      for (const c of currencies) {
        driver.run(
          `INSERT OR IGNORE INTO currencies (code, numeric_code, minor_unit, symbol, name, is_active)
           VALUES (?, ?, ?, ?, ?, ?);`,
          [c.code, c.numericCode, c.minorUnit, c.symbol, c.name, c.isActive ? 1 : 0],
        );
      }
    },
  },
  {
    version: 3,
    name: '0003_user_scope_and_transfer_guards',
    checksumInput: USER_SCOPE_AND_TRANSFER_GUARDS_SQL,
    up(driver: SqlDriver) {
      driver.exec(USER_SCOPE_AND_TRANSFER_GUARDS_SQL);
    },
  },
  {
    version: 4,
    name: '0004_budgets_and_savings_goals',
    checksumInput: BUDGETS_AND_SAVINGS_GOALS_SQL,
    up(driver: SqlDriver) {
      driver.exec(BUDGETS_AND_SAVINGS_GOALS_SQL);
    },
  },
  {
    version: 5,
    name: '0005_receipts',
    checksumInput: RECEIPTS_SQL,
    up(driver: SqlDriver) {
      driver.exec(RECEIPTS_SQL);
    },
  },
  {
    version: 6,
    name: '0006_local_reservations',
    checksumInput: 'local_reservations_v1',
    up(driver: SqlDriver) {
      driver.exec(`
        CREATE TABLE reservations (
          id TEXT PRIMARY KEY,
          ledger_id TEXT NOT NULL REFERENCES ledgers(id),
          account_id TEXT NOT NULL REFERENCES accounts(id),
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
          amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
          remind_on TEXT,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX idx_reservations_ledger ON reservations(ledger_id);
      `);
    },
  },
  {
    version: 7,
    name: '0007_sync_reservations',
    checksumInput: 'sync_reservations_v1',
    up(driver: SqlDriver) {
      driver.exec(`
        ALTER TABLE reservations ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE reservations ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE reservations ADD COLUMN deleted_at INTEGER;
      `);
    },
  },
];
