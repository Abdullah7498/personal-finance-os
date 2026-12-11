# Synchronisation Protocol Specification (v1)

| | |
|---|---|
| **Status** | Finalized (Stage 2) |
| **Protocol version** | `1` |
| **Related** | [data-model.md](data-model.md) · [architecture-decisions.md](architecture-decisions.md) · [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) · [security-model.md](security-model.md) |

---

## 1. Goals and non-goals

**Goals**
1. Every user action commits locally first and never waits for the network.
2. All devices of a user converge to the same state once they're online and quiescent.
3. **Exactly-once effect** of every local change, despite retries, crashes, duplicated or reordered requests.
4. **No silent loss or modification of financial values.** Concurrent edits to money produce a reviewable conflict.
5. Works within Supabase Free (Postgres + PostgREST RPC). No extra servers, no paid sync services.
6. Ready for multi-member ledgers without a protocol change.

**Non-goals (v1)**
- Real-time collaboration latency (sync runs within seconds, not milliseconds).
- Peer-to-peer device sync.
- Partial replication (each device holds full copies of its scopes).
- Syncing binary files (receipt images stay local in V1, ADR-0026).

---

## 2. Terminology

| Term | Meaning |
|---|---|
| **Scope** | Unit of ownership, ordering and cursoring: `user:{user_id}` or `ledger:{ledger_id}` |
| **Entity** | A synced record type (§6). The **transaction** entity is an *aggregate* (header + lines + tag links) |
| **Mutation** | One intended change to one entity, created on a device, identified by `mutation_id` |
| **Version** | Server-assigned `bigint` from a global sequence, stamped on every write. Monotonic **within a scope in commit order** (§8.1) |
| **Base version** | The entity version the device last saw when it made the change |
| **Field key** | Name of a mergeable unit of an entity (§8.3) |
| **Field clock** | Per-field `{v: version, h: hlc}` stored server-side |
| **HLC** | Hybrid Logical Clock string (§14) |
| **Cursor** | Highest version a device has fully applied, per scope |
| **Canonical row** | The server's current state of an entity after processing |

---

## 3. Components

```mermaid
flowchart TB
    subgraph Client
        Repo["Repositories (write path)"] --> DB[("SQLite")]
        Repo --> OB[("sync_outbox")]
        Sched["Scheduler"] --> Eng["Sync engine (single flight)"]
        Eng --> Push["Pusher"]
        Eng --> Pull["Puller"]
        Push --> OB
        Pull --> IB[("sync_inbox")]
        IB --> Apply["Applier"]
        Push --> Apply
        Apply --> DB
        Eng --> T["Transport (Supabase RPC)"]
    end
    subgraph Server["Supabase (Postgres)"]
        R1["api.sync_push_v1"]
        R2["api.sync_pull_v1"]
        R3["api.register_device_v1"]
        R4["api.claim_ledger_v1"]
        R5["api.get_config_v1"]
        PG[("pfos schema, forced RLS")]
    end
    T --> R1 & R2 & R3 & R4 & R5
    R1 & R2 & R3 & R4 --> PG
```

---

## 4. Transport

- **Endpoint:** Supabase PostgREST RPC `POST /rest/v1/rpc/<function>` via `supabase-js` `rpc()`. Headers: the publishable (anon) key + `Authorization: Bearer <access JWT>`.
- **Encoding:** JSON, UTF-8. Responses gzip-compressed when the client sends `Accept-Encoding` (handled by the platform HTTP stack).
- **Timeouts:** client request timeout 20 s. Keep batches small enough to finish well within the database statement timeout for the `authenticated` role.
- **TLS** only. The app never talks to Postgres directly.
- **401** → refresh the session once, then retry. If the refresh fails, the device stays usable offline and sync pauses until the user signs in again.

RPC catalogue:

| Function | Caller | Purpose |
|---|---|---|
| `api.get_config_v1()` | anon or authenticated | `min_protocol`, `min_schema`, `latest_app_version`, `maintenance`, `server_time` |
| `api.register_device_v1(req)` | authenticated | Upsert device, return memberships, config, server HLC (§11.3) |
| `api.claim_ledger_v1(req)` | authenticated | Create a ledger with a client-chosen id + owner membership + profile (§11.1) |
| `api.sync_push_v1(req)` | authenticated | Apply mutations (§8) |
| `api.sync_pull_v1(req)` | authenticated | Return changes per scope (§10) |

Account deletion is **not** an RPC: it is handled by the `delete-account` Edge Function (see [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) §6).

---

## 5. Scopes and cursors

| Scope | Entities | Write lock key | Who may read |
|---|---|---|---|
| `user:{uid}` | `profile`, `user_setting`, `device`, `ledger_member` (own rows) | `hashtextextended('user:'‖uid, 0)` | that user |
| `ledger:{lid}` | every ledger-scoped entity (§6) | `hashtextextended('ledger:'‖lid, 0)` | active members |

- A device keeps **one cursor per scope** (`sync_scopes` table). V1 has exactly two scopes per signed-in user: their user scope and their personal ledger.
- Versions come from **one global sequence**. Gaps are normal. Only ordering *within a scope* is meaningful, and it's guaranteed by per-scope write serialisation (§8.1). That's why cursors must be per scope, never global.
- The ledger set is discovered from `ledger_member` rows in the user scope. Membership `active` → start a cursor at 0. `removed` → purge local data of that ledger (future sharing).

---

## 6. Entity catalogue

