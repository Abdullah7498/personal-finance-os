# Data Model Specification

| | |
|---|---|
| **Status** | Finalized (Stage 2). Source of truth for M3/M4 migrations |
| **Owners** | Architecture |
| **Related** | [sync-protocol.md](sync-protocol.md) · [architecture-decisions.md](architecture-decisions.md) · [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) · [security-model.md](security-model.md) · [design-tokens.md](design-tokens.md) |

> [!NOTE]
> This document is a **specification**, not a migration. Column types are normative, but SQL DDL will only be written in the implementation stage, after approval.

---

## 1. Scope model

Every row belongs to exactly one **scope**. Scopes drive ownership, RLS, sync cursors and write serialisation.

| Scope | Key | Contains | Why |
|---|---|---|---|
| **User** | `user_id` | `profiles`, `user_settings`, `devices`, own `ledger_members` rows | Personal preferences and devices are never shared, even when ledgers become shareable |
| **Ledger** | `ledger_id` | All financial and planning data | **ADR-0012:** V1 has exactly one personal ledger per user. Future sharing = adding members, not re-keying data |
| **Reference** | none | `currencies` | Global, read-only |
| **Server-only** | n/a | `sync_mutations`, `app_config` | Never replicated to devices |
| **Local-only** | n/a | Outbox, inbox, caches, rate cache, device prefs | Never leave the device |

```mermaid
erDiagram
    AUTH_USERS ||--|| PROFILES : has
    AUTH_USERS ||--o{ USER_SETTINGS : configures
    AUTH_USERS ||--o{ DEVICES : registers
    AUTH_USERS ||--o{ LEDGER_MEMBERS : joins
    LEDGERS ||--|{ LEDGER_MEMBERS : grants
    LEDGERS ||--o{ ACCOUNTS : contains
    LEDGERS ||--o{ CATEGORIES : contains
    LEDGERS ||--o{ TRANSACTIONS : contains
    LEDGERS ||--o{ BUDGETS : contains
    LEDGERS ||--o{ SAVINGS_GOALS : contains
    LEDGERS ||--o{ RECURRING_RULES : contains
    LEDGERS ||--o{ RECEIPTS : contains
    LEDGERS ||--o{ SYNC_CONFLICTS : records
```

### 1.1 Ledger-scope entity relationships

```mermaid
erDiagram
    CURRENCIES ||--o{ ACCOUNTS : denominates
    CATEGORIES |o--o{ CATEGORIES : parent_of
    TRANSACTIONS ||--|{ TRANSACTION_LINES : contains
    ACCOUNTS ||--o{ TRANSACTION_LINES : posts_to
    CATEGORIES |o--o{ TRANSACTION_LINES : classifies
    TRANSACTIONS ||--o{ TRANSACTION_REVISIONS : history
    TRANSACTIONS ||--o{ TRANSACTION_TAGS : labelled
    TAGS ||--o{ TRANSACTION_TAGS : labels
    MERCHANTS |o--o{ TRANSACTIONS : payee
    CATEGORIES |o--o{ MERCHANTS : default_for
    TRANSACTIONS |o--o{ RECEIPTS : evidenced_by
    RECURRING_RULES ||--o{ RECURRING_OCCURRENCES : schedules
    RECURRING_OCCURRENCES |o--o| TRANSACTIONS : materializes
    BUDGETS ||--o{ BUDGET_ITEMS : allocates
    CATEGORIES ||--o{ BUDGET_ITEMS : limited_by
    BUDGET_ITEMS ||--o{ BUDGET_PERIOD_OVERRIDES : adjusted_by
    SAVINGS_GOALS ||--o{ GOAL_CONTRIBUTIONS : funded_by
    ACCOUNTS |o--o{ SAVINGS_GOALS : tracks
    GOAL_CONTRIBUTIONS |o--o| TRANSACTIONS : references
    CATEGORIES |o--o{ CATEGORIZATION_RULES : assigned_by
```

---

## 2. Type mapping

| Logical type | Postgres | SQLite (STRICT) | TypeScript (domain) | Wire (sync JSON) |
|---|---|---|---|---|
| Identifier | `uuid` | `TEXT` (lowercase, 36 chars) | `Uuid` (branded string) | string |
| Money (minor units) | `bigint` | `INTEGER` | `bigint` | **string** of digits with optional `-` |
| FX rate | `numeric(24,12)` | `TEXT` | `FxRate` (mantissa `bigint` + scale) | string matching `^\d{1,12}(\.\d{1,12})?$` |
| Instant | `timestamptz` | `INTEGER` (epoch ms, UTC) | `Instant` | ISO-8601 UTC with ms, `Z` suffix |
| Calendar date | `date` | `TEXT` `YYYY-MM-DD` | `LocalDate` | `YYYY-MM-DD` |
| Time of day | `time` | `TEXT` `HH:MM` | `LocalTime` | `HH:MM` |
| Currency code | `char(3)` | `TEXT` (CHECK length 3) | `CurrencyCode` | string |
| Enum | `text` + CHECK | `TEXT` + CHECK | string-literal union | string |
| Boolean | `boolean` | `INTEGER` 0/1 | `boolean` | boolean |
| JSON | `jsonb` | `TEXT` (JSON) | typed object (zod-validated) | object |
| Small int array | `smallint[]` | `TEXT` (JSON array) | `number[]` | array |
| HLC | `text` | `TEXT` | `Hlc` (branded string) | string |

**Rules**
- Enums are `text` + CHECK, never Postgres `ENUM` types, because adding a value must be a cheap additive migration.
- Every money column has `CHECK (abs(col) <= 1000000000000000)` (10^15) on **both** databases.
- SQLite tables are declared `STRICT`. Local CHECK constraints mirror server CHECKs wherever SQLite supports them.

---

## 3. Common columns

