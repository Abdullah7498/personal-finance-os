/**
 * Personal Ledger repository (docs/specs/data-model.md §5.2, sync-protocol.md §11.1).
 */
import { assertCurrencyCode, INITIAL_REPORTING_CURRENCY, type CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { tickPersistedHlc, type RepositoryContext } from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export interface LedgerRecord {
  readonly id: Uuid;
  readonly name: string;
  readonly kind: 'personal' | 'shared';
  readonly reportingCurrency: CurrencyCode;
  readonly timezone: string;
  readonly monthStartDay: number;
  readonly weekStart: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

interface RawLedgerRow extends Record<string, unknown> {
  id: string;
  name: string;
  kind: string;
  reporting_currency: string;
  timezone: string;
  month_start_day: number;
  week_start: number;
  created_at: number;
  updated_at: number;
  version: number;
}

function mapLedgerRow(row: RawLedgerRow): LedgerRecord {
  return Object.freeze({
    id: row.id as Uuid,
    name: row.name,
    kind: row.kind as 'personal' | 'shared',
    reportingCurrency: row.reporting_currency as CurrencyCode,
    timezone: row.timezone,
    monthStartDay: row.month_start_day,
    weekStart: row.week_start,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

export class LedgerRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  getPersonalLedger(): LedgerRecord | null {
    const row = this.ctx.driver.getFirst<RawLedgerRow>(
      "SELECT * FROM ledgers WHERE kind = 'personal' ORDER BY created_at ASC LIMIT 1;",
    );
    return row ? mapLedgerRow(row) : null;
  }

  getById(ledgerId: Uuid): LedgerRecord | null {
    const row = this.ctx.driver.getFirst<RawLedgerRow>('SELECT * FROM ledgers WHERE id = ?;', [
      ledgerId,
    ]);
    return row ? mapLedgerRow(row) : null;
  }

  /**
   * Idempotently bootstraps the default personal ledger (PKR, Asia/Karachi) and records
   * its creation in sync_outbox and sync_scopes atomically (sync-protocol.md §11.1).
   */
  bootstrapPersonalLedger(params?: {
    readonly id?: Uuid;
    readonly name?: string;
    readonly reportingCurrency?: CurrencyCode;
    readonly timezone?: string;
    readonly monthStartDay?: number;
    readonly weekStart?: number;
  }): LedgerRecord {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getPersonalLedger();
      if (existing) {
        return existing;
      }

      const id = params?.id ?? this.ctx.nextUuid();
      const name = (params?.name ?? 'Personal').trim();
      if (name.length < 1 || name.length > 60) {
        throw new RangeError('Ledger name must be 1–60 characters.');
      }
      const reportingCurrency = assertCurrencyCode(
        params?.reportingCurrency ?? INITIAL_REPORTING_CURRENCY,
      );
      const timezone = params?.timezone ?? 'Asia/Karachi';
      const monthStartDay = params?.monthStartDay ?? 1;
      const weekStart = params?.weekStart ?? 1;
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `INSERT INTO ledgers (
           id, name, kind, reporting_currency, timezone, month_start_day, week_start,
           created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
         ) VALUES (?, ?, 'personal', ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?);`,
        [
          id,
          name,
          reportingCurrency,
          timezone,
          monthStartDay,
          weekStart,
          now,
          now,
          mutationId,
          this.ctx.deviceId,
        ],
      );

      this.ctx.driver.run(
        `INSERT OR IGNORE INTO sync_scopes (scope_type, scope_id, cursor, inbox_cursor, status)
         VALUES ('ledger', ?, 0, 0, 'idle');`,
        [id],
      );

      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: id,
        entity: 'ledger',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: ['name', 'reporting_currency', 'timezone', 'month_start_day', 'week_start'],
        payload: {
          id,
          name,
          kind: 'personal',
          reporting_currency: reportingCurrency,
          timezone,
          month_start_day: monthStartDay,
          week_start: weekStart,
          created_at: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString(),
          origin_device_id: this.ctx.deviceId,
        },
      });

      return this.getById(id)!;
    });
  }

  /**
   * Updates personal ledger metadata. Changing `reportingCurrency` is strictly permitted
   * only when zero active transactions exist so historical FX snapshots remain immutable.
   */
  update(
    ledgerId: Uuid,
    patch: {
      readonly name?: string;
      readonly reportingCurrency?: CurrencyCode;
      readonly monthStartDay?: number;
    },
  ): LedgerRecord {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId);
      if (!existing) {
        throw new Error(`Ledger ${ledgerId} not found.`);
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (nextName.length < 1 || nextName.length > 60) {
        throw new RangeError('Ledger name must be 1–60 characters.');
      }

      const nextCurrency =
        patch.reportingCurrency !== undefined
          ? assertCurrencyCode(patch.reportingCurrency)
          : existing.reportingCurrency;

      if (nextCurrency !== existing.reportingCurrency) {
        const txCount = this.ctx.driver.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL;',
          [ledgerId],
        );
        if ((txCount?.count ?? 0) > 0) {
          throw new Error(
            'Reporting currency cannot be changed after transactions have been recorded.',
          );
        }
      }

      const nextMonthStartDay =
        patch.monthStartDay !== undefined ? patch.monthStartDay : existing.monthStartDay;
      if (!Number.isInteger(nextMonthStartDay) || nextMonthStartDay < 1 || nextMonthStartDay > 28) {
        throw new RangeError('Month start day must be an integer between 1 and 28.');
      }

      const changedFields: string[] = [];
      if (nextName !== existing.name) changedFields.push('name');
      if (nextCurrency !== existing.reportingCurrency) changedFields.push('reporting_currency');
      if (nextMonthStartDay !== existing.monthStartDay) changedFields.push('month_start_day');
      if (changedFields.length === 0) {
        return existing;
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `UPDATE ledgers
         SET name = ?, reporting_currency = ?, month_start_day = ?,
             updated_at = ?, last_mutation_id = ?, origin_device_id = ?
         WHERE id = ?;`,
        [nextName, nextCurrency, nextMonthStartDay, now, mutationId, this.ctx.deviceId, ledgerId],
      );

      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'ledger',
        entityId: ledgerId,
        op: 'upsert',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields,
        payload: {
          id: ledgerId,
          name: nextName,
          reporting_currency: nextCurrency,
          month_start_day: nextMonthStartDay,
          updated_at: new Date(now).toISOString(),
        },
      });

      return this.getById(ledgerId)!;
    });
  }
}