| Entity (wire name) | Table | Scope | Merge class (§8.3) | Tombstone | Client writable |
|---|---|---|---|---|---|
| `profile` | `profiles` | user | `lww` | no | yes |
| `user_setting` | `user_settings` | user | `lww` | yes | yes |
| `device` | `devices` | user | `lww` (`display_name`, `revoked_at` only) | no | partial |
| `ledger_member` | `ledger_members` | user | read-only | no | **no** |
| `ledger` | `ledgers` | ledger | `lww` | no | yes (owner) |
| `account` | `accounts` | ledger | `lww` + `immutable_after_use(currency_code)` | if unreferenced | yes |
| `category` | `categories` | ledger | `lww` + `immutable_after_use(kind)` | if unreferenced | yes |
| `merchant` | `merchants` | ledger | `lww` | no (archive) | yes |
| `tag` | `tags` | ledger | `lww_delete_wins` | yes | yes |
| `transaction` | `transactions` + `transaction_lines` + `transaction_tags` | ledger | **`financial`** | yes (protected) | yes |
| `transaction_revision` | `transaction_revisions` | ledger | read-only, append-only | no | **no** |
| `budget` | `budgets` | ledger | `lww_delete_wins` | yes | yes |
| `budget_item` | `budget_items` | ledger | `lww_delete_wins` | yes | yes |
| `budget_period_override` | `budget_period_overrides` | ledger | `lww` | yes | yes |
| `savings_goal` | `savings_goals` | ledger | `lww` | yes | yes |
| `goal_contribution` | `goal_contributions` | ledger | **`financial`** | yes (protected) | yes |
| `recurring_rule` | `recurring_rules` | ledger | `lww_delete_wins` | yes | yes |
| `recurring_occurrence` | `recurring_occurrences` | ledger | `precedence(status)` + `lww` | no | yes |
| `receipt` | `receipts` | ledger | `lww_delete_wins` + immutable image fields | yes | yes |
| `categorization_rule` | `categorization_rules` | ledger | `lww_delete_wins` | yes | yes |
| `sync_conflict` | `sync_conflicts` | ledger | `precedence(status)` | no | status fields only |

**Apply/dependency order** (used by the applier and initial sync): `ledger` → `account` → `category` → `merchant` → `tag` → `budget` → `budget_item` → `budget_period_override` → `savings_goal` → `recurring_rule` → `recurring_occurrence` → `transaction` → `transaction_revision` → `goal_contribution` → `receipt` → `categorization_rule` → `sync_conflict`.

---

## 7. Wire format

### 7.1 Encoding rules

| Value | Encoding |
|---|---|
| UUID | lowercase canonical string |
| Money | **string** of an integer in minor units, e.g. `"-125000"`. Never a JSON number |
| FX rate | decimal string, ≤ 12 integer and ≤ 12 fractional digits, e.g. `"279.450000000000"` → normalised to minimal form `"279.45"` |
| Instant | `"2026-12-11T04:51:50.123Z"` |
| Date | `"2026-12-11"` |
| Version | JSON number (server versions stay far below 2^53) |
| HLC | string (§14) |
| Unknown fields | **Rejected** by the server (`PF200`). Clients ignore unknown fields in pulled rows but preserve them in the local `extra` JSON column for forward compatibility |

Server-managed fields (`version`, `field_clock`, `created_by`, `updated_by`, `last_mutation_id`, `revision`) are **ignored** if a client sends them.

### 7.2 Transaction aggregate payload

```json
{
  "id": "0193b1a2-7c4e-7a10-9f00-2b6c8d1e4f55",
  "ledger_id": "0193b19f-0000-7000-8000-000000000001",
  "type": "transfer",
  "status": "cleared",
  "occurred_at": "2026-12-10T14:05:00.000Z",
  "local_date": "2026-12-10",
  "timezone": "Asia/Karachi",
  "description": "Move to savings",
  "merchant_id": null,
  "notes": null,
  "source": "manual",
  "recurring_occurrence_id": null,
  "duplicate_of_id": null,
  "duplicate_status": "none",
  "tag_ids": [],
  "lines": [
    {
      "id": "0193b1a2-7c4e-7a10-9f00-2b6c8d1e4f56",
      "position": 0, "role": "transfer_out",
      "account_id": "…", "category_id": null,
      "amount_minor": "-5000000", "currency_code": "PKR",
      "reporting_currency": "PKR", "fx_rate": "1",
      "fx_rate_source": "identity", "fx_rate_date": "2026-12-10",
      "reporting_amount_minor": "-5000000", "memo": null
    },
    {
      "id": "0193b1a2-7c4e-7a10-9f00-2b6c8d1e4f57",
      "position": 1, "role": "transfer_in",
      "account_id": "…", "category_id": null,
      "amount_minor": "5000000", "currency_code": "PKR",
      "reporting_currency": "PKR", "fx_rate": "1",
      "fx_rate_source": "identity", "fx_rate_date": "2026-12-10",
      "reporting_amount_minor": "5000000", "memo": null
    }
  ],
  "created_at": "2026-12-10T14:05:03.000Z",
  "updated_at": "2026-12-10T14:05:03.000Z",
  "origin_device_id": "…",
  "deleted_at": null
}
```

Other entities are sent as flat objects with exactly the client-writable columns from [data-model.md](data-model.md).

### 7.3 Push request and response

```json
{
  "protocol": 1,
  "schema": 1,
  "device_id": "…",
  "client_hlc": "001765428710123-00000-8f00b2c6d1e4f557",
  "mutations": [
    {
      "mutation_id": "0193b1a2-7d00-7000-8000-00000000abcd",
      "parent_mutation_id": null,
      "scope": { "type": "ledger", "id": "…" },
      "entity": "transaction",
      "entity_id": "…",
      "op": "upsert",
      "base_version": 1840,
      "hlc": "001765428710123-00000-8f00b2c6d1e4f557",
      "changed_fields": ["description", "lines.money"],
      "field_hlcs": { "description": "001765428709001-00000-8f00b2c6d1e4f557" },
      "data": { "...": "full entity payload (§7.2)" }
    }
  ]
}
```