### 3.1 Ledger-scoped synced entities ("base columns", abbreviated **[B]** below)

| Column | PG type | Null | Set by | Rule |
|---|---|---|---|---|
| `id` | uuid | no | client | PK. UUIDv7, or deterministic UUIDv5 where stated (§8) |
| `ledger_id` | uuid | no | client | FK → `ledgers.id`. **Immutable** after insert |
| `created_at` | timestamptz | no | client | Informational. Never used for ordering |
| `updated_at` | timestamptz | no | client | Informational |
| `created_by` | uuid | no | **server** | `auth.uid()` at insert. Immutable. **Plain `uuid` (no FK / no cascade to `auth.users`)** so deleting one member never cascades another owner's data |
| `updated_by` | uuid | no | **server** | `auth.uid()` at each write. **Plain `uuid` (no FK / no cascade to `auth.users`)** |
| `version` | bigint | no | **server** | From `sync_version_seq`. Pull cursor + optimistic-concurrency base |
| `field_clock` | jsonb | no | **server** | `{ "<field>": { "v": <version>, "h": "<hlc>" } }`. Drives merges (sync-protocol §8) |
| `last_mutation_id` | uuid | no | server | Self-replay detection |
| `origin_device_id` | uuid | no | client (validated) | Device that produced the last applied write |
| `server_updated_at` | timestamptz | no | server | `now()` at write. Server-only (not sent to clients) |
| `deleted_at` | timestamptz | yes | client | **Only on entities whose tombstone policy permits it** (see each table) |

### 3.2 User-scoped synced entities ("user base", **[U]**)

Same as **[B]**, but `user_id uuid not null` (FK → `auth.users.id ON DELETE CASCADE`, immutable) replaces `ledger_id`. `created_by`/`updated_by` are omitted (always the user).

### 3.3 Local mirror columns

Local copies of synced tables hold the same columns, minus `server_updated_at`, plus an optional **`extra`** (`TEXT` JSON, nullable) column to preserve unknown fields pulled from newer server schemas without data loss ([sync-protocol.md](sync-protocol.md) §7.1, §15). Entity-specific local-only columns are listed per table and marked **(local)**.

---

## 4. Enumerations

| Enum | Values |
|---|---|
| `account_kind` | `cash`, `bank`, `mobile_wallet`, `credit_card`, `savings`, `investment`, `loan`, `other` |
| `account_class` (derived from kind) | asset: `cash`, `bank`, `mobile_wallet`, `savings`, `investment`, `other`; liability: `credit_card`, `loan` |
| `category_kind` | `income`, `expense` |
| `transaction_type` | `income`, `expense`, `refund`, `transfer`, `adjustment`, `opening_balance` |
| `transaction_status` | `cleared`, `pending`, `void` |
| `transaction_source` | `manual`, `recurring`, `receipt`, `import`, `backup_restore` |
| `line_role` | `primary`, `split`, `transfer_out`, `transfer_in` |
| `fx_rate_source` | `identity`, `provider_open_er_api`, `provider_currency_api`, `cached`, `manual`, `implied_transfer` |
| `duplicate_status` | `none`, `suspected`, `dismissed` |
| `revision_reason` | `create`, `edit`, `void`, `unvoid`, `delete`, `restore`, `merge`, `conflict_resolution` |
| `budget_period` | `weekly`, `monthly`, `yearly` |
| `budget_rollover` | `none`, `surplus`, `surplus_and_deficit` |
| `goal_tracking` | `contributions`, `linked_account` |
| `goal_status` | `active`, `paused`, `achieved`, `archived` |
| `recurrence_frequency` | `daily`, `weekly`, `monthly`, `yearly` |
| `month_day_policy` | `clamp_to_last`, `skip` |
| `recurring_mode` | `auto_post`, `remind` |
| `occurrence_status` | `pending`, `posted`, `skipped` |
| `ocr_status` | `pending`, `done`, `failed`, `skipped` |
| `rule_match_field` | `description`, `merchant`, `ocr_text` |
| `rule_match_type` | `contains`, `equals`, `starts_with`, `regex` |
| `rule_origin` | `user`, `learned` |
| `ledger_kind` | `personal` (V1 only), reserved: `shared` |
| `member_role` | `owner` (V1 only), reserved: `editor`, `viewer` |
| `member_status` | `active`, `removed` |
| `conflict_status` | `open`, `resolved`, `dismissed` |
| `conflict_resolution` | `kept_server`, `kept_client`, `edited` |
| `platform` | `android`, `ios` |

---

## 5. Table specifications

Notation: **[B]** = ledger base columns (§3.1), **[U]** = user base columns (§3.2). "Tombstone" states whether `deleted_at` exists. "Merge" names the sync conflict class (sync-protocol §8).

### 5.1 User scope

#### `profiles` [U]
One row per auth user, created by the `api.register_device_v1` / `api.claim_ledger_v1` bootstrap (sync-protocol §11).

| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `user_id` | uuid | no | | PK (no separate `id`) |
| `display_name` | text | yes | | 1–80 chars |
| `locale` | text | no | `'en-PK'` | BCP-47 |
| `number_grouping` | text | no | `'intl'` | `intl` (1,234,567) or `south_asian` (12,34,567) |
| `currency_display` | text | no | `'symbol'` | `symbol` ("Rs") or `code` ("PKR") |
| `default_ledger_id` | uuid | yes | | FK → `ledgers.id` |

Tombstone: no. Merge: `lww`.

#### `user_settings` [U]
Synced per-user preferences as key/value.

| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("user_setting:{user_id}:{key}")` |
| `key` | text | no | From the settings catalogue below. UNIQUE(`user_id`,`key`) |
| `value` | jsonb | no | Validated per key by a zod schema on the client and a CHECK of `jsonb_typeof` on the server |

Catalogue (V1): `notifications.budget_alerts` (bool), `notifications.bill_reminders` (bool), `notifications.weekly_summary` (bool + weekday + time), `notifications.goal_milestones` (bool), `notifications.low_balance` (map account_id → threshold minor string), `categorization.auto_apply_threshold` (0.50–0.99), `privacy.hide_amounts_default` (bool), `ui.default_account_id` (uuid).
Tombstone: yes. Merge: `lww`.

> [!NOTE]
> Device-bound settings (app lock, biometrics, screenshot blocking, per-device notification enablement, widget privacy) are **local-only** (`device_prefs`, §6). They must not follow the user to other devices.

#### `devices` [U]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | Generated once **per local DB identity** (UUIDv7), stored in that identity's `sync_state` (never shared across users on the same phone; prevents PK collisions and cross-account correlation). `UNIQUE(user_id, id)` |
| `platform` | text | no | `platform` enum |
| `os_version`, `model`, `app_version` | text | yes | ≤ 40 chars each |
| `protocol_version`, `schema_version` | smallint | no | Updated on each sync call |
| `display_name` | text | yes | User-editable (`lww`) |
| `first_seen_at`, `last_seen_at`, `last_push_at`, `last_pull_at` | timestamptz | yes | **Server-maintained** |
| `revoked_at` | timestamptz | yes | Set via "Sign out this device remotely". Server rejects revoked devices (sync-protocol §13) |

Tombstone: no. Merge: `server_managed` (only `display_name` and `revoked_at` client-writable, `lww`).

### 5.2 Ledger and membership

#### `ledgers`
Base columns as **[B]**, except `ledger_id` is omitted (the row's own `id` is its scope).

| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `name` | text | no | `'Personal'` | 1–60 chars |
| `kind` | text | no | `'personal'` | V1 CHECK `kind = 'personal'` |
| `reporting_currency` | char(3) | no | `'PKR'` | FK → `currencies.code`. Changing it affects **new snapshots only** — historical lines are never rewritten; re-reporting uses cached historical FX rates (ADR-0009, [architecture-decisions.md](architecture-decisions.md)) |
| `timezone` | text | no | `'Asia/Karachi'` | IANA. Default for new transactions and period boundaries |
| `month_start_day` | smallint | no | `1` | 1–28 (salary-cycle months) |
| `week_start` | smallint | no | `1` | ISO weekday 1 (Mon) – 7 (Sun) |

Tombstone: no (V1 has no ledger deletion apart from account deletion). Merge: `lww`.

#### `ledger_members`
| Column | Type | Null | Rule |
|---|---|---|---|
| `ledger_id` | uuid | no | PK part, FK → `ledgers.id` ON DELETE CASCADE |
| `user_id` | uuid | no | PK part, FK → `auth.users.id` ON DELETE CASCADE |
| `role` | text | no | V1 CHECK `role = 'owner'` |
| `status` | text | no | `member_status` |
| `joined_at` | timestamptz | no | |
| `version`, `field_clock`, `last_mutation_id` | as [B] | | Synced to the member in **user scope** |

Tombstone: no. Merge: `server_managed` (read-only for clients in V1). Written only by `api.claim_ledger_v1`.

### 5.3 Reference data

#### `currencies`
| Column | Type | Rule |
|---|---|---|
| `code` | char(3) | PK, ISO 4217 alpha |
| `numeric_code` | smallint | ISO 4217 numeric |
| `minor_unit` | smallint | 0–4 (PKR = 2, JPY = 0, KWD = 3) |
| `symbol` | text | Display symbol, e.g. `Rs`, `$`, `€` |
| `name` | text | English name |
| `is_active` | boolean | Inactive codes stay valid for historical rows but aren't offered for new accounts |

Bundled in the app and seeded on the server. Not part of the sync stream (it changes only with app releases). Read-only for everyone except migrations.

### 5.4 Ledger core

#### `accounts` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `name` | text | no | | 1–60 |
| `kind` | text | no | | `account_kind` |
| `currency_code` | char(3) | no | | FK → `currencies`. **Immutable once any non-deleted line references the account** (validated in push) |
| `institution` | text | yes | | ≤ 60 (e.g. "Meezan Bank", "JazzCash") |
| `icon` | text | yes | | Icon token name |
| `color` | text | yes | | **Token name** (e.g. `chart.teal`), never a hex value |
| `include_in_net_worth` | boolean | no | `true` | |
| `credit_limit_minor` | bigint | yes | | ≥ 0. Only when `kind = 'credit_card'` |
| `sort_key` | text | no | | Fractional-index string (reordering without rewriting siblings) |
| `notes` | text | yes | | ≤ 500 |
| `archived_at` | timestamptz | yes | | Archived accounts are hidden from pickers but stay in history and totals |

Tombstone: **only if no line references it** (otherwise archive). Merge: `lww` (+ `immutable_after_use` on `currency_code`).
Opening balance is **not** a column. It is an `opening_balance` transaction (ADR-0011, ADR-0014).

#### `categories` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `name` | text | no | 1–40 |
| `kind` | text | no | `category_kind`. Immutable once referenced |
| `parent_id` | uuid | yes | FK → `categories.id`, same ledger, same `kind`. The parent must itself have `parent_id IS NULL` (max depth 2) |
| `icon`, `color` | text | yes | Token names |
| `slug` | text | yes | Stable key for system defaults (e.g. `food.groceries`) |
| `is_system` | boolean | no | Default categories seeded at ledger creation |
| `sort_key` | text | no | Fractional index |
| `archived_at` | timestamptz | yes | |
| `is_unmodified_seed` | — | — | **(local)** `INTEGER` 0/1. Set to `1` when seeded locally; cleared to `0` on any user edit. Unmodified local seeds are dropped during `L_local → L_cloud` merge so newer local clocks never overwrite customized cloud categories ([sync-protocol.md](sync-protocol.md) §11.3) |

IDs of default categories are **deterministic** (§8). Tombstone: only if unreferenced (lines, budgets, rules, merchants). Merge: `lww`.

#### `merchants` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("merchant:{ledger_id}:{normalized_name}")` |
| `name` | text | no | Display name, 1–80 |
| `normalized_name` | text | no | Lowercase, Unicode NFKC, trimmed, punctuation stripped, internal whitespace collapsed. UNIQUE(`ledger_id`,`normalized_name`) |
| `default_category_id` | uuid | yes | FK → `categories` |
| `archived_at` | timestamptz | yes | |

