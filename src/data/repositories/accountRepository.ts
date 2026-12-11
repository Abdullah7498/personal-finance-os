/**
 * Accounts repository (docs/specs/data-model.md §5.4).
 * Enforces ledger ownership, currency immutability once referenced, and safe archival/tombstoning.
 */
import { assertCurrencyCode, type CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { serializeMinorUnits } from '@/core/money';
import type { AccountKind, AccountRef } from '@/domain/transactions';
import { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from '@/data/db/driver';
import { ForeignKeyViolationError } from '@/data/db/errors';
import { tickPersistedHlc, type RepositoryContext } from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export interface AccountRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: CurrencyCode;
  readonly institution: string | null;
  readonly icon: string | null;
  readonly color: string | null;
  readonly includeInNetWorth: boolean;
  readonly creditLimitMinor: bigint | null;
  readonly billingCycleDay: number | null;
  readonly paymentDueDay: number | null;
  readonly sortKey: string;
  readonly notes: string | null;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface CreateAccountInput {
  readonly id?: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: CurrencyCode;
  readonly institution?: string | null;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly includeInNetWorth?: boolean;
  readonly creditLimitMinor?: bigint | null;
  readonly billingCycleDay?: number | null;
  readonly paymentDueDay?: number | null;
  readonly sortKey?: string;
  readonly notes?: string | null;
}

export interface UpdateAccountPatch {
  readonly name?: string;
  readonly currency?: CurrencyCode;
  readonly institution?: string | null;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly includeInNetWorth?: boolean;
  readonly creditLimitMinor?: bigint | null;
  readonly billingCycleDay?: number | null;
  readonly paymentDueDay?: number | null;
  readonly sortKey?: string;
  readonly notes?: string | null;
  readonly archivedAt?: number | null;
}

interface RawAccountRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  name: string;
  kind: string;
  currency_code: string;
  institution: string | null;
  icon: string | null;
  color: string | null;
  include_in_net_worth: number;
  credit_limit_minor: number | null;
  sort_key: string;
  notes: string | null;
  archived_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
  extra: string | null;
}

function parseAccountExtra(raw: string | null): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function readOptionalBillingDay(extra: Record<string, unknown>, key: string): number | null {
  const val = extra[key];
  if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 28) {
    return val;
  }
  return null;
}

function validateBillingDay(
  kind: AccountKind,
  label: string,
  day: number | null | undefined,
): number | null {
  if (day === undefined || day === null) {
    return null;
  }
  if (kind !== 'credit_card') {
    throw new Error(`${label} is only allowed for credit_card accounts.`);
  }
  if (!Number.isInteger(day) || day < 1 || day > 28) {
    throw new RangeError(`${label} must be an integer between 1 and 28.`);
  }
  return day;
}

function buildExtraJson(
  existingRaw: string | null,
  billingCycleDay: number | null,
  paymentDueDay: number | null,
): string | null {
  const next: Record<string, unknown> = { ...parseAccountExtra(existingRaw) };
  if (billingCycleDay === null) {
    delete next.statement_day;
  } else {
    next.statement_day = billingCycleDay;
  }
  if (paymentDueDay === null) {
    delete next.due_day;
  } else {
    next.due_day = paymentDueDay;
  }
  return Object.keys(next).length > 0 ? JSON.stringify(next) : null;
}

