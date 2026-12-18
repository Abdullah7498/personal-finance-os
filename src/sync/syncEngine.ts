import type { SupabaseClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';

import type { Uuid } from '@/core/ids';
import type { LocalFinanceRuntime } from '@/data/localRuntime';
import type { OutboxEntry } from '@/data/repositories';
import { logger } from '@/lib/logger';
import {
  hydrateRemoteReceiptsFromR2,
  syncLocalReceiptsToR2,
  type ReceiptSyncFileIO,
} from './receiptSync';

export const SYNC_PROTOCOL_VERSION = 1;
export const SYNC_SCHEMA_VERSION = 6;
export const MAX_PUSH_BATCH_SIZE = 100;

export interface RemoteLedgerMembership {
  readonly ledger_id: string;
  readonly name: string;
  readonly reporting_currency: string;
  readonly role: string;
}

export interface SyncPushItemResult {
  readonly mutation_id: string;
  readonly status: 'applied' | 'duplicate' | 'rejected';
  readonly version: number | null;
  readonly conflict_id: string | null;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
  } | null;
}

export interface SyncPullChange {
  readonly entity: string;
  readonly entity_id: string;
  readonly version: number;
  readonly row: Record<string, unknown> | null;
}

export interface SyncPullScopeResponse {
  readonly type: 'user' | 'ledger';
  readonly id: string;
  readonly changes: readonly SyncPullChange[];
  readonly next_cursor: number;
  readonly has_more: boolean;
}

export interface SyncRunSummary {
  readonly pushedCount: number;
  readonly pulledCount: number;
  readonly uploadedReceiptsCount: number;
  readonly downloadedReceiptsCount: number;
  readonly conflictCount: number;
  readonly rejectedCount: number;
  readonly remainingOutboxCount: number;
  readonly syncedAtMs: number;
}

function isoStringOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

function epochMsOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function computeBackoffMs(attempts: number): number {
  const exp = Math.min(attempts, 7);
  return Math.min(300_000, 2_000 * 2 ** exp);
}

/**
 * Normalizes a local outbox entry into the exact `api.sync_push_v1` wire payload.
 * Ensures epoch-ms timestamps convert cleanly to ISO strings and strips non-R2 local URIs
 * from `receipt.storage_path`.
 */
export function mapOutboxEntryToServerMutation(
  entry: OutboxEntry,
  userId: string,
): Record<string, unknown> {
  const parsed = JSON.parse(entry.data) as Record<string, unknown>;
  const data: Record<string, unknown> = { ...parsed };

  if (entry.scopeType === 'ledger' && typeof data.ledger_id !== 'string') {
    data.ledger_id = entry.scopeId;
  }

  for (const tsField of [
    'created_at',
    'updated_at',
    'deleted_at',
    'archived_at',
    'occurred_at',
    'captured_at',
    'achieved_at',
  ]) {
    if (tsField in data && typeof data[tsField] === 'number') {
      data[tsField] = isoStringOrNull(data[tsField]);
    }
  }

  if (entry.entity === 'receipt') {
    const expectedPrefix = `users/${userId.toLowerCase()}/receipts/`;
    if (typeof data.storage_path === 'string' && !data.storage_path.startsWith(expectedPrefix)) {
      data.storage_path = null;
    }
  }

  if (entry.entity === 'goal_contribution' && entry.op !== 'delete') {
    if (data.fx_rate_to_goal === undefined) {
      data.fx_rate_to_goal = '1';
    }
    if (data.goal_amount_minor === undefined && data.amount_minor !== undefined) {
      data.goal_amount_minor = data.amount_minor;
    }
    if (data.currency_code === undefined) {
      data.currency_code = 'PKR';
    }
    if (data.contributed_on === undefined) {
      data.contributed_on = new Date().toISOString().slice(0, 10);
    }
  }

  return {
    mutation_id: entry.mutationId,
    ...(entry.parentMutationId ? { parent_mutation_id: entry.parentMutationId } : {}),
    scope: { type: entry.scopeType, id: entry.scopeId },
    entity: entry.entity,
    entity_id: entry.entityId,
    op: entry.op,
    base_version: entry.baseVersion,
    hlc: entry.hlc,
    changed_fields: entry.changedFields,
    field_hlcs: entry.fieldHlcs,
    data,
  };
}