Tombstone: no (archive). Merge: `lww`.

#### `tags` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("tag:{ledger_id}:{normalized_name}")` |
| `name` | text | no | 1–30 |
| `normalized_name` | text | no | Lowercase, trimmed, internal whitespace collapsed. UNIQUE(`ledger_id`,`normalized_name`) |
| `color` | text | yes | Token name |

Tombstone: yes (**delete-wins**). A deleted tag is hidden from transactions. The transaction rows themselves aren't rewritten. Merge: `lww`.

### 5.5 Transactions (one sync aggregate = header + lines + tag links)

#### `transactions` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `type` | text | no | | `transaction_type` |
| `status` | text | no | `'cleared'` | `transaction_status` |
| `occurred_at` | timestamptz | no | | Instant of the event |
| `local_date` | date | no | | Calendar date **as experienced by the user** in `timezone`. All period grouping uses this |
| `timezone` | text | no | | IANA zone used to derive `local_date` |
| `description` | text | yes | | ≤ 140 |
| `merchant_id` | uuid | yes | | FK → `merchants` |
| `notes` | text | yes | | ≤ 2000 |
| `source` | text | no | `'manual'` | `transaction_source` |
| `recurring_occurrence_id` | uuid | yes | | FK → `recurring_occurrences`. UNIQUE when not null |
| `duplicate_of_id` | uuid | yes | | FK → `transactions`. Set by the duplicate detector |
| `duplicate_status` | text | no | `'none'` | `duplicate_status` |
| `revision` | integer | no | | **Server-assigned** canonical revision number (1 = create) |

Tombstone: yes. Delete is a **protected** change (conflict-checked, recorded as revision `delete`, restorable).
Merge class: `financial` (sync-protocol §8.3).

#### `transaction_lines`
Synced **only inside** the transaction aggregate. No own `version`/`field_clock`. Lines are replaced as a set when the aggregate's `lines.money` or `lines.categories` field changes.

| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | PK, UUIDv7 (stable across edits so revisions can diff) |
| `ledger_id` | uuid | no | = parent's `ledger_id` |
| `transaction_id` | uuid | no | FK → `transactions.id` ON DELETE CASCADE |
| `position` | smallint | no | 0-based display order. UNIQUE(`transaction_id`,`position`) |
| `role` | text | no | `line_role` |
| `account_id` | uuid | no | FK → `accounts` |
| `category_id` | uuid | yes | FK → `categories`. **Must be NULL** for transfer, adjustment and opening-balance lines |
| `amount_minor` | bigint | no | ≠ 0. Signed: negative = money leaves the account |
| `currency_code` | char(3) | no | **Must equal** the account's `currency_code` |
| `reporting_currency` | char(3) | no | Ledger reporting currency at the time of the snapshot |
| `fx_rate` | numeric(24,12) | no | > 0. 1 unit of `currency_code` = `fx_rate` units of `reporting_currency` |
| `fx_rate_source` | text | no | `fx_rate_source` |
| `fx_rate_date` | date | no | Date the rate applies to |
| `reporting_amount_minor` | bigint | no | `round_half_even(amount_minor × fx_rate × 10^(e_rep − e_line))`. **Server recomputes and rejects any mismatch** |
| `memo` | text | yes | ≤ 140 (per-split note) |

CHECKs: `fx_rate_source = 'identity'` ⇔ (`currency_code = reporting_currency` AND `fx_rate = 1`). `fx_rate_source = 'implied_transfer'` is permitted **only** on non-reporting legs of cross-currency `transfer` transactions (forbidden on non-transfer transactions and same-currency transfers).

#### `transaction_tags`
| Column | Type | Rule |
|---|---|---|
| `transaction_id` | uuid | PK part, FK ON DELETE CASCADE |
| `tag_id` | uuid | PK part, FK → `tags` |
| `ledger_id` | uuid | = parent's |

Synced inside the aggregate as `tag_ids: uuid[]` (field `tag_ids`, merge `lww`).

#### Aggregate invariants (validated by the domain layer locally **and** by the push RPC)

| `type` | Lines | Sign | Category | Other |
|---|---|---|---|---|
| `income` | ≥ 1, all `primary`/`split` | all > 0 | required, `kind = income` | All lines same account |
| `expense` | ≥ 1, all `primary`/`split` | all < 0 | required, `kind = expense` | All lines same account |
| `refund` | ≥ 1, all `primary`/`split` | all > 0 | required, `kind = expense` | Reduces spending in that category |
| `transfer` | exactly 2: one `transfer_out`, one `transfer_in` | out < 0, in > 0 | NULL | Different accounts. If same currency, `out + in = 0` and neither leg may use `implied_transfer`. If different currencies, any leg with `currency_code = reporting_currency` **must** use `fx_rate_source = 'identity'` (`fx_rate = 1`), while any leg with `currency_code != reporting_currency` may use `implied_transfer` (or a market/cached/manual rate); both legs' `reporting_amount_minor` are verified via half-even rounding |
| `adjustment` | exactly 1 `primary` | ≠ 0 | NULL | Reconciliation only |
| `opening_balance` | exactly 1 `primary` | ≠ 0 | NULL | At most one non-deleted per account |