- `op`: `upsert` or `delete` (delete = upsert of `deleted_at`, sent as a separate op for clarity and auditing).
- `base_version`: `null` when the device has never seen the entity (creation).
- `parent_mutation_id`: `mutation_id` of the immediately preceding unsynced local mutation on the **same entity** (if any), else `null`. Required so sequential offline edits to non-coalesced financial entities (create → edit, or edit → edit) chain cleanly without triggering false self-conflicts (§8.2).
- `changed_fields`: field keys (§8.3) the user actually changed. **Only these are applied.** Older clients therefore can't blank out fields they don't know.
- `field_hlcs`: optional per-field HLCs (present after coalescing). Missing fields default to `hlc`.
- `data`: **full** current local state of the entity (needed for creation, invariant validation and conflict snapshots).

```json
{
  "protocol": 1,
  "server_hlc": "001765428711500-00000-0000000000000000",
  "results": [
    {
      "mutation_id": "…",
      "status": "applied",
      "version": 1902,
      "row": { "...": "canonical entity, incl. version and revision" },
      "overridden_fields": [],
      "conflict_id": null,
      "error": null
    }
  ]
}
```

| `status` | Meaning | Client action |
|---|---|---|
| `applied` | All changed fields applied | Replace local row with `row`. Delete outbox entry |
| `merged` | Applied, but some LWW fields lost to newer concurrent writes (`overridden_fields`) | Same as applied |
| `duplicate` | Mutation already processed (ledger hit or self-replay) | Same as applied |
| `conflict` | Protected fields diverged. Server kept its values. Non-protected fields were applied. A `sync_conflict` row was created | Replace local row with `row`. Delete outbox entry. Conflict appears in Review via pull/`row` |
| `rejected` | Validation failed (`error.code`, `error.path`, `error.retryable`) | If retryable → back off and retry. Otherwise → revert local row to `row` (or remove if `null`) and keep the payload as a **rejected draft** for Fix/Discard |
| `skipped_dependency` | An earlier mutation in the batch for the same entity, or one it references, didn't apply | Keep pending. Retry after the blocker is resolved |

---

## 8. Server write algorithm (`api.sync_push_v1`)

### 8.1 Serialisation and versions

1. Validate the envelope (protocol, schema ≥ minimums, device registered and not revoked, batch limits) → else top-level error (§13).
2. Collect the distinct scopes in the batch, sort them, and take `pg_advisory_xact_lock(key)` for each **in sorted order** (deadlock-free).
3. Every synced table has a `BEFORE INSERT OR UPDATE` trigger that assigns `version = nextval('sync_version_seq')` and **raises if the row's scope lock isn't held** by the current transaction.

Because all writes to a scope are serialised and versions are drawn while holding the lock, **commit order = version order within a scope**. A puller that has seen version *n* of a scope can never later discover a committed row in that scope with version < *n*. That eliminates the classic "sequence gap / in-flight transaction" bug of cursor sync.

### 8.2 Per-mutation processing

Mutations are processed **in array order**, each inside a `SAVEPOINT`, so one failure doesn't abort the batch.

```text
for M in mutations:
  SAVEPOINT m
  if exists sync_mutations[M.mutation_id] -> result(stored), continue      # idempotent replay
  if M.entity not client-writable -> reject PF207
  if an earlier mutation in this batch on the same entity failed -> skipped_dependency
  assert is_member(M.scope.id, 'editor') and payload.ledger_id == M.scope.id   # PF205
  validate payload shape, enums, bounds, string lengths                     # PF200
  R := SELECT ... FOR UPDATE WHERE id = M.entity_id
  if R exists and R.scope != M.scope -> reject PF205
  if M.parent_mutation_id is not null:
     P := SELECT status, result_version, conflict_id FROM sync_mutations
          WHERE mutation_id = M.parent_mutation_id AND entity_id = M.entity_id AND device_id = req.device_id
     if P is null -> reject PF202 (retryable; parent not yet applied)
     if P.status == 'rejected' -> skipped_dependency (PF210)
     if P.status in ('applied', 'merged', 'duplicate') ->
        effective_base := max(coalesce(M.base_version, 0), P.result_version)
     if P.status == 'conflict' ->
        # Chain subsequent offline edits onto the existing open conflict so latest user intent is never lost
        effective_base := coalesce(M.base_version, 0) ; parent_conflict_id := P.conflict_id
  else:
     effective_base := coalesce(M.base_version, 0) ; parent_conflict_id := null
  if R is null:
     if M.base_version is not null -> reject PF204 (not_found)
     if M.op == delete -> applied (no-op, no row)
     candidate := payload; all field clocks := {v: new, h: field_hlc(f)}
  else:
     candidate, conflicts, overridden := MERGE(R, M, effective_base)         # §8.3
  validate references (exist, same ledger, not tombstoned)                   # PF202
  validate immutables                                                        # PF203
  validate aggregate invariants + recompute reporting amounts                # PF201 / PF208
     if invariants fail only because of a merge -> escalate to conflict (keep R)
  if candidate differs from R:
     write rows (trigger assigns version); replace lines and tag links if those fields changed
     if entity is financial: INSERT transaction_revisions(reason, snapshot, ...)
  if conflicts:
     if parent_conflict_id is not null and that conflict is still open:
        UPDATE sync_conflicts SET client_snapshot = M.data, fields = fields ∪ conflicts, mutation_id = M.mutation_id
     else:
        INSERT sync_conflicts(open, server_snapshot, client_snapshot, fields)
  INSERT sync_mutations(result)
  RELEASE m ; append result with canonical row
on unexpected error inside a mutation: ROLLBACK TO m ; reject PF299 (retryable)
```

### 8.3 Merge classes and field keys

**MERGE(R, M, effective_base)**, for each field key `f ∈ M.changed_fields`:

```text
changed_on_server := R.field_clock[f].v > effective_base
same_value        := normalize(M.data[f]) == normalize(R[f])
if not changed_on_server      -> take M (field clock := {v: new, h: field_hlc(f)})
elif same_value               -> no-op (convergent edit)
else by class of f:
   lww              -> take M iff field_hlc(f) > R.field_clock[f].h ; else overridden += f
   lww_delete_wins  -> as lww, except once deleted_at is set it stays set; edits to a deleted row are overridden
   precedence(p)    -> take max(M, R) by ordering p
   immutable        -> reject PF203 if values differ
   protected        -> conflicts += f ; keep R[f]
```

Fields not in `changed_fields` are never touched.

**Field keys per entity**
- Flat entities: one key per client-writable column (e.g. `name`, `archived_at`, `amount_minor`).
- **`transaction`** (aggregate):

| Field key | Covers | Class |
|---|---|---|
| `type` | `type` | **protected** |
| `status` | `status` (void/unvoid) | **protected** |
| `occurred_at` | `occurred_at`, `local_date`, `timezone` (always changed together) | **protected** |
| `lines.money` | the set of line ids and, per line, `position`, `role`, `account_id`, `amount_minor`, `currency_code`, `reporting_currency`, `fx_rate`, `fx_rate_source`, `fx_rate_date`, `reporting_amount_minor` | **protected** |
| `lines.categories` | map line_id → `category_id` | lww (applied to lines that still exist after `lines.money`) |
| `lines.memos` | map line_id → `memo` | lww |
| `description`, `merchant_id`, `notes`, `tag_ids` | same | lww |
| `duplicate_of_id`, `duplicate_status` | same | lww |
| `source`, `recurring_occurrence_id` | same | immutable after create |
| `deleted_at` | soft delete / restore | **protected** |

- **`goal_contribution`**: `amount_minor`, `currency_code`, `fx_rate_to_goal`, `goal_amount_minor`, `contributed_on`, `deleted_at` are **protected**. `note` and `transaction_id` are lww.
- **`recurring_occurrence`**: `status` uses precedence `posted > skipped > pending`. `transaction_id` follows the status winner.
- **`sync_conflict`**: `status` uses precedence `resolved = dismissed > open` (first terminal value wins, later attempts are overridden). `resolution`, `resolved_by`, `resolved_at` follow the winner.
- **`account.currency_code`** and **`category.kind`**: lww until referenced, then immutable (PF203).
- **`receipt`**: `content_hash`, `mime`, `byte_size`, `width`, `height` immutable.

### 8.4 Conflicts

When `conflicts ≠ ∅`:
- The server keeps every protected field at its current value and applies the mutation's non-protected changes (if the result is valid).
- It inserts a `sync_conflict` row (`status = open`, `fields`, `server_snapshot`, `client_snapshot`, `mutation_id`, `device_id`, `actor_user_id`).
- Conflict rows are ledger-scoped synced entities, so **every** device shows them in Review.
- **Resolution** is an ordinary push batch containing (a) an upsert of the transaction with `base_version = current version` and the chosen values (reason `conflict_resolution` in the revision), and (b) an upsert of the `sync_conflict` with `status = resolved` and `resolution ∈ {kept_server, kept_client, edited}`. "Keep server" sends only (b).

Concurrent delete vs edit of a transaction → conflict on `deleted_at`, resolved the same way. A concurrent edit is never silently dropped, and a deletion is never silently undone.

### 8.5 Idempotency and self-replay

Three layers make retries safe:
1. **`sync_mutations` ledger**: same `mutation_id` → stored result (`duplicate`).
2. **Row self-replay check** (survives ledger pruning after 90 days): if `R.last_mutation_id = M.mutation_id`, or every `f ∈ changed_fields` has `R.field_clock[f].h = field_hlc(f)` with an equal value → `duplicate`.
3. **Client-chosen primary keys**: re-sending a creation upserts the same row and can never create a twin.

### 8.6 Server-side validation (never trust the client)

- Ownership and scope membership. `ledger_id` immutable. `origin_device_id` must equal the registered `device_id` of the caller.
- Enum, length, range and money bounds (|x| ≤ 10^15).
- Aggregate invariants ([data-model.md](data-model.md) §5.5).
- **Reporting amounts recomputed** from `amount_minor`, `fx_rate` and currency exponents with half-even rounding. A mismatch → `PF208` (catches float bugs on any client).
- Line currency = account currency. Referenced rows exist in the same ledger and aren't tombstoned.
- HLC wall time ≤ server now + 5 min → else `PF206` (retryable after the client re-syncs its clock).

---

## 9. Client write path and outbox

### 9.1 Local write (single SQLite transaction)

```text
BEGIN IMMEDIATE
  validate with domain rules (same invariants as server)
  hlc := HLC.tick()
  parent_mutation_id := SELECT mutation_id FROM sync_outbox
                        WHERE entity = :entity AND entity_id = :entity_id
                          AND status IN ('pending', 'in_flight')
                        ORDER BY seq DESC LIMIT 1
  write entity rows (local version unchanged; base for later push)
  if financial: write provisional transaction_revision (is_provisional = 1, mutation_id)
  append sync_outbox(mutation_id = uuidv7(), parent_mutation_id, scope, entity, entity_id, op,
                     base_version = local row's last server version (null if never synced),
                     hlc, changed_fields, data = full snapshot, status = 'pending',
                     attempts = 0, next_attempt_at = null)
  mark derived caches stale (balances, daily totals, widget snapshot)
COMMIT
```

- The outbox is written **in every mode, including local-only mode** (ADR-0008). In local-only mode the outbox is **never drained** until the user signs in and completes bootstrap (§11).
- `BEGIN IMMEDIATE` prevents SQLITE_BUSY write-upgrade deadlocks between UI writes and the sync applier.
- `sync_outbox` lives **inside** the user's dedicated encrypted SQLite database (`pfos_<slug>.db`), never in a shared table or global storage ([security-model.md](security-model.md) §2).