export async function ensureDeviceRegistered(
  supabase: SupabaseClient,
  deviceId: string,
): Promise<{
  readonly memberships: readonly RemoteLedgerMembership[];
  readonly serverTime: string | null;
}> {
  const platform = Platform.OS === 'ios' ? 'ios' : 'android';
  const { data, error } = await supabase.schema('api').rpc('register_device_v1', {
    req: {
      device_id: deviceId,
      platform,
      app_version: '0.1.0',
      protocol: SYNC_PROTOCOL_VERSION,
      schema: SYNC_SCHEMA_VERSION,
    },
  });
  if (error) {
    throw new Error(error.message);
  }
  const payload = (data ?? {}) as {
    memberships?: RemoteLedgerMembership[];
    ledger_memberships?: RemoteLedgerMembership[];
    server_time?: string;
  };
  const rawMemberships = payload.memberships ?? payload.ledger_memberships;
  return {
    memberships: Array.isArray(rawMemberships) ? rawMemberships : [],
    serverTime: typeof payload.server_time === 'string' ? payload.server_time : null,
  };
}

export async function claimLedgerOnServer(
  supabase: SupabaseClient,
  params: {
    readonly ledgerId: string;
    readonly deviceId: string;
    readonly name: string;
    readonly reportingCurrency: string;
  },
): Promise<void> {
  const { error } = await supabase.schema('api').rpc('claim_ledger_v1', {
    req: {
      ledger_id: params.ledgerId,
      device_id: params.deviceId,
      name: params.name,
      reporting_currency: params.reportingCurrency,
    },
  });
  if (error) {
    throw new Error(error.message);
  }
}