`status = 'void'` keeps lines intact but excludes the transaction from balances and analytics.

#### `transaction_revisions`
Append-only history. Written **only by the server** inside `api.sync_push_v1`, one row per applied change. Pulled by clients as a read-only entity.

| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | PK (server-generated) |
| `ledger_id` | uuid | no | |
| `transaction_id` | uuid | no | FK → `transactions.id` (not cascading. Revisions outlive tombstoned transactions) |
| `revision` | integer | no | UNIQUE(`transaction_id`,`revision`). Starts at 1 |
| `reason` | text | no | `revision_reason` |
| `snapshot` | jsonb | no | Full aggregate **after** the change (header, lines, tag_ids) |
| `changed_fields` | text[] | no | Field keys per sync-protocol §8.3 |
| `mutation_id` | uuid | yes | NULL for server-originated merges |
| `device_id` | uuid | yes | |
| `actor_user_id` | uuid | no | Who made the change (multi-member-ready). **Plain `uuid` (no FK / no cascade to `auth.users`)** |
| `hlc` | text | no | |
| `created_at` | timestamptz | no | Server `now()` |
| `version` | bigint | no | Pull cursor |

No UPDATE or DELETE is ever permitted (enforced by absent policies + a trigger raising on UPDATE/DELETE). The only purge path is explicit sole-owner ledger deletion inside `pfos.execute_account_deletion` ([authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) §6.3); never cascades from `auth.users`.
**Local**: also holds provisional rows with `is_provisional = 1` (local) for offline edits. These are replaced by canonical rows matched on `mutation_id`.

### 5.6 Planning

#### `budgets` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `name` | text | no | | 1–60 |
| `period` | text | no | `'monthly'` | `budget_period` |
| `currency_code` | char(3) | no | | = ledger reporting currency at creation |
| `starts_on` | date | no | | Aligned to a period start |
| `ends_on` | date | yes | | NULL = open-ended |
| `rollover` | text | no | `'none'` | `budget_rollover` |
| `alert_thresholds` | smallint[] | no | `{80,100}` | Each 1–200, ascending, ≤ 4 entries |
| `sort_key` | text | no | | |
| `archived_at` | timestamptz | yes | | |

Tombstone: yes (delete-wins). Merge: `lww`.

#### `budget_items` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("budget_item:{budget_id}:{category_id}")` |
| `budget_id` | uuid | no | FK → `budgets` |
| `category_id` | uuid | no | FK → `categories` (`kind = expense`). Includes child categories in spend |
| `amount_minor` | bigint | no | > 0, in the budget's currency |

UNIQUE(`budget_id`,`category_id`). Tombstone: yes (delete-wins). Merge: `lww`.

#### `budget_period_overrides` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("budget_override:{budget_item_id}:{period_start}")` |
| `budget_item_id` | uuid | no | FK |
| `period_start` | date | no | Must align to the budget period |
| `amount_minor` | bigint | no | ≥ 0 |

Tombstone: yes. Merge: `lww`. Changing `budget_items.amount_minor` never rewrites past periods: when a user edits a budget limit mid-history, the client writes `budget_period_overrides` for prior active periods at the moment of the edit so historical targets stay intact.

#### `savings_goals` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `name` | text | no | | 1–60 |
| `target_amount_minor` | bigint | no | | > 0 |
| `currency_code` | char(3) | no | | |
| `target_date` | date | yes | | |
| `tracking` | text | no | `'contributions'` | `goal_tracking` |
| `linked_account_id` | uuid | yes | | Required iff `tracking = 'linked_account'`. The account's currency must equal the goal currency |
| `starting_amount_minor` | bigint | no | `0` | ≥ 0 |
| `status` | text | no | `'active'` | `goal_status` |
| `achieved_at` | timestamptz | yes | | |
| `icon`, `color` | text | yes | | Token names |
| `sort_key` | text | no | | |

Tombstone: yes. Merge: `lww` (targets are plans, not historical money).

#### `goal_contributions` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `goal_id` | uuid | no | FK |
| `amount_minor` | bigint | no | ≠ 0 (negative = withdrawal from goal) |
| `currency_code` | char(3) | no | |
| `fx_rate_to_goal` | numeric(24,12) | no | 1 when same currency |
| `goal_amount_minor` | bigint | no | Snapshot in goal currency (half-even) |
| `contributed_on` | date | no | |
| `transaction_id` | uuid | yes | Optional link to a transfer into a savings account |
| `note` | text | yes | ≤ 140 |

Tombstone: yes (protected). Merge class: `financial` (protected: `amount_minor`, `currency_code`, `fx_rate_to_goal`, `goal_amount_minor`, `contributed_on`, `deleted_at`).

#### `recurring_rules` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `name` | text | no | | 1–60 |
| `template_type` | text | no | | `income`, `expense`, `transfer` |
| `account_id` | uuid | no | | Source account |
| `to_account_id` | uuid | yes | | Required iff transfer |
| `amount_minor` | bigint | no | | > 0 (absolute. Sign derived from type) |
| `to_amount_minor` | bigint | yes | | Cross-currency transfer in-leg amount |
| `currency_code` | char(3) | no | | = account currency |
| `category_id` | uuid | yes | | Required for income/expense |
| `merchant_id` | uuid | yes | | |
| `description` | text | yes | | ≤ 140 |
| `tag_ids` | jsonb | no | `[]` | uuid array |
| `frequency` | text | no | | `recurrence_frequency` |
| `interval` | smallint | no | `1` | 1–365 |
| `by_weekday` | smallint[] | yes | | ISO weekdays, weekly only |
| `by_month_day` | smallint | yes | | 1–31, monthly/yearly |
| `by_month` | smallint | yes | | 1–12, yearly |
| `month_day_policy` | text | no | `'clamp_to_last'` | |
| `starts_on` | date | no | | |
| `ends_on` | date | yes | | |
| `max_occurrences` | integer | yes | | ≥ 1 |
| `mode` | text | no | `'remind'` | `recurring_mode` |
| `remind_days_before` | smallint | no | `1` | 0–14 |
| `remind_time` | time | no | `'09:00'` | Local time in `timezone` |
| `timezone` | text | no | | IANA |
| `paused_at` | timestamptz | yes | | |