function mapAccountRow(row: RawAccountRow): AccountRecord {
  const extra = parseAccountExtra(row.extra);
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    name: row.name,
    kind: row.kind as AccountKind,
    currency: row.currency_code as CurrencyCode,
    institution: row.institution,
    icon: row.icon,
    color: row.color,
    includeInNetWorth: row.include_in_net_worth === 1,
    creditLimitMinor:
      row.credit_limit_minor === null ? null : sqliteIntToMinorUnits(row.credit_limit_minor),
    billingCycleDay: readOptionalBillingDay(extra, 'statement_day'),
    paymentDueDay: readOptionalBillingDay(extra, 'due_day'),
    sortKey: row.sort_key,
    notes: row.notes,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function serializeAccountPayload(acc: AccountRecord, deviceId: Uuid): Record<string, unknown> {
  return {
    id: acc.id,
    ledger_id: acc.ledgerId,
    name: acc.name,
    kind: acc.kind,
    currency_code: acc.currency,
    institution: acc.institution,
    icon: acc.icon,
    color: acc.color,
    include_in_net_worth: acc.includeInNetWorth,
    credit_limit_minor:
      acc.creditLimitMinor === null ? null : serializeMinorUnits(acc.creditLimitMinor),
    billing_cycle_day: acc.billingCycleDay,
    payment_due_day: acc.paymentDueDay,
    sort_key: acc.sortKey,
    notes: acc.notes,
    archived_at: acc.archivedAt === null ? null : new Date(acc.archivedAt).toISOString(),
    deleted_at: acc.deletedAt === null ? null : new Date(acc.deletedAt).toISOString(),
    created_at: new Date(acc.createdAt).toISOString(),
    updated_at: new Date(acc.updatedAt).toISOString(),
    origin_device_id: deviceId,
  };
}

export class AccountRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  getById(ledgerId: Uuid, accountId: Uuid): AccountRecord | null {
    const row = this.ctx.driver.getFirst<RawAccountRow>(
      'SELECT * FROM accounts WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;',
      [ledgerId, accountId],
    );
    return row ? mapAccountRow(row) : null;
  }

  listByLedger(ledgerId: Uuid, options?: { readonly includeArchived?: boolean }): AccountRecord[] {
    const includeArchived = options?.includeArchived ?? false;
    const sql = includeArchived
      ? 'SELECT * FROM accounts WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY sort_key ASC, created_at ASC;'
      : 'SELECT * FROM accounts WHERE ledger_id = ? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY sort_key ASC, created_at ASC;';
    return this.ctx.driver.getAll<RawAccountRow>(sql, [ledgerId]).map(mapAccountRow);
  }

  listAccountRefs(ledgerId: Uuid): ReadonlyMap<Uuid, AccountRef> {
    const accounts = this.listByLedger(ledgerId, { includeArchived: true });
    const map = new Map<Uuid, AccountRef>();
    for (const acc of accounts) {
      map.set(
        acc.id,
        Object.freeze({
          id: acc.id,
          ledgerId: acc.ledgerId,
          kind: acc.kind,
          currency: acc.currency,
          includeInNetWorth: acc.includeInNetWorth,
        }),
      );
    }
    return map;
  }

  create(input: CreateAccountInput): AccountRecord {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 60) {
      throw new RangeError('Account name must be 1–60 characters.');
    }
    const currency = assertCurrencyCode(input.currency);
    if (input.creditLimitMinor !== undefined && input.creditLimitMinor !== null) {
      if (input.kind !== 'credit_card') {
        throw new Error('creditLimitMinor is only allowed for credit_card accounts.');
      }
      if (input.creditLimitMinor < 0n) {
        throw new RangeError('creditLimitMinor must be non-negative.');
      }
    }
    const billingCycleDay = validateBillingDay(
      input.kind,
      'billingCycleDay',
      input.billingCycleDay,
    );
    const paymentDueDay = validateBillingDay(input.kind, 'paymentDueDay', input.paymentDueDay);
    const extraJson = buildExtraJson(null, billingCycleDay, paymentDueDay);

    return this.ctx.driver.withImmediateTransaction(() => {
      const id = input.id ?? this.ctx.nextUuid();
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();
      const creditLimitSql =
        input.creditLimitMinor === undefined || input.creditLimitMinor === null
          ? null
          : minorUnitsToSqliteInt(input.creditLimitMinor);

      this.ctx.driver.run(
        `INSERT INTO accounts (
           id, ledger_id, name, kind, currency_code, institution, icon, color,
           include_in_net_worth, credit_limit_minor, sort_key, notes,
           archived_at, deleted_at, created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id, extra
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, '{}', ?, ?, ?);`,
        [
          id,
          input.ledgerId,
          name,
          input.kind,
          currency,
          input.institution ?? null,
          input.icon ?? null,
          input.color ?? null,
          input.includeInNetWorth === false ? 0 : 1,
          creditLimitSql,
          input.sortKey ?? 'a0',
          input.notes ?? null,
          now,
          now,
          mutationId,
          this.ctx.deviceId,
          extraJson,
        ],
      );

      const created = this.getById(input.ledgerId, id)!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: input.ledgerId,
        entity: 'account',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: [
          'name',
          'kind',
          'currency_code',
          'institution',
          'icon',
          'color',
          'include_in_net_worth',
          'credit_limit_minor',
          'sort_key',
          'notes',
        ],
        payload: serializeAccountPayload(created, this.ctx.deviceId),
      });

      return created;
    });
  }

  update(ledgerId: Uuid, accountId: Uuid, patch: UpdateAccountPatch): AccountRecord {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, accountId);
      if (!existing) {
        throw new Error(`Account ${accountId} not found in ledger ${ledgerId}.`);
      }

      const nextCurrency =
        patch.currency !== undefined ? assertCurrencyCode(patch.currency) : existing.currency;
      if (nextCurrency !== existing.currency) {
        const refCount = this.ctx.driver.getFirst<{ cnt: number }>(
          `SELECT count(*) AS cnt FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           WHERE tl.account_id = ? AND t.deleted_at IS NULL;`,
          [accountId],
        );
        if ((refCount?.cnt ?? 0) > 0) {
          throw new ForeignKeyViolationError(
            `Cannot change currency of account ${accountId} because active transaction lines reference it.`,
          );
        }
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (nextName.length < 1 || nextName.length > 60) {
        throw new RangeError('Account name must be 1–60 characters.');
      }

      const nextCreditLimit =
        patch.creditLimitMinor !== undefined ? patch.creditLimitMinor : existing.creditLimitMinor;
      if (nextCreditLimit !== null) {
        if (existing.kind !== 'credit_card') {
          throw new Error('creditLimitMinor is only allowed for credit_card accounts.');
        }
        if (nextCreditLimit < 0n) {
          throw new RangeError('creditLimitMinor must be non-negative.');
        }
      }
      const nextBillingCycleDay =
        patch.billingCycleDay !== undefined
          ? validateBillingDay(existing.kind, 'billingCycleDay', patch.billingCycleDay)
          : existing.billingCycleDay;
      const nextPaymentDueDay =
        patch.paymentDueDay !== undefined
          ? validateBillingDay(existing.kind, 'paymentDueDay', patch.paymentDueDay)
          : existing.paymentDueDay;
      const existingRawExtra =
        this.ctx.driver.getFirst<{ extra: string | null }>(
          'SELECT extra FROM accounts WHERE ledger_id = ? AND id = ?;',
          [ledgerId, accountId],
        )?.extra ?? null;
      const nextExtraJson = buildExtraJson(
        existingRawExtra,
        nextBillingCycleDay,
        nextPaymentDueDay,
      );
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      const changedFields: string[] = [];
      if (patch.name !== undefined) changedFields.push('name');
      if (patch.currency !== undefined) changedFields.push('currency_code');
      if (patch.institution !== undefined) changedFields.push('institution');
      if (patch.icon !== undefined) changedFields.push('icon');
      if (patch.color !== undefined) changedFields.push('color');
      if (patch.includeInNetWorth !== undefined) changedFields.push('include_in_net_worth');
      if (patch.creditLimitMinor !== undefined) changedFields.push('credit_limit_minor');
      if (patch.billingCycleDay !== undefined) changedFields.push('billing_cycle_day');
      if (patch.paymentDueDay !== undefined) changedFields.push('payment_due_day');
      if (patch.sortKey !== undefined) changedFields.push('sort_key');
      if (patch.notes !== undefined) changedFields.push('notes');
      if (patch.archivedAt !== undefined) changedFields.push('archived_at');

      if (changedFields.length === 0) {
        return existing;
      }

      this.ctx.driver.run(
        `UPDATE accounts
         SET name = ?, currency_code = ?, institution = ?, icon = ?, color = ?,
             include_in_net_worth = ?, credit_limit_minor = ?, sort_key = ?, notes = ?,
             archived_at = ?, updated_at = ?, last_mutation_id = ?, origin_device_id = ?, extra = ?
         WHERE ledger_id = ? AND id = ?;`,
        [
          nextName,
          nextCurrency,
          patch.institution !== undefined ? patch.institution : existing.institution,
          patch.icon !== undefined ? patch.icon : existing.icon,
          patch.color !== undefined ? patch.color : existing.color,
          (patch.includeInNetWorth ?? existing.includeInNetWorth) ? 1 : 0,
          nextCreditLimit === null ? null : minorUnitsToSqliteInt(nextCreditLimit),
          patch.sortKey ?? existing.sortKey,
          patch.notes !== undefined ? patch.notes : existing.notes,
          patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt,
          now,
          mutationId,
          this.ctx.deviceId,
          nextExtraJson,
          ledgerId,
          accountId,
        ],
      );

      const updated = this.getById(ledgerId, accountId)!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'account',
        entityId: accountId,
        op: 'upsert',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields,
        payload: serializeAccountPayload(updated, this.ctx.deviceId),
      });

      return updated;
    });
  }

  softDelete(ledgerId: Uuid, accountId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, accountId);
      if (!existing) {
        return;
      }

      const refCount = this.ctx.driver.getFirst<{ cnt: number }>(
        'SELECT count(*) AS cnt FROM transaction_lines WHERE account_id = ?;',
        [accountId],
      );
      if ((refCount?.cnt ?? 0) > 0) {
        throw new ForeignKeyViolationError(
          `Cannot delete account ${accountId} because transaction lines reference it. Archive the account instead.`,
        );
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `UPDATE accounts
         SET deleted_at = ?, updated_at = ?, last_mutation_id = ?, origin_device_id = ?
         WHERE ledger_id = ? AND id = ?;`,
        [now, now, mutationId, this.ctx.deviceId, ledgerId, accountId],
      );

      const deletedRow: AccountRecord = { ...existing, deletedAt: now, updatedAt: now };
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'account',
        entityId: accountId,
        op: 'delete',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields: ['deleted_at'],
        payload: serializeAccountPayload(deletedRow, this.ctx.deviceId),
      });
    });
  }
}
