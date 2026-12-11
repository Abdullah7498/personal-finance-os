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
}