Tombstone: yes (delete-wins). Merge: `lww`. Edits affect only occurrences that aren't posted yet.

#### `recurring_occurrences` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("recurring_occurrence:{rule_id}:{scheduled_date}")` |
| `rule_id` | uuid | no | FK |
| `scheduled_date` | date | no | UNIQUE(`rule_id`,`scheduled_date`) |
| `status` | text | no | `occurrence_status` |
| `transaction_id` | uuid | yes | When posted: **deterministic** `uuidv5("recurring_txn:{rule_id}:{scheduled_date}")` |
| `resolved_at` | timestamptz | yes | |

Tombstone: no. Merge: `precedence` on `status` (`posted` > `skipped` > `pending`), `lww` otherwise.

### 5.7 Intelligence and evidence

#### `receipts` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `id` | uuid | no | **Deterministic** `uuidv5("receipt:{ledger_id}:{content_hash}")` |
| `content_hash` | char(64) | no | SHA-256 hex of the stored (processed) image bytes. UNIQUE(`ledger_id`,`content_hash`) |
| `mime` | text | no | `image/jpeg` or `image/webp` |
| `byte_size` | integer | no | ≤ 2,000,000 |
| `width`, `height` | integer | no | |
| `captured_at` | timestamptz | no | |
| `ocr_engine` | text | yes | e.g. `mlkit-text-v2`, `apple-vision`, `tesseract-5` |
| `ocr_status` | text | no | `ocr_status` |
| `ocr_text` | text | yes | ≤ 20,000 chars |
| `parsed` | jsonb | yes | `{merchant, total_minor, currency, date, tax_minor, invoice_no, confidence:{field:0..1}}` |
| `parse_version` | smallint | yes | Parser version for re-parse decisions |
| `transaction_id` | uuid | yes | FK → `transactions` |
| `storage_path` | text | yes | **Reserved** for post-V1 cloud upload (ADR-0026). Always NULL in V1 |
| `local_uri` | — | — | **(local)** Encrypted file path on this device |
| `local_present` | — | — | **(local)** 0/1. Whether this device holds the image |

Tombstone: yes (delete-wins. Deletes the local file too). Merge: `lww` (`content_hash`, `mime`, `byte_size`, `width`, `height` immutable).

#### `categorization_rules` [B]
| Column | Type | Null | Default | Rule |
|---|---|---|---|---|
| `priority` | integer | no | | Lower runs first |
| `match_field` | text | no | | `rule_match_field` |
| `match_type` | text | no | | `rule_match_type` |
| `pattern` | text | no | | 1–200. `regex`: validated safe subset (no back-references or nested quantifiers) |
| `case_sensitive` | boolean | no | `false` | |
| `txn_type` | text | yes | | Restrict to a `transaction_type` |
| `account_id` | uuid | yes | | Restrict to an account |
| `amount_min_minor`, `amount_max_minor` | bigint | yes | | Absolute-value bounds |
| `set_category_id` | uuid | yes | | |
| `set_merchant_id` | uuid | yes | | |
| `add_tag_ids` | jsonb | no | `[]` | |
| `origin` | text | no | `'user'` | `rule_origin` |
| `enabled` | boolean | no | `true` | |

At least one `set_*`/`add_*` action is required. Tombstone: yes (delete-wins). Merge: `lww`.

### 5.8 Sync conflicts (synced so any device can resolve them)

#### `sync_conflicts` [B]
| Column | Type | Null | Rule |
|---|---|---|---|
| `entity` | text | no | Entity name (sync-protocol §6) |
| `entity_id` | uuid | no | |
| `mutation_id` | uuid | no | The losing client mutation |
| `device_id` | uuid | no | |
| `actor_user_id` | uuid | no | **Plain `uuid` (no FK / no cascade to `auth.users`)** |
| `base_version` | bigint | yes | |
| `server_version` | bigint | no | |
| `fields` | text[] | no | Conflicting protected field keys |
| `server_snapshot` | jsonb | no | Canonical aggregate at detection time |
| `client_snapshot` | jsonb | no | The client's intended aggregate (never discarded) |
| `status` | text | no | `conflict_status` |
| `resolution` | text | yes | `conflict_resolution` |
| `resolved_by` | uuid | yes | **Plain `uuid` (no FK / no cascade to `auth.users`)** |
| `resolved_at` | timestamptz | yes | |

Tombstone: no. Merge: `precedence` on `status` (`resolved` = `dismissed` > `open`, first terminal state wins).

---

## 6. Local-only tables (device)