### 9.2 Coalescing

- **Allowed** for non-financial entities when the previous entry for the same entity is still `pending` (not `in_flight`): merge `changed_fields` (union), keep the earliest `base_version`, keep `parent_mutation_id` unchanged, keep the latest `data`, merge `field_hlcs` (latest per field).
- An **insert + delete** of a never-pushed non-financial entity removes both entries.
- **Never** for `transaction` and `goal_contribution`. Every edit is its own mutation (linked via `parent_mutation_id`) and therefore its own server revision.

### 9.3 Outbox state machine and crash recovery

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> in_flight: included in push batch
    in_flight --> done: applied, merged, duplicate or conflict
    in_flight --> pending: network error, 5xx, retryable rejection, skipped_dependency
    in_flight --> rejected: non-retryable rejection
    rejected --> [*]: user discards
    rejected --> pending: user fixes (new mutation replaces it)
    done --> [*]
```

**Crash and termination recovery (run once at DB open, before the first sync):**
1. Any outbox row stuck in `in_flight` (app terminated mid-HTTP request) resets to `pending` with `attempts` unchanged. Replaying it with the same `mutation_id` is idempotent (§8.5).
2. Any rows staged in `sync_inbox` from an interrupted pull resume pulling from `sync_scopes.inbox_cursor` (not `cursor`) and apply atomically once `has_more = false` (§10.3).
3. If the app terminated during inbox apply, SQLite rolled back the single apply transaction; `cursor` did not advance and `sync_inbox` remains intact for the next run.

### 9.4 Batching, dependency ordering and per-entry backoff

- **Batch limits:** up to **100 mutations** or **512 KiB** (whichever is reached first), selected in ascending `seq` order from rows where `status = 'pending'` and `(next_attempt_at IS NULL OR next_attempt_at <= now)`.
- **Dependency closure:** because local writes append in causal `seq` order, any clean prefix `seq[1..k]` satisfies parent→child creation order. If an earlier mutation `E` is currently `rejected` or deferred by per-entry backoff, the batch builder excludes `E` **and** any subsequent mutation that targets `E.entity_id` or references `E.entity_id` in its payload foreign keys, preventing cascading false failures while allowing unrelated entities to keep syncing.
- **Per-entry retryable failures** (`PF202`, `PF206`, `PF299`, `skipped_dependency`): increment `attempts`, compute `next_attempt_at = now + full_jitter_backoff(attempts)` (base 2 s, cap 5 min). After 10 consecutive retryable failures on one entry, surface a non-blocking warning in Sync Diagnostics; **never silently drop** an outbox entry.
- **Partial batch response apply:** the client applies the entire `results[]` array in **one** SQLite `BEGIN IMMEDIATE` transaction (replacing local rows with canonical `row`, deleting completed outbox rows, recording `rejected` drafts, updating `HLC`), so partial batch outcomes never leave local state inconsistent.

---

## 10. Pull (`api.sync_pull_v1`)

### 10.1 Request and response

```json
{
  "protocol": 1, "schema": 1, "device_id": "…",
  "scopes": [
    { "type": "user",   "id": "…", "cursor": 0 },
    { "type": "ledger", "id": "…", "cursor": 1840 }
  ],
  "limit": 500
}
```

```json
{
  "server_hlc": "…",
  "scopes": [
    {
      "type": "ledger", "id": "…",
      "changes": [
        { "entity": "transaction", "entity_id": "…", "version": 1902, "row": { "...": "canonical, includes deleted_at" } }
      ],
      "next_cursor": 1902,
      "has_more": false
    }
  ]
}
```

### 10.2 Server query

For each requested scope (membership re-checked; a non-member scope returns `PF205` for that scope only): `UNION ALL` over every table in that scope `WHERE scope_key = :id AND version > :cursor ORDER BY version LIMIT :limit`, serialised to canonical rows. Transactions are returned as aggregates (lines + tag_ids). `limit` is shared across scopes in request order. `next_cursor` = version of the last returned change in that scope (or the unchanged cursor if none).

### 10.3 Client apply via inbox

1. Write every received change into `sync_inbox`, and update `sync_scopes.inbox_cursor` in the same SQLite transaction.
2. Repeat pulls until `has_more = false` for the scope.
3. Apply the inbox for that scope in **one** SQLite transaction with `PRAGMA defer_foreign_keys = ON`, in dependency order (§6), then version order:
   - **Skip entities that have outbox entries in `pending`/`in_flight`.** Their canonical state will arrive in the push result, which always contains the full canonical row.
   - Upsert the row, set local `version`, replace lines/tag links for aggregates, and replace provisional revisions with the same `mutation_id`.
   - Tombstones: mark deleted locally (hidden from UI, kept for history).
4. Set `cursor = inbox_cursor` and clear the applied inbox rows. Commit.
5. Mark derived caches stale. Schedule recomputation, the on-device semantic duplicate detector (same account, equal amount, `local_date` within ±1 day, similar description/merchant → `duplicate_status = 'suspected'`), and categoriser training.

The inbox makes pulls crash-safe and keeps foreign keys satisfied even when a referenced row's latest version arrives after the referencing row.

### 10.4 Initial sync

A new device or a reinstall pulls from cursor 0 using the same mechanism. The UI shows progress (rows received). The app is usable as soon as the user scope and the first ledger page are applied, but totals carry an "Syncing…" indicator until `has_more = false`.

---

## 11. Bootstrap and ledger identity migration

Full account lifecycle flows (sign-in, sign-out, remote revocation, account deletion) are specified in [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md). This section defines the sync mechanics of bootstrap and local-to-cloud ledger migration.

### 11.1 First launch (local-only) and claiming an unclaimed account

1. On first launch in local-only mode, create the encrypted database `pfos_local.db` with its own SQLCipher key (`pfos.dbkey.local`) and generate a local `device_id` (UUIDv7) stored in `sync_state`.
2. Generate `local_ledger_id` (UUIDv7), insert the local `ledgers` row (`reporting_currency = 'PKR'`, device timezone defaulting to `Asia/Karachi`), and seed default categories with deterministic IDs `category:{local_ledger_id}:{slug}` (marking each seeded category with local flag `is_unmodified_seed = 1`, cleared on any user edit).
3. All writes append to `sync_outbox`. The sync engine stays **disabled** (outbox never drains) while in local-only mode.
4. **Account claim** (user signs in as `U`, `api.register_device_v1` returns **zero** active ledger memberships):
   - Export/promote `pfos_local.db` into `pfos_<slug(U)>.db` encrypted with `U`'s fresh dedicated 256-bit key (`sqlcipher_export`), re-encrypt local receipt files into `U`'s directory, stamp `sync_state.owner_user_id = U`, and set `user_settings.id = uuidv5("user_setting:{U}:{key}")`.
   - Call `api.claim_ledger_v1({ledger_id: local_ledger_id, name, reporting_currency, timezone, month_start_day, week_start})` — **preserving `local_ledger_id` verbatim**. The RPC creates `profiles`, `ledgers`, and the `owner` `ledger_members` row atomically (idempotent if retried with the same `ledger_id`).
   - Drop the redundant local `ledger`-creation outbox entry (already satisfied by `claim_ledger_v1`), verify integrity, and securely wipe `pfos_local.db` + `pfos.dbkey.local`.
   - Drain `sync_outbox` in batches of ≤ 100 mutations, then run a full pull.

### 11.2 Sign-in when the cloud already has a ledger (3 explicit choices)

If `api.register_device_v1` returns an existing cloud ledger `L_cloud` **and** `pfos_local.db` contains unsynced local data (`L_local`), the app **must never silently merge or overwrite**. It blocks sync and presents three explicit choices:

| Choice | Behaviour |
|---|---|
| **1. Merge local and cloud data** | Executes the atomic Ledger Identity Migration (§11.3) to re-key `L_local → L_cloud` into `pfos_<slug(U)>.db`, pushes the migrated outbox in batches of 100, pulls cloud state, and runs the on-device duplicate detector |
| **2. Replace local data with cloud data** | **Offers encrypted `.pfosbackup` / CSV export of `pfos_local.db` first** (mandatory prompt before wipe). Only after explicit confirmation does the app securely delete `pfos_local.db` (and its key + receipt files), open/create `pfos_<slug(U)>.db`, and run initial sync from `L_cloud` |
| **3. Cancel and keep local data unchanged** | Immediately signs out the Supabase session, clears transient auth tokens, leaves `pfos_local.db` and cloud data completely untouched, and returns the user to local-only mode |

If `pfos_local.db` has **no** user-created data (only untouched defaults), the app adopts `L_cloud` directly into `pfos_<slug(U)>.db` and runs initial sync without prompting. If `pfos_<slug(U)>.db` already exists on disk from a prior signed-in session of the same user `U` and `pfos_local.db` is empty, the app simply reopens `pfos_<slug(U)>.db` and resumes normal sync.

### 11.3 Ledger identity migration (`L_local → L_cloud`)

Re-keying a local-only ledger into an existing cloud ledger is performed by **copy-and-transform into `pfos_<slug(U)>.db`** inside a single atomic SQLite transaction (`pfos_local.db` stays read-only until commit succeeds).

**Step 1 — Build the deterministic ID map (`id_map: old_id → new_id`):**
Compute new IDs in strict topological order (because some deterministic IDs depend on other re-keyed IDs!):
1. **Ledger:** `L_local → L_cloud`
2. **Categories** (only rows where `slug IS NOT NULL`): `category:{L_local}:{slug}` → `category:{L_cloud}:{slug}`
3. **Merchants:** `merchant:{L_local}:{normalized_name}` → `merchant:{L_cloud}:{normalized_name}`
4. **Tags:** `tag:{L_local}:{normalized_name}` → `tag:{L_cloud}:{normalized_name}`
5. **Receipts:** `receipt:{L_local}:{content_hash}` → `receipt:{L_cloud}:{content_hash}`
6. **Budget items** *(transitive cascade!)*: for every `budget_item` whose `category_id` is in `id_map`, recompute `budget_item:{budget_id}:{new_category_id}`
7. **Budget period overrides** *(transitive cascade!)*: for every override whose `budget_item_id` is in `id_map`, recompute `budget_override:{new_budget_item_id}:{period_start}`
8. **User settings:** `user_setting:local:{key}` → `user_setting:{U}:{key}`

All UUIDv7 entities (`accounts`, custom `categories`, `transactions`, `transaction_lines`, `budgets`, `savings_goals`, `goal_contributions`, `recurring_rules`, `recurring_occurrences`, `categorization_rules`) keep their IDs; only their `ledger_id` and foreign/JSON references change.

**Step 2 — Pre-stage receipt files:**
Copy and re-encrypt every local receipt image from `receipts/local/` into `receipts/<slug(U)>/` under `U`'s receipt key (`pfos.rcptkey.<slug(U)>`), named by its new `receipt_id`. Do not delete source files yet.

**Step 3 — Atomic transform into `pfos_<slug(U)>.db` (`BEGIN IMMEDIATE`):**
1. Check `sync_state` for `migration_completed:{L_local}`. If present, skip directly to Step 4 (crash-recovery idempotency).
2. Insert/upsert all migrated domain rows into `pfos_<slug(U)>.db` with `ledger_id = L_cloud` and all primary keys, foreign keys, and **JSON-embedded IDs** rewritten via `id_map`:
   - `transaction_revisions.snapshot` (`ledger_id`, `merchant_id`, `tag_ids[]`, `lines[].category_id`)
   - `recurring_rules.tag_ids`
   - `categorization_rules.add_tag_ids`
   - Deterministic-PK collisions against pre-existing rows in `pfos_<slug(U)>.db` (merchants, tags, default categories, receipts) use `ON CONFLICT(id) DO NOTHING` when unmodified, or LWW by HLC when modified.
3. Rewrite `sync_outbox` rows from `pfos_local.db` and append them to `pfos_<slug(U)>.db`'s `sync_outbox`:
   - **Drop** the `ledger` creation/settings outbox entry (never silently overwrite `L_cloud`'s reporting currency, timezone, or name).
   - **Drop** outbox entries for default categories where `is_unmodified_seed = 1` (prevents a newly seeded local default category with a newer wall-clock HLC from overwriting a user's earlier cloud rename/recolor!). Keep outbox entries for user-edited default categories with `changed_fields` limited to the edited fields.
   - Rewrite `scope_id` (`L_local → L_cloud`, `local → U`), `entity_id` (via `id_map`), and all IDs inside `data` JSON. Ensure `base_version = null` on all migrated entries and preserve `parent_mutation_id` chains.
4. Run `PRAGMA foreign_key_check`. If **any** violation is returned, `ROLLBACK` immediately and abort with an actionable error (local data remains untouched).
5. Write `sync_state['migration_completed:' || L_local] = now()` and `COMMIT`.

**Step 4 — Idempotent cleanup:**
Securely delete `pfos_local.db`, `pfos.dbkey.local`, `receipts/local/`, and `pfos.rcptkey.local`. Start normal push (batches of 100) → pull → duplicate detector.

**Migration risk register:**

| Risk | Mitigation |
|---|---|
| Transitive deterministic-ID breakage (`budget_items` → `budget_period_overrides`) | Strict 8-step topological `id_map` (§11.3 Step 1) |
| Stale IDs hidden inside JSON columns (`snapshot`, `tag_ids`, `add_tag_ids`, `outbox.data`) | Explicit recursive JSON-field rewriter + integration test asserting zero occurrences of `L_local` or any `old_id` across the entire migrated DB |
| Unmodified local default categories overwriting customized cloud categories via newer HLC | `is_unmodified_seed` flag; unmodified seed outbox entries are dropped before push |
| Crash mid-migration leaving half-migrated DB or duplicated outbox | Read-only source + single atomic `BEGIN IMMEDIATE` transaction + `migration_completed:{L_local}` marker |
| FK violations during PK rewrites | Insert into target DB in topological dependency order + `PRAGMA foreign_key_check` before `COMMIT` |
| Natural-key UNIQUE collision on `merchants`/`tags`/`receipts` | Identical deterministic UUIDv5 PKs collapse naturally; server merges via LWW |

### 11.4 Device registration and sign-out

- **Device registration:** `api.register_device_v1({device_id, platform, os_version, model, app_version, protocol, schema})` runs after every sign-in and at most once per app launch before the first push/pull. Each user identity on a device has its own `device_id` (UUIDv7 stored in that user's DB) so multiple users on one phone never collide or correlate. The RPC upserts `devices` and returns `{config, memberships, server_time, server_hlc, revoked}` (fails with `PF110` if revoked).
- **Sign-out:** **Signing out never deletes local financial data** (ADR-0021). If the outbox is non-empty, warn the user that N changes have not synced yet. On sign-out, close `pfos_<slug(U)>.db`, clear in-memory caches, clear the Supabase session, cancel `U`'s scheduled OS notifications, and clear the home-screen widget snapshot. `pfos_<slug(U)>.db` remains encrypted at rest and resumes cleanly if `U` signs back in. Wiping local data is a separate explicit action that always offers export first ([authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) §5).

---

## 12. Scheduling

| Trigger | Behaviour |
|---|---|
| Local write | Debounced 3 s, then push → pull |
| App foreground | Immediate push → pull |
| Connectivity regained (NetInfo) | Immediate push → pull |
| Foreground timer | Every 60 s if the outbox is non-empty, otherwise every 5 min |
| Background task (`expo-background-task`) | Opportunistic push → pull, plus recurring materialisation and widget refresh. **Never relied on** |
| Pull-to-refresh / "Sync now" | Immediate |

- **Single flight:** one sync run at a time. Triggers during a run set a "run again" flag.
- **Backoff:** full-jitter exponential (base 2 s, ×2, cap 5 min) for network/5xx/retryable errors. Supabase project paused or unreachable for more than 3 attempts → status "Cloud unavailable", retry every 15 min and on foreground.
- **Order:** push (until the outbox is empty or blocked) → pull all scopes → apply → recompute caches → refresh widget snapshot.
- **Status surfaced to the UI:** `idle`, `syncing`, `offline`, `cloud_unavailable`, `needs_sign_in`, `upgrade_required`, `error`, plus pending count and open conflicts count.

---

## 13. Error codes

PostgREST surfaces exceptions raised in RPCs with SQLSTATE `PFnnn` as the error `code`.

**Top-level (whole call fails)**

| Code | Name | Retry | Client behaviour |
|---|---|---|---|
| `PF100` | `upgrade_required` | no | Stop syncing, keep working offline, show update prompt (GitHub Releases link) |
| `PF101` | `maintenance` | yes (later) | Back off 15 min |
| `PF102` | `resync_required` | yes (full pull) | Cursor older than tombstone horizon; push outbox first, then reset scope cursor to 0 and re-pull |
| `PF110` | `device_revoked` | no | Sign out on this device. Offer encrypted export before wiping local copy |
| `PF111` | `device_unknown` | yes | Call `register_device_v1`, retry |
| `PF120` | `payload_too_large` | yes | Halve the batch |
| `PF121` | `batch_too_large` | yes | Halve the batch |
| `PF130` | `rate_limited` | yes | Back off |
| `PF140` | `malformed_request` | no | Log (scrubbed), surface "sync error" |
| HTTP 401 | expired JWT | yes | Refresh once. If that fails → `needs_sign_in` |
| HTTP 5xx / network | — | yes | Backoff |

**Per mutation (`error.code` in `rejected`)**

| Code | Name | Retryable |
|---|---|---|
| `PF200` | `validation_failed` (with `path`) | no |
| `PF201` | `invariant_violated` | no |
| `PF202` | `missing_reference` | yes (may resolve when a dependency syncs) |
| `PF203` | `immutable_field` | no |
| `PF204` | `not_found` | no |
| `PF205` | `scope_forbidden` | no |
| `PF206` | `clock_skew` | yes |
| `PF207` | `entity_not_writable` | no |
| `PF208` | `reporting_amount_mismatch` | no |
| `PF209` | `quota_exceeded` | no |
| `PF210` | `parent_mutation_rejected` | yes (after parent fixed) |
| `PF299` | `internal` | yes |

---

## 14. Hybrid Logical Clock

**Format** (lexicographic order = causal/time order):

```text
TTTTTTTTTTTTTTT-CCCCC-NNNNNNNNNNNNNNNN
└ 15-digit ms ┘ └cnt┘ └ 16 hex node id ┘
```

- `T`: physical milliseconds since the Unix epoch, zero-padded to 15 digits.
- `C`: logical counter 00000–99999.
- `N`: the **last** 16 hex digits of the `device_id` (the random part of the UUIDv7). The server uses `0000000000000000`.

**Rules**
- *Tick (local event):* `T' = max(T_last, now)`. If `T' == T_last` then `C' = C_last + 1`, else `C' = 0`.
- *Receive (server_hlc in responses):* `T' = max(T_last, T_remote, now)`. Counter per the standard HLC receive rule.
- Persisted in `sync_state` after every tick (inside the write transaction).
- Counter overflow → wait 1 ms.
- The server rejects HLCs more than 5 min ahead of server time (`PF206`). A client whose clock is behind still works: it adopts server time through receive.