export async function pushPendingOutbox(params: {
  readonly supabase: SupabaseClient;
  readonly runtime: LocalFinanceRuntime;
  readonly deviceId: string;
  readonly userId: string;
  readonly nowMs?: () => number;
  readonly ignoreBackoff?: boolean;
}): Promise<{
  readonly pushedCount: number;
  readonly conflictCount: number;
  readonly rejectedCount: number;
}> {
  const nowMs = params.nowMs ?? (() => Date.now());
  params.runtime.outboxRepo.recoverStuckInFlight();

  let pushedCount = 0;
  let conflictCount = 0;
  let rejectedCount = 0;
  let isFirstPass = true;

  for (;;) {
    const now = nowMs();
    const batch = params.runtime.outboxRepo.listPendingBatch({
      maxCount: MAX_PUSH_BATCH_SIZE,
      nowMs: now,
      ignoreBackoff: isFirstPass && Boolean(params.ignoreBackoff),
    });
    isFirstPass = false;
    if (batch.length === 0) {
      break;
    }

    const batchIds = batch.map((e) => e.mutationId);
    params.runtime.outboxRepo.markInFlight(batchIds);

    try {
      const mutations = batch.map((entry) => mapOutboxEntryToServerMutation(entry, params.userId));
      const { data, error } = await params.supabase.schema('api').rpc('sync_push_v1', {
        req: {
          protocol: SYNC_PROTOCOL_VERSION,
          schema: SYNC_SCHEMA_VERSION,
          device_id: params.deviceId,
          mutations,
        },
      });
      if (error) {
        for (const entry of batch) {
          params.runtime.outboxRepo.markRetryableFailure(
            entry.mutationId,
            error.code ?? 'RPC_ERROR',
            now + computeBackoffMs(entry.attempts),
          );
        }
        break;
      }

      const response = (data ?? {}) as { results?: readonly SyncPushItemResult[] };
      const results = Array.isArray(response.results) ? response.results : [];
      const resultById = new Map(results.map((r) => [r.mutation_id, r]));

      const batchHadRetryableFailure = batch.some((entry) => {
        const res = resultById.get(entry.mutationId);
        return Boolean(res?.error?.retryable);
      });

      for (const entry of batch) {
        const res = resultById.get(entry.mutationId);
        if (!res) {
          params.runtime.outboxRepo.markRetryableFailure(
            entry.mutationId,
            'MISSING_RESULT',
            now + computeBackoffMs(entry.attempts),
          );
          continue;
        }
        if (res.status === 'applied' || res.status === 'duplicate') {
          params.runtime.outboxRepo.markDone([entry.mutationId]);
          pushedCount += 1;
          if (res.conflict_id) {
            conflictCount += 1;
          }
          if (typeof res.version === 'number') {
            updateLocalEntityVersion(
              params.runtime,
              entry.entity,
              entry.entityId,
              res.version,
              now,
            );
          }
        } else if (
          res.error?.retryable ||
          (batchHadRetryableFailure && res.error?.code === '23503')
        ) {
          params.runtime.outboxRepo.markRetryableFailure(
            entry.mutationId,
            res.error.code,
            now + computeBackoffMs(entry.attempts),
          );
        } else {
          params.runtime.outboxRepo.markRejected(entry.mutationId, res.error?.code ?? 'REJECTED');
          rejectedCount += 1;
          logger.warn('sync.push', 'mutation_rejected', {
            entity: entry.entity,
            code: res.error?.code ?? 'REJECTED',
          });
        }
      }
    } catch (err) {
      for (const entry of batch) {
        params.runtime.outboxRepo.markRetryableFailure(
          entry.mutationId,
          'NETWORK_ERROR',
          now + computeBackoffMs(entry.attempts),
        );
      }
      logger.warn('sync.push', 'batch_network_error', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      break;
    }
  }

  return { pushedCount, conflictCount, rejectedCount };
}

function updateLocalEntityVersion(
  runtime: LocalFinanceRuntime,
  entity: string,
  entityId: string,
  version: number,
  now: number,
): void {
  const tableMap: Record<string, string> = {
    ledger: 'ledgers',
    account: 'accounts',
    category: 'categories',
    transaction: 'transactions',
    budget: 'budgets',
    budget_item: 'budget_items',
    budget_period_override: 'budget_period_overrides',
    savings_goal: 'savings_goals',
    goal_contribution: 'goal_contributions',
    receipt: 'receipts',
    reservation: 'reservations',
  };
  const table = tableMap[entity];
  if (!table) {
    return;
  }
  runtime.db.driver.run(`UPDATE ${table} SET version = ?, updated_at = ? WHERE id = ?;`, [
    version,
    now,
    entityId,
  ]);
}

function getLedgerSyncCursor(runtime: LocalFinanceRuntime, ledgerId: string): number {
  const row = runtime.db.driver.getFirst<{ cursor: number }>(
    `SELECT cursor FROM sync_scopes WHERE scope_type = 'ledger' AND scope_id = ?;`,
    [ledgerId],
  );
  return row ? Number(row.cursor) : 0;
}

function upsertLedgerSyncCursor(
  runtime: LocalFinanceRuntime,
  ledgerId: string,
  cursor: number,
  now: number,
): void {
  runtime.db.driver.run(
    `INSERT INTO sync_scopes (scope_type, scope_id, cursor, inbox_cursor, last_pull_at, status)
     VALUES ('ledger', ?, ?, 0, ?, 'idle')
     ON CONFLICT (scope_type, scope_id) DO UPDATE SET
       cursor = excluded.cursor,
       last_pull_at = excluded.last_pull_at,
       status = 'idle';`,
    [ledgerId, cursor, now],
  );
}

function applySinglePulledChange(
  runtime: LocalFinanceRuntime,
  change: SyncPullChange,
  fallbackDeviceId: string,
): void {
  const row = change.row;
  if (!row) {
    return;
  }
  const driver = runtime.db.driver;
  const nowFallback = Date.now();
  const createdAt = epochMsOrNull(row.created_at) ?? nowFallback;
  const updatedAt = epochMsOrNull(row.updated_at) ?? nowFallback;
  const deletedAt = epochMsOrNull(row.deleted_at);
  const version = typeof row.version === 'number' ? row.version : change.version;
  const originDeviceId = String(row.origin_device_id ?? fallbackDeviceId);

  switch (change.entity) {
    case 'ledger': {
      driver.run(
        `INSERT INTO ledgers (id, name, reporting_currency, kind, timezone, week_start, month_start_day, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           reporting_currency = excluded.reporting_currency,
           kind = excluded.kind,
           timezone = excluded.timezone,
           week_start = excluded.week_start,
           month_start_day = excluded.month_start_day,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.name ?? 'Personal'),
          String(row.reporting_currency ?? 'PKR'),
          String(row.kind ?? 'personal'),
          String(row.timezone ?? 'Asia/Karachi'),
          Number(row.week_start ?? 1),
          Number(row.month_start_day ?? 1),
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'account': {
      const extraObj =
        row.billing_cycle_day !== null && row.billing_cycle_day !== undefined
          ? {
              billing_cycle_day: row.billing_cycle_day,
              ...(row.payment_due_day !== null && row.payment_due_day !== undefined
                ? { payment_due_day: row.payment_due_day }
                : {}),
            }
          : row.payment_due_day !== null && row.payment_due_day !== undefined
            ? { payment_due_day: row.payment_due_day }
            : null;
      driver.run(
        `INSERT INTO accounts (id, ledger_id, name, kind, currency_code, institution, include_in_net_worth, credit_limit_minor, icon, color, notes, sort_key, archived_at, deleted_at, origin_device_id, extra, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           currency_code = excluded.currency_code,
           institution = excluded.institution,
           include_in_net_worth = excluded.include_in_net_worth,
           credit_limit_minor = excluded.credit_limit_minor,
           icon = excluded.icon,
           color = excluded.color,
           notes = excluded.notes,
           sort_key = excluded.sort_key,
           archived_at = excluded.archived_at,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           extra = excluded.extra,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.name),
          String(row.kind),
          String(row.currency_code),
          (row.institution as string | null) ?? null,
          row.include_in_net_worth === false ? 0 : 1,
          row.credit_limit_minor !== null && row.credit_limit_minor !== undefined
            ? String(row.credit_limit_minor)
            : null,
          (row.icon as string | null) ?? null,
          (row.color as string | null) ?? null,
          (row.notes as string | null) ?? null,
          String(row.sort_key ?? 'a0'),
          epochMsOrNull(row.archived_at),
          deletedAt,
          originDeviceId,
          extraObj ? JSON.stringify(extraObj) : null,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'category': {
      const slugVal = (row.slug as string | null) ?? null;
      let collidedOldCatId: string | null = null;
      if (slugVal) {
        const existingSlug = driver.getFirst<{ id: string }>(
          'SELECT id FROM categories WHERE ledger_id = ? AND slug = ?;',
          [String(row.ledger_id), slugVal],
        );
        if (existingSlug && existingSlug.id !== String(row.id)) {
          collidedOldCatId = existingSlug.id;
          driver.run('UPDATE categories SET slug = NULL WHERE id = ?;', [collidedOldCatId]);
        }
      }
      driver.run(
        `INSERT INTO categories (id, ledger_id, parent_id, name, slug, kind, icon, color, is_system, sort_key, archived_at, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           parent_id = excluded.parent_id,
           name = excluded.name,
           slug = excluded.slug,
           kind = excluded.kind,
           icon = excluded.icon,
           color = excluded.color,
           is_system = excluded.is_system,
           sort_key = excluded.sort_key,
           archived_at = excluded.archived_at,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          (row.parent_id as string | null) ?? null,
          String(row.name),
          (row.slug as string | null) ?? null,
          String(row.kind),
          String(row.icon ?? 'circle'),
          String(row.color ?? '#10B981'),
          row.is_system ? 1 : 0,
          String(row.sort_key ?? 'a0'),
          epochMsOrNull(row.archived_at),
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      if (collidedOldCatId) {
        const newCatId = String(row.id);
        driver.run('UPDATE transaction_lines SET category_id = ? WHERE category_id = ?;', [
          newCatId,
          collidedOldCatId,
        ]);
        driver.run('UPDATE budget_items SET category_id = ? WHERE category_id = ?;', [
          newCatId,
          collidedOldCatId,
        ]);
        driver.run('UPDATE categories SET parent_id = ? WHERE parent_id = ?;', [
          newCatId,
          collidedOldCatId,
        ]);
        driver.run('UPDATE merchants SET default_category_id = ? WHERE default_category_id = ?;', [
          newCatId,
          collidedOldCatId,
        ]);
        driver.run(
          `DELETE FROM sync_outbox WHERE entity = 'category' AND entity_id = ?
          AND status <> 'in_flight' AND EXISTS (
            SELECT 1 FROM categories WHERE id = ? AND version = 0 AND is_unmodified_seed = 1
          );`,
          [collidedOldCatId, collidedOldCatId],
        );
        driver.run('DELETE FROM categories WHERE id = ?;', [collidedOldCatId]);

        const outboxRows = driver.getAll<{ seq: number; data: string }>(
          'SELECT seq, data FROM sync_outbox;',
        );
        let remappedAnyOutbox = false;
        for (const ob of outboxRows) {
          let changed = false;
          try {
            const parsed = JSON.parse(ob.data) as Record<string, unknown>;
            for (const key of ['category_id', 'default_category_id', 'parent_id']) {
              if (parsed[key] === collidedOldCatId) {
                parsed[key] = newCatId;
                changed = true;
              }
            }
            if (Array.isArray(parsed.lines)) {
              for (const line of parsed.lines as Record<string, unknown>[]) {
                if (line.category_id === collidedOldCatId) {
                  line.category_id = newCatId;
                  changed = true;
                }
              }
            }
            if (changed) {
              remappedAnyOutbox = true;
              driver.run(
                `UPDATE sync_outbox
                 SET data = ?, status = 'pending', next_attempt_at = NULL, last_error_code = NULL
                 WHERE seq = ?;`,
                [JSON.stringify(parsed), ob.seq],
              );
            }
          } catch {
            // ignore non-JSON rows
          }
        }
        if (remappedAnyOutbox) {
          driver.run(
            `UPDATE sync_outbox
             SET status = 'pending', next_attempt_at = NULL, last_error_code = NULL
             WHERE status = 'rejected' AND last_error_code = '23503';`,
          );
        }
      }
      break;
    }
    case 'transaction': {
      const occurredAt = epochMsOrNull(row.occurred_at) ?? createdAt;
      driver.run(
        `INSERT INTO transactions (id, ledger_id, type, status, occurred_at, local_date, timezone, description, notes, merchant_id, source, origin_device_id, revision, deleted_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           type = excluded.type,
           status = excluded.status,
           occurred_at = excluded.occurred_at,
           local_date = excluded.local_date,
           timezone = excluded.timezone,
           description = excluded.description,
           notes = excluded.notes,
           merchant_id = excluded.merchant_id,
           source = excluded.source,
           origin_device_id = excluded.origin_device_id,
           revision = excluded.revision,
           deleted_at = excluded.deleted_at,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.type),
          String(row.status ?? 'cleared'),
          occurredAt,
          String(row.local_date),
          String(row.timezone ?? 'Asia/Karachi'),
          (row.description as string | null) ?? null,
          (row.notes as string | null) ?? null,
          (row.merchant_id as string | null) ?? null,
          String(row.source ?? 'manual'),
          String(row.origin_device_id ?? fallbackDeviceId),
          Number(row.revision ?? 1),
          deletedAt,
          version,
          createdAt,
          updatedAt,
        ],
      );
      if (Array.isArray(row.lines)) {
        driver.run('DELETE FROM transaction_lines WHERE transaction_id = ?;', [String(row.id)]);
        for (const lineRaw of row.lines as Record<string, unknown>[]) {
          driver.run(
            `INSERT INTO transaction_lines (id, ledger_id, transaction_id, position, role, account_id, category_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor, memo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
            [
              String(lineRaw.id),
              String(row.ledger_id),
              String(row.id),
              Number(lineRaw.position ?? 0),
              String(lineRaw.role ?? 'primary'),
              String(lineRaw.account_id),
              (lineRaw.category_id as string | null) ?? null,
              String(lineRaw.amount_minor),
              String(lineRaw.currency_code),
              String(lineRaw.reporting_currency),
              String(lineRaw.fx_rate ?? '1'),
              String(lineRaw.fx_rate_source ?? 'identity'),
              String(lineRaw.fx_rate_date ?? String(row.local_date)),
              String(lineRaw.reporting_amount_minor),
              (lineRaw.memo as string | null) ?? null,
            ],
          );
        }
      }
      break;
    }
    case 'budget': {
      driver.run(
        `INSERT INTO budgets (id, ledger_id, name, period, currency_code, rollover, overall_limit_minor, starts_on, ends_on, archived_at, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           period = excluded.period,
           currency_code = excluded.currency_code,
           rollover = excluded.rollover,
           overall_limit_minor = excluded.overall_limit_minor,
           starts_on = excluded.starts_on,
           ends_on = excluded.ends_on,
           archived_at = excluded.archived_at,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.name),
          String(row.period ?? row.period_type ?? 'monthly'),
          String(row.currency_code ?? 'PKR'),
          String(row.rollover ?? 'none'),
          row.overall_limit_minor !== null && row.overall_limit_minor !== undefined
            ? String(row.overall_limit_minor)
            : null,
          String(row.starts_on ?? '2026-01-01'),
          (row.ends_on as string | null) ?? null,
          epochMsOrNull(row.archived_at),
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'budget_item': {
      driver.run(
        `INSERT INTO budget_items (id, ledger_id, budget_id, category_id, amount_minor, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           budget_id = excluded.budget_id,
           category_id = excluded.category_id,
           amount_minor = excluded.amount_minor,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.budget_id),
          String(row.category_id),
          String(row.amount_minor),
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'reservation': {
      driver.run(
        `INSERT INTO reservations (id, ledger_id, account_id, name, amount_minor, remind_on, created_at, updated_at, deleted_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, name = excluded.name,
           amount_minor = excluded.amount_minor, remind_on = excluded.remind_on,
           updated_at = excluded.updated_at, deleted_at = excluded.deleted_at, version = excluded.version
         WHERE reservations.ledger_id = excluded.ledger_id;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.account_id),
          String(row.name),
          String(row.amount_minor),
          (row.remind_on as string | null) ?? null,
          createdAt,
          updatedAt,
          deletedAt,
          version,
        ],
      );
      break;
    }
    case 'savings_goal': {
      driver.run(
        `INSERT INTO savings_goals (id, ledger_id, name, currency_code, target_amount_minor, starting_amount_minor, target_date, linked_account_id, tracking, status, icon, color, notes, achieved_at, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           currency_code = excluded.currency_code,
           target_amount_minor = excluded.target_amount_minor,
           starting_amount_minor = excluded.starting_amount_minor,
           target_date = excluded.target_date,
           linked_account_id = excluded.linked_account_id,
           tracking = excluded.tracking,
           status = excluded.status,
           icon = excluded.icon,
           color = excluded.color,
           notes = excluded.notes,
           achieved_at = excluded.achieved_at,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.name),
          String(row.currency_code ?? 'PKR'),
          String(row.target_amount_minor),
          String(row.starting_amount_minor ?? '0'),
          (row.target_date as string | null) ?? null,
          (row.linked_account_id as string | null) ?? null,
          String(row.tracking ?? row.tracking_mode ?? 'contributions'),
          String(row.status ?? 'active'),
          (row.icon as string | null) ?? null,
          (row.color as string | null) ?? null,
          (row.notes as string | null) ?? null,
          epochMsOrNull(row.achieved_at),
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'goal_contribution': {
      driver.run(
        `INSERT INTO goal_contributions (id, ledger_id, goal_id, amount_minor, currency_code, fx_rate_to_goal, goal_amount_minor, contributed_on, transaction_id, note, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           goal_id = excluded.goal_id,
           amount_minor = excluded.amount_minor,
           currency_code = excluded.currency_code,
           fx_rate_to_goal = excluded.fx_rate_to_goal,
           goal_amount_minor = excluded.goal_amount_minor,
           contributed_on = excluded.contributed_on,
           transaction_id = excluded.transaction_id,
           note = excluded.note,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          String(row.goal_id),
          String(row.amount_minor),
          String(row.currency_code ?? 'PKR'),
          String(row.fx_rate_to_goal ?? '1'),
          String(row.goal_amount_minor ?? row.amount_minor),
          String(row.contributed_on),
          (row.transaction_id as string | null) ?? null,
          (row.note as string | null) ?? null,
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    case 'receipt': {
      const capturedAt = epochMsOrNull(row.captured_at) ?? createdAt;
      driver.run(
        `INSERT INTO receipts (id, ledger_id, transaction_id, content_hash, mime, byte_size, width, height, captured_at, ocr_engine, ocr_status, ocr_text, parsed, parse_version, storage_path, local_uri, local_present, deleted_at, origin_device_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           transaction_id = excluded.transaction_id,
           content_hash = excluded.content_hash,
           mime = excluded.mime,
           byte_size = excluded.byte_size,
           width = excluded.width,
           height = excluded.height,
           captured_at = excluded.captured_at,
           ocr_engine = excluded.ocr_engine,
           ocr_status = excluded.ocr_status,
           ocr_text = excluded.ocr_text,
           parsed = excluded.parsed,
           parse_version = excluded.parse_version,
           storage_path = excluded.storage_path,
           deleted_at = excluded.deleted_at,
           origin_device_id = excluded.origin_device_id,
           version = excluded.version,
           updated_at = excluded.updated_at;`,
        [
          String(row.id),
          String(row.ledger_id),
          (row.transaction_id as string | null) ?? null,
          String(row.content_hash),
          String(row.mime ?? 'image/jpeg'),
          Number(row.byte_size ?? 0),
          Number(row.width ?? 0),
          Number(row.height ?? 0),
          capturedAt,
          (row.ocr_engine as string | null) ?? null,
          String(row.ocr_status ?? 'done'),
          (row.ocr_text as string | null) ?? null,
          row.parsed ? JSON.stringify(row.parsed) : null,
          typeof row.parse_version === 'number' ? row.parse_version : null,
          (row.storage_path as string | null) ?? null,
          deletedAt,
          originDeviceId,
          version,
          createdAt,
          updatedAt,
        ],
      );
      break;
    }
    default:
      break;
  }
}

export async function pullRemoteChanges(params: {
  readonly supabase: SupabaseClient;
  readonly runtime: LocalFinanceRuntime;
  readonly deviceId: string;
  readonly ledgerId: string;
  readonly nowMs?: () => number;
}): Promise<number> {
  const nowMs = params.nowMs ?? (() => Date.now());
  let cursor = getLedgerSyncCursor(params.runtime, params.ledgerId);
  let pulledCount = 0;

  for (let page = 0; page < 20; page += 1) {
    const { data, error } = await params.supabase.schema('api').rpc('sync_pull_v1', {
      req: {
        device_id: params.deviceId,
        limit: 250,
        scopes: [{ type: 'ledger', id: params.ledgerId, cursor }],
      },
    });
    if (error) {
      throw new Error(error.message);
    }
    const payload = (data ?? {}) as { scopes?: readonly SyncPullScopeResponse[] };
    const scope = payload.scopes?.[0];
    if (!scope) {
      break;
    }

    if (scope.changes.length > 0) {
      params.runtime.db.driver.withImmediateTransaction(() => {
        for (const change of scope.changes) {
          applySinglePulledChange(params.runtime, change, params.deviceId);
        }
        upsertLedgerSyncCursor(params.runtime, params.ledgerId, scope.next_cursor, nowMs());
      });
      pulledCount += scope.changes.length;
    } else if (scope.next_cursor > cursor) {
      upsertLedgerSyncCursor(params.runtime, params.ledgerId, scope.next_cursor, nowMs());
    }

    cursor = scope.next_cursor;
    if (!scope.has_more) {
      break;
    }
  }

  params.runtime.categoryRepo.mergeLocalSeedDuplicates(params.ledgerId as Uuid);
  return pulledCount;
}

function rekeyLocalLedgerId(
  runtime: LocalFinanceRuntime,
  oldLedgerId: string,
  newLedgerId: string,
): void {
  if (oldLedgerId === newLedgerId) {
    return;
  }
  const driver = runtime.db.driver;
  driver.withImmediateTransaction(() => {
    driver.run(
      `INSERT OR IGNORE INTO ledgers (id, name, reporting_currency, kind, timezone, week_start, month_start_day, version, created_at, updated_at, origin_device_id)
       SELECT ?, name, reporting_currency, kind, timezone, week_start, month_start_day, 0, created_at, updated_at, origin_device_id
       FROM ledgers WHERE id = ?;`,
      [newLedgerId, oldLedgerId],
    );

    // Reconcile any slug collisions between oldLedgerId and newLedgerId categories cleanly
    const catRemap = new Map<string, string>();
    const oldCats = driver.getAll<{ id: string; slug: string | null }>(
      'SELECT id, slug FROM categories WHERE ledger_id = ?;',
      [oldLedgerId],
    );
    for (const oldCat of oldCats) {
      if (!oldCat.slug) {
        continue;
      }
      const existingNew = driver.getFirst<{ id: string }>(
        'SELECT id FROM categories WHERE ledger_id = ? AND slug = ?;',
        [newLedgerId, oldCat.slug],
      );
      if (existingNew && existingNew.id !== oldCat.id) {
        catRemap.set(oldCat.id, existingNew.id);
        driver.run('UPDATE transaction_lines SET category_id = ? WHERE category_id = ?;', [
          existingNew.id,
          oldCat.id,
        ]);
        driver.run('UPDATE budget_items SET category_id = ? WHERE category_id = ?;', [
          existingNew.id,
          oldCat.id,
        ]);
        driver.run('UPDATE categories SET parent_id = ? WHERE parent_id = ?;', [
          existingNew.id,
          oldCat.id,
        ]);
        driver.run('UPDATE merchants SET default_category_id = ? WHERE default_category_id = ?;', [
          existingNew.id,
          oldCat.id,
        ]);
        driver.run(
          `DELETE FROM sync_outbox WHERE entity = 'category' AND entity_id = ?
          AND status <> 'in_flight' AND EXISTS (
            SELECT 1 FROM categories WHERE id = ? AND version = 0 AND is_unmodified_seed = 1
          );`,
          [oldCat.id, oldCat.id],
        );
        driver.run('DELETE FROM categories WHERE id = ?;', [oldCat.id]);
      }
    }
    driver.run('UPDATE categories SET ledger_id = ? WHERE ledger_id = ?;', [
      newLedgerId,
      oldLedgerId,
    ]);

    const childTables = [
      'accounts',
      'merchants',
      'tags',
      'transactions',
      'transaction_lines',
      'transaction_revisions',
      'sync_conflicts',
      'budgets',
      'budget_items',
      'budget_period_overrides',
      'savings_goals',
      'reservations',
      'goal_contributions',
      'receipts',
    ];
    for (const table of childTables) {
      driver.run(`UPDATE ${table} SET ledger_id = ? WHERE ledger_id = ?;`, [
        newLedgerId,
        oldLedgerId,
      ]);
    }

    driver.run('DELETE FROM ledgers WHERE id = ?;', [oldLedgerId]);

    const outboxRows = driver.getAll<{ seq: number; data: string }>(
      `SELECT seq, data FROM sync_outbox WHERE scope_type = 'ledger' AND scope_id = ?;`,
      [oldLedgerId],
    );
    for (const row of outboxRows) {
      let nextData = row.data;
      try {
        const parsed = JSON.parse(row.data) as Record<string, unknown>;
        parsed.ledger_id = newLedgerId;
        if (typeof parsed.category_id === 'string') {
          const mappedCat = catRemap.get(parsed.category_id);
          if (mappedCat) {
            parsed.category_id = mappedCat;
          }
        }
        if (Array.isArray(parsed.lines)) {
          for (const line of parsed.lines as Record<string, unknown>[]) {
            if (typeof line.category_id === 'string') {
              const mappedCat = catRemap.get(line.category_id);
              if (mappedCat) {
                line.category_id = mappedCat;
              }
            }
          }
        }
        nextData = JSON.stringify(parsed);
      } catch {
        // Preserve raw payload if non-JSON
      }
      driver.run(
        `UPDATE sync_outbox SET scope_id = ?, data = ?, status = 'pending', attempts = 0, next_attempt_at = NULL, last_error_code = NULL WHERE seq = ?;`,
        [newLedgerId, nextData, row.seq],
      );
    }
    runtime.setActiveLedgerId(newLedgerId as Uuid);
  });
}

export async function runBidirectionalSync(params: {
  readonly supabase: SupabaseClient;
  readonly runtime: LocalFinanceRuntime;
  readonly userId: string;
  readonly accessToken: string;
  readonly deviceId: string;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly receiptFileIO?: ReceiptSyncFileIO;
  readonly ignoreBackoff?: boolean;
}): Promise<SyncRunSummary> {
  const nowMs = params.nowMs ?? (() => Date.now());
  const { memberships } = await ensureDeviceRegistered(params.supabase, params.deviceId);
  const localLedger = params.runtime.ledgerRepo.getPersonalLedger();
  if (!localLedger) {
    throw new Error('Local personal ledger not initialized.');
  }

  const matchingCloudLedger = memberships.find((m) => m.ledger_id === localLedger.id);
  let activeLedgerId: Uuid = localLedger.id;
  let needsPrePushPull = false;

  if (!matchingCloudLedger && memberships.length === 0) {
    await claimLedgerOnServer(params.supabase, {
      ledgerId: localLedger.id,
      deviceId: params.deviceId,
      name: localLedger.name,
      reportingCurrency: localLedger.reportingCurrency,
    });
    // Only create a default wallet after establishing that this is a new cloud ledger.
    params.runtime.ensureDefaultCashAccount();
  } else if (!matchingCloudLedger && memberships[0]) {
    const cloud = memberships[0];
    rekeyLocalLedgerId(params.runtime, localLedger.id, cloud.ledger_id);
    activeLedgerId = cloud.ledger_id as Uuid;
    needsPrePushPull = true;
  }

  const hasStaleFkErrors = params.runtime.outboxRepo
    .listAll()
    .some((e) => e.lastErrorCode === 'PF202' || e.lastErrorCode === '23503');
  if (needsPrePushPull || hasStaleFkErrors) {
    if (hasStaleFkErrors) {
      upsertLedgerSyncCursor(params.runtime, activeLedgerId, 0, nowMs());
    }
    await pullRemoteChanges({
      supabase: params.supabase,
      runtime: params.runtime,
      deviceId: params.deviceId,
      ledgerId: activeLedgerId,
      nowMs,
    });
  }

  params.runtime.queueUnsyncedReservations();

  const push1 = await pushPendingOutbox({
    supabase: params.supabase,
    runtime: params.runtime,
    deviceId: params.deviceId,
    userId: params.userId,
    nowMs,
    ignoreBackoff: params.ignoreBackoff,
  });

  const uploadedReceiptsCount = await syncLocalReceiptsToR2({
    runtime: params.runtime,
    ledgerId: activeLedgerId,
    userId: params.userId,
    accessToken: params.accessToken,
    fetchImpl: params.fetchImpl,
    fileIO: params.receiptFileIO,
  });

  let push2Pushed = 0;
  let push2Conflicts = 0;
  let push2Rejected = 0;
  if (uploadedReceiptsCount > 0) {
    const push2 = await pushPendingOutbox({
      supabase: params.supabase,
      runtime: params.runtime,
      deviceId: params.deviceId,
      userId: params.userId,
      nowMs,
    });
    push2Pushed = push2.pushedCount;
    push2Conflicts = push2.conflictCount;
    push2Rejected = push2.rejectedCount;
  }

  const pulledCount = await pullRemoteChanges({
    supabase: params.supabase,
    runtime: params.runtime,
    deviceId: params.deviceId,
    ledgerId: activeLedgerId,
    nowMs,
  });

  const downloadedReceiptsCount = await hydrateRemoteReceiptsFromR2({
    runtime: params.runtime,
    ledgerId: activeLedgerId,
    userId: params.userId,
    accessToken: params.accessToken,
    fetchImpl: params.fetchImpl,
    fileIO: params.receiptFileIO,
  });

  const remainingOutboxCount = params.runtime.outboxRepo.countPending();

  return {
    pushedCount: push1.pushedCount + push2Pushed,
    pulledCount,
    uploadedReceiptsCount,
    downloadedReceiptsCount,
    conflictCount: push1.conflictCount + push2Conflicts,
    rejectedCount: push1.rejectedCount + push2Rejected,
    remainingOutboxCount,
    syncedAtMs: nowMs(),
  };
}