| Table | Key columns | Purpose |
|---|---|---|
| `sync_outbox` | `seq` INTEGER PK AUTOINCREMENT, `mutation_id`, `parent_mutation_id` (nullable TEXT UUID), `scope_type`, `scope_id`, `entity`, `entity_id`, `op`, `base_version`, `hlc`, `changed_fields` (JSON), `data` (JSON), `status`, `attempts`, `next_attempt_at`, `last_error_code`, `created_at` | Pending mutations ([sync-protocol.md](sync-protocol.md) §9). `parent_mutation_id` chains sequential offline edits on non-coalesced financial entities |
| `sync_inbox` | `scope_type`, `scope_id`, `version`, `entity`, `entity_id`, `op`, `row` (JSON); PK(`scope_type`,`scope_id`,`version`) | Staged pulled rows, applied atomically ([sync-protocol.md](sync-protocol.md) §10.3) |
| `sync_scopes` | `scope_type`, `scope_id`, `cursor`, `inbox_cursor`, `last_pull_at`, `last_push_at`, `status` | One row per scope |
| `sync_state` | `key`, `value` | Per-DB `device_id`, `owner_user_id`, `migration_completed:{L_local}`, HLC state, protocol/schema versions, last error, backoff state |
| `sync_log` | `id`, `at`, `kind`, `detail` (scrubbed) | Rolling 500-entry diagnostic log (no amounts or descriptions) |
| `device_prefs` | `key`, `value` | App lock, lock timeout, biometrics, screenshot blocking, widget privacy, notifications on this device |
| `exchange_rates` | PK(`base`,`quote`,`rate_date`,`source`), `rate` TEXT, `fetched_at` | Local FX cache and history (ADR-0009). Never synced |
| `categorizer_tokens` | PK(`token`,`category_id`), `count` | Naive Bayes counts. Rebuildable |
| `categorizer_meta` | `key`, `value` | Totals, model version, last trained version |
| `account_balance_cache` | `account_id` PK, `balance_minor`, `cleared_balance_minor`, `computed_through_version`, `stale` | Derived and recomputable |
| `daily_totals_cache` | PK(`local_date`,`category_id`,`type`,`reporting_currency`), `amount_minor`, `count` | Derived chart/dashboard aggregates |
| `scheduled_notifications` | `key` PK (domain key, e.g. `bill:{occurrence_id}`), `os_notification_id`, `fire_at`, `kind` | Dedupe and cancellation of OS notifications |
| `alerts_sent` | `key` PK (e.g. `budget:{item}:{period}:{threshold}`), `sent_at` | Ensures each alert fires once per device |
| `backups_log` | `id`, `created_at`, `kind`, `uri`, `sha256`, `byte_size` | Local backup rotation |
| `widget_snapshot` | `id` = 1, `json`, `generated_at` | Last snapshot pushed to widgets |
| `schema_migrations` | managed by Drizzle | Local schema version |

---

## 7. Server-only tables

| Table | Columns | Purpose / retention |
|---|---|---|
| `sync_mutations` | `mutation_id` uuid PK, `user_id`, `device_id`, `scope_type`, `scope_id`, `entity`, `entity_id`, `status`, `result_version`, `conflict_id`, `error_code`, `received_at` | Idempotency ledger. **Pruned after 90 days** by `pg_cron`. Pruning is safe because of row-level self-replay detection (sync-protocol §8.5) |
| `app_config` | `key` text PK, `value` jsonb | `min_protocol`, `min_schema`, `latest_app_version`, `maintenance` flag. Readable through `api.get_config_v1` |
| `sync_version_seq` | sequence (bigint) | Global version source. Uniqueness is global, ordering is meaningful per scope |

---

## 8. Deterministic identifier catalogue

All deterministic IDs are `uuidv5(PFOS_NS, name)` where **`PFOS_NS = 5efe0234-a7a8-454c-80d7-96a835404b35`** (fixed forever) and `name` is the UTF-8 string below. Parts use their canonical forms: lowercase UUIDs, ISO dates, normalised names.

| Entity | Name string | Prevents |
|---|---|---|
| Default category | `category:{ledger_id}:{slug}` | Two devices seeding "Groceries" twice |
| Merchant | `merchant:{ledger_id}:{normalized_name}` | Unique-violation races |
| Tag | `tag:{ledger_id}:{normalized_name}` | Same |
| Budget item | `budget_item:{budget_id}:{category_id}` | Duplicate category limits |
| Budget override | `budget_override:{budget_item_id}:{period_start}` | Duplicate period overrides |
| Recurring occurrence | `recurring_occurrence:{rule_id}:{scheduled_date}` | Double-generated bills |
| Recurring transaction | `recurring_txn:{rule_id}:{scheduled_date}` | Double-posted bills |
| Receipt | `receipt:{ledger_id}:{content_hash}` | Same receipt scanned twice |
| User setting | `user_setting:{user_id}:{key}` | Duplicate keys |

All other IDs are **UUIDv7** generated on the device (ADR-0013).

---

## 9. Indexes (server)

| Table | Index | Purpose |
|---|---|---|
| every ledger-scoped synced table | `(ledger_id, version)` | Pull |
| every user-scoped synced table | `(user_id, version)` | Pull |
| `ledger_members` | `(user_id, status)` | Membership checks in RLS helper |
| `transaction_lines` | `(transaction_id)`, `(account_id)` | Aggregate load, account-use checks |
| `transactions` | `(ledger_id, local_date)`, partial `(recurring_occurrence_id) WHERE NOT NULL` | Validation, uniqueness |
| `transaction_revisions` | `(transaction_id, revision)` unique | History |
| `sync_mutations` | `(received_at)` | Pruning |
| `sync_conflicts` | `(ledger_id, status)` | Open conflicts |

Local indexes: `transaction_lines(account_id)`, `transaction_lines(category_id)`, `transactions(local_date DESC, id)`, `transactions(merchant_id)`, `sync_outbox(status, seq)`, `sync_outbox(entity, entity_id)`, `receipts(transaction_id)`, `recurring_occurrences(status, scheduled_date)`.

---

## 10. Privileges and RLS

**Physical layout (ADR-0016):**
- All tables live in the private schema **`pfos`**, which is **not** exposed through the Data API.
- Clients reach the database only through **`api.*` RPC functions** (the only exposed schema besides Supabase defaults).
- RPCs are `SECURITY DEFINER`, owned by role **`pfos_sync`** (`NOLOGIN`, no `BYPASSRLS`, not a table owner). RLS is **enabled and forced** on every `pfos` table, so policies apply inside RPCs too.