HLCs **only** break ties between concurrent LWW edits. Ordering of committed history is always the server `version`.

---

## 15. Versioning and evolution

- `protocol` changes only for incompatible wire changes. A new protocol means new RPC names (`*_v2`). `v1` RPCs stay available until `min_protocol` is raised.
- `schema` increments with every server data-model migration. Rules within a protocol version:
  - **Additive only:** new nullable columns or columns with defaults, new enum values, new entities, new tables.
  - Server migrations deploy **before** the app release that uses them.
  - Old clients keep working: they never send new fields (only `changed_fields` are applied), and new fields arrive in pulled rows and are kept in the local `extra` column until the app understands them.
  - New enum values that an old client can't render are shown as "Other" and are read-only on that client.
- `app_config.min_protocol` / `min_schema` let the server retire old clients with `PF100`. Their outbox is preserved and drains after the update.
- **Tombstone horizon:** tombstones are retained at least 1 year. If a client's cursor is older than the oldest retained horizon, the server responds `PF100`-style `resync_required` (reserved code `PF102`) and the client performs a full re-sync (outbox first).

---

## 16. Limits

| Limit | Value |
|---|---|
| Mutations per push | ≤ 100 |
| Push body | ≤ 512 KiB |
| Single entity payload | ≤ 64 KiB |
| Lines per transaction | ≤ 50 |
| Pull `limit` | default 500, max 1,000 |
| `sync_mutations` retention | 90 days |
| HLC future skew tolerance | 5 min |

---

## 17. Security considerations

- RPCs run as `pfos_sync` with forced RLS. They also re-check `auth.uid()` and scope membership explicitly (ADR-0016).
- Server-managed fields from clients are ignored. `created_by`/`updated_by`/`actor_user_id` always come from `auth.uid()`.
- Payloads are size-capped and schema-validated before any row lock is taken.
- Error messages never echo other users' data. Validation `path` only references the caller's payload.
- Sync logs on the device are scrubbed: entity names, IDs, counts and codes only. No amounts, descriptions or notes.

---

## 18. Verification plan

| Layer | Method | Must prove |
|---|---|---|
| Merge function | Unit + property tests (fast-check) on a pure TS model of §8 | Determinism, convergent edits produce no conflicts, protected divergence always yields a conflict |
| Multi-device simulation | Property test: 2–4 simulated devices + simulated server, random ops, random partitions, duplicated/reordered/lost messages, clock skew ±10 min, crashes mid-push | **Convergence** after quiescence. **No lost protected edit** (each one is either applied or inside an open/resolved conflict). **No duplicates** for deterministic entities. Invariants always hold. Revisions are contiguous 1..n |
| Server parity | Same scenario corpus replayed against a local Supabase stack (Podman) via pgTAP + integration harness | The TS model and the plpgsql implementation produce identical results |
| RLS | pgTAP | Cross-user isolation, no direct table access, immutable revisions |
| Cursor safety | Concurrency test: parallel pushes to one scope while pulling | No pulled cursor ever skips a committed row |
| Crash safety | Kill the app between outbox write, push, inbox write and apply | No loss, no double application |

---

## 19. Deferred (designed, not in V1)

- Supabase Realtime broadcast "poke" per scope to trigger near-instant pulls on other online devices (free tier, hint only).
- Receipt image upload/download (ADR-0026).
- Multi-member ledgers: invites, roles `editor`/`viewer` ([data-model.md](data-model.md) §13).