| Role | Privileges |
|---|---|
| `anon` | `EXECUTE` on `api.get_config_v1` only |
| `authenticated` | `EXECUTE` on `api.*`. **No table privileges** |
| `pfos_sync` | `SELECT/INSERT/UPDATE` on synced tables (including `sync_conflicts`), `INSERT` on `transaction_revisions` and `sync_mutations`. **No `DELETE`** except `transaction_lines` and `transaction_tags` (aggregate replacement) |
| `service_role` | Used only by the `delete-account` Edge Function (`pfos.execute_account_deletion`) |

**Membership helper:** `pfos.is_member(ledger_id, min_role)` is `STABLE`, reads `ledger_members` for `(select auth.uid())` with `status = 'active'`, and compares roles by rank (`viewer` < `editor` < `owner`).

| Table group | `pfos_sync` SELECT policy | `pfos_sync` INSERT/UPDATE policy |
|---|---|---|
| User scope (`profiles`, `user_settings`, `devices`) | `user_id = (select auth.uid())` | same |
| `ledgers` | `pfos.is_member(id, 'viewer')` | UPDATE: `pfos.is_member(id, 'owner')`. INSERT only via `claim_ledger` (`created_by = auth.uid()`) |
| `ledger_members` | `user_id = auth.uid()` OR `pfos.is_member(ledger_id,'owner')` | INSERT via `claim_ledger` only (V1) |
| Ledger-scoped data | `pfos.is_member(ledger_id, 'viewer')` | `pfos.is_member(ledger_id, 'editor')` (owner ⊇ editor) |
| `transaction_revisions` | `pfos.is_member(ledger_id,'viewer')` | INSERT only. UPDATE/DELETE: no policy + trigger raises |
| `currencies` | `true` | none |
| `sync_mutations` | `user_id = auth.uid()` | INSERT only |

Every RPC also asserts `auth.uid() IS NOT NULL` and re-checks scope membership explicitly (defence in depth). **pgTAP tests** must prove: (1) user A can't read or write user B's rows through any RPC; (2) `authenticated` has no direct table access; (3) revisions are immutable; (4) a removed member loses access; (5) `pfos.execute_account_deletion` deletes sole-owner personal ledgers, blocks sole-owner shared ledgers (`409 PF301`), and never deletes co-owned ledger data.

**Version safety net:** a `BEFORE INSERT OR UPDATE` trigger on every synced table assigns `version = nextval('sync_version_seq')` and **raises unless the scope's advisory lock is held** by the current transaction (sync-protocol §8.1). So no code path can create a version out of scope order.

---

## 11. Storage

V1 creates **no** Storage buckets (receipt images are local-only, ADR-0026). Reserved design for later: private bucket `receipts`, object key `{ledger_id}/{receipt_id}`, policy `pfos.is_member((storage.foldername(name))[1]::uuid, 'viewer')` for read and `'editor'` for write, plus a per-ledger quota checked in an RPC.

---

## 12. Capacity estimate (Supabase Free: 500 MB)

| Item | Estimate |
|---|---|
| Transaction header + 1.3 lines avg + indexes | ≈ 0.9 KB |
| Revisions (avg 1.4 per transaction, JSON snapshot) | ≈ 0.8 KB |
| Sync ledger (90-day window) | small, bounded |
| **Per heavy user** (5,000 tx/yr) | ≈ **9 MB/yr** |
| Supabase system overhead | ≈ 50–80 MB |
| **Headroom** | ≈ 45 heavy-user-years. Personal use plus a small beta is comfortable |

Monitoring: a monthly manual check of the dashboard usage page (documented in the operations runbook). No automated paid monitoring.

---

## 13. Future sharing path (not built in V1)

Adding shared ledgers later requires **no re-keying of data and no protocol change**:
1. Relax CHECKs: `ledgers.kind` adds `shared`, and `ledger_members.role` adds `editor`/`viewer`.
2. Add `ledger_invites` (token hash, ledger, role, expiry) and `api.invite_*`/`api.accept_invite_v1` RPCs.
3. Clients already pull memberships in user scope and handle N ledger scopes (sync-protocol §5). A ledger switcher becomes a UI feature.
4. Revisions and conflicts already record `actor_user_id`.
5. Per-user data (settings, devices, categoriser model, app lock) is already outside the ledger.

---

## 14. Changes from the Stage 1 proposal

| Change | Reason |
|---|---|
| Added `ledgers` + `ledger_members`. Financial tables keyed by `ledger_id` instead of `user_id` | User decision 4: keep future sharing cheap (ADR-0012) |
| `exchange_rates` moved to **local-only**. No server FX Edge Function | Works in local-only mode, doesn't depend on a project that may be paused, fewer moving parts (ADR-0009) |
| Added `refund` transaction type | Correct expense analytics without negative-income hacks |
| `transactions.conflict_state` removed (derived from `sync_conflicts`) | Single source of truth. Conflicts are now synced rows |
| `field_clock` (version + HLC per field) replaces `field_hlcs` | Precise "changed since base" detection (sync-protocol §8) |
| Tables in private `pfos` schema, RPC-only `api` schema | No direct table exposure (ADR-0016) |
| Deterministic IDs for merchants, tags, budget items, receipts | Removes unique-constraint races between offline devices |
| Added `parent_mutation_id` to `sync_outbox`, `is_unmodified_seed` to local `categories`, `extra` to local mirror tables, per-identity `device_id`, `UPDATE` privilege on `sync_conflicts` for `pfos_sync`, and explicit non-cascading `uuid` rules on `created_by`/`updated_by`/`actor_user_id`/`resolved_by` | Stage 2 critical review reconciliation with `sync-protocol.md`, `security-model.md`, and `authentication-and-account-lifecycle.md` |
