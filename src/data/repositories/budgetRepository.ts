/**
 * Monthly & category budget repository (docs/specs/data-model.md §5.6).
 * Enforces positive bigint minor-unit limits, expense-category validation,
 * deterministic item/override IDs, and transactional outbox persistence.
 */
import { assertCurrencyCode, type CurrencyCode } from '@/core/currency';
import { deterministicBudgetItemId, deterministicBudgetOverrideId, type Uuid } from '@/core/ids';
import { serializeMinorUnits } from '@/core/money';
import { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from '@/data/db/driver';
import { ForeignKeyViolationError } from '@/data/db/errors';
import { tickPersistedHlc, type RepositoryContext } from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export type BudgetPeriod = 'weekly' | 'monthly' | 'yearly';
export type BudgetRollover = 'none' | 'surplus' | 'surplus_and_deficit';

export interface BudgetRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly period: BudgetPeriod;
  readonly currency: CurrencyCode;
  readonly overallLimitMinor: bigint | null;
  readonly startsOn: string;
  readonly endsOn: string | null;
  readonly rollover: BudgetRollover;
  readonly alertThresholds: readonly number[];
  readonly sortKey: string;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface BudgetItemRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly budgetId: Uuid;
  readonly categoryId: Uuid;
  readonly amountMinor: bigint;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface BudgetPeriodOverrideRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly budgetItemId: Uuid;
  readonly periodStart: string;
  readonly amountMinor: bigint;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

interface RawBudgetRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  name: string;
  period: string;
  currency_code: string;
  overall_limit_minor: number | null;
  starts_on: string;
  ends_on: string | null;
  rollover: string;
  alert_thresholds: string;
  sort_key: string;
  archived_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawBudgetItemRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  budget_id: string;
  category_id: string;
  amount_minor: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawBudgetOverrideRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  budget_item_id: string;
  period_start: string;
  amount_minor: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function parseAlertThresholds(raw: string): readonly number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.every((n) => typeof n === 'number')) {
      return Object.freeze(parsed);
    }
  } catch {
    // Fallback to default thresholds
  }
  return Object.freeze([80, 100]);
}

function mapBudgetRow(row: RawBudgetRow): BudgetRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    name: row.name,
    period: row.period as BudgetPeriod,
    currency: assertCurrencyCode(row.currency_code),
    overallLimitMinor:
      row.overall_limit_minor === null ? null : sqliteIntToMinorUnits(row.overall_limit_minor),
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    rollover: row.rollover as BudgetRollover,
    alertThresholds: parseAlertThresholds(row.alert_thresholds),
    sortKey: row.sort_key,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function mapBudgetItemRow(row: RawBudgetItemRow): BudgetItemRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    budgetId: row.budget_id as Uuid,
    categoryId: row.category_id as Uuid,
    amountMinor: sqliteIntToMinorUnits(row.amount_minor),
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function mapBudgetOverrideRow(row: RawBudgetOverrideRow): BudgetPeriodOverrideRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    budgetItemId: row.budget_item_id as Uuid,
    periodStart: row.period_start,
    amountMinor: sqliteIntToMinorUnits(row.amount_minor),
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class BudgetRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  getPrimaryMonthlyBudget(ledgerId: Uuid): BudgetRecord | null {
    const row = this.ctx.driver.getFirst<RawBudgetRow>(
      `SELECT * FROM budgets
       WHERE ledger_id = ? AND period = 'monthly' AND deleted_at IS NULL AND archived_at IS NULL
       ORDER BY sort_key ASC, created_at ASC LIMIT 1;`,
      [ledgerId],
    );
    return row ? mapBudgetRow(row) : null;
  }

  listBudgetItems(ledgerId: Uuid, budgetId: Uuid): BudgetItemRecord[] {
    const rows = this.ctx.driver.getAll<RawBudgetItemRow>(
      `SELECT * FROM budget_items
       WHERE ledger_id = ? AND budget_id = ? AND deleted_at IS NULL
       ORDER BY created_at ASC;`,
      [ledgerId, budgetId],
    );
    return rows.map(mapBudgetItemRow);
  }

  listOverrides(ledgerId: Uuid, budgetId: Uuid): BudgetPeriodOverrideRecord[] {
    const rows = this.ctx.driver.getAll<RawBudgetOverrideRow>(
      `SELECT o.* FROM budget_period_overrides o
       INNER JOIN budget_items i ON i.id = o.budget_item_id
       WHERE o.ledger_id = ? AND i.budget_id = ? AND o.deleted_at IS NULL
       ORDER BY o.period_start ASC;`,
      [ledgerId, budgetId],
    );
    return rows.map(mapBudgetOverrideRow);
  }

  /**
   * Ensures a primary monthly budget exists for `ledgerId` and sets/updates its overall limit.
   * Passing `overallLimitMinor = null` clears the overall cap while keeping category budgets intact.
   */
  setMonthlyOverallLimit(params: {
    readonly ledgerId: Uuid;
    readonly currency: CurrencyCode;
    readonly overallLimitMinor: bigint | null;
    readonly startsOn: string;
    readonly name?: string;
  }): BudgetRecord {
    const currency = assertCurrencyCode(params.currency);
    if (!ISO_DATE_RE.test(params.startsOn)) {
      throw new RangeError(`Invalid startsOn date: ${params.startsOn}`);
    }
    if (params.overallLimitMinor !== null && params.overallLimitMinor <= 0n) {
      throw new RangeError('Overall monthly budget limit must be greater than zero.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getPrimaryMonthlyBudget(params.ledgerId);
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const limitSql =
        params.overallLimitMinor === null ? null : minorUnitsToSqliteInt(params.overallLimitMinor);

      if (existing) {
        const nextName = params.name?.trim() || existing.name;
        this.ctx.driver.run(
          `UPDATE budgets
           SET name = ?, overall_limit_minor = ?, updated_at = ?, last_mutation_id = ?
           WHERE id = ? AND ledger_id = ?;`,
          [nextName, limitSql, now, null, existing.id, params.ledgerId],
        );

        const mutation = this.outbox.enqueue({
          scopeType: 'ledger',
          scopeId: params.ledgerId,
          entity: 'budget',
          entityId: existing.id,
          op: 'upsert',
          baseVersion: existing.version,
          hlc,
          changedFields: ['name', 'overall_limit_minor'],
          payload: {
            id: existing.id,
            ledger_id: params.ledgerId,
            name: nextName,
            overall_limit_minor:
              params.overallLimitMinor === null
                ? null
                : serializeMinorUnits(params.overallLimitMinor),
          },
        });

        this.ctx.driver.run('UPDATE budgets SET last_mutation_id = ? WHERE id = ?;', [
          mutation?.mutationId ?? null,
          existing.id,
        ]);

        return this.getPrimaryMonthlyBudget(params.ledgerId)!;
      }

      const id = this.ctx.nextUuid();
      const name = params.name?.trim() || 'Monthly budget';

      this.ctx.driver.run(
        `INSERT INTO budgets (
          id, ledger_id, name, period, currency_code, overall_limit_minor,
          starts_on, ends_on, rollover, alert_thresholds, sort_key,
          created_at, updated_at, version, field_clock, origin_device_id
        ) VALUES (?, ?, ?, 'monthly', ?, ?, ?, NULL, 'none', '[80,100]', 'a0', ?, ?, 0, '{}', ?);`,
        [
          id,
          params.ledgerId,
          name,
          currency,
          limitSql,
          params.startsOn,
          now,
          now,
          this.ctx.deviceId,
        ],
      );

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: params.ledgerId,
        entity: 'budget',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: ['name', 'period', 'currency_code', 'overall_limit_minor', 'starts_on'],
        payload: {
          id,
          ledger_id: params.ledgerId,
          name,
          period: 'monthly',
          currency_code: currency,
          overall_limit_minor:
            params.overallLimitMinor === null
              ? null
              : serializeMinorUnits(params.overallLimitMinor),
          starts_on: params.startsOn,
        },
      });

      this.ctx.driver.run('UPDATE budgets SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        id,
      ]);

      return this.getPrimaryMonthlyBudget(params.ledgerId)!;
    });
  }

  /**
   * Creates or updates a per-category monthly budget limit (strictly expense categories, > 0n).
   */
  upsertCategoryBudget(params: {
    readonly ledgerId: Uuid;
    readonly currency: CurrencyCode;
    readonly categoryId: Uuid;
    readonly amountMinor: bigint;
    readonly startsOn: string;
  }): BudgetItemRecord {
    if (params.amountMinor <= 0n) {
      throw new RangeError('Category budget limit must be greater than zero.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      const cat = this.ctx.driver.getFirst<{ id: string; kind: string; deleted_at: number | null }>(
        'SELECT id, kind, deleted_at FROM categories WHERE id = ? AND ledger_id = ?;',
        [params.categoryId, params.ledgerId],
      );
      if (!cat || cat.deleted_at !== null) {
        throw new ForeignKeyViolationError(`Category ${params.categoryId} not found in ledger.`);
      }
      if (cat.kind !== 'expense') {
        throw new RangeError('Category budgets can only be assigned to expense categories.');
      }

      let budget = this.getPrimaryMonthlyBudget(params.ledgerId);
      if (!budget) {
        budget = this.setMonthlyOverallLimit({
          ledgerId: params.ledgerId,
          currency: params.currency,
          overallLimitMinor: null,
          startsOn: params.startsOn,
        });
      }

      const itemId = deterministicBudgetItemId(budget.id, params.categoryId);
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const amountSql = minorUnitsToSqliteInt(params.amountMinor);

      const existing = this.ctx.driver.getFirst<RawBudgetItemRow>(
        'SELECT * FROM budget_items WHERE id = ? AND ledger_id = ?;',
        [itemId, params.ledgerId],
      );

      if (existing) {
        this.ctx.driver.run(
          `UPDATE budget_items
           SET amount_minor = ?, deleted_at = NULL, updated_at = ?
           WHERE id = ? AND ledger_id = ?;`,
          [amountSql, now, itemId, params.ledgerId],
        );
      } else {
        this.ctx.driver.run(
          `INSERT INTO budget_items (
            id, ledger_id, budget_id, category_id, amount_minor,
            created_at, updated_at, version, field_clock, origin_device_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
          [
            itemId,
            params.ledgerId,
            budget.id,
            params.categoryId,
            amountSql,
            now,
            now,
            this.ctx.deviceId,
          ],
        );
      }

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: params.ledgerId,
        entity: 'budget_item',
        entityId: itemId,
        op: 'upsert',
        baseVersion: existing ? existing.version : null,
        hlc,
        changedFields: ['category_id', 'amount_minor', 'deleted_at'],
        payload: {
          id: itemId,
          ledger_id: params.ledgerId,
          budget_id: budget.id,
          category_id: params.categoryId,
          amount_minor: serializeMinorUnits(params.amountMinor),
          deleted_at: null,
        },
      });

      this.ctx.driver.run('UPDATE budget_items SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        itemId,
      ]);

      const row = this.ctx.driver.getFirst<RawBudgetItemRow>(
        'SELECT * FROM budget_items WHERE id = ?;',
        [itemId],
      )!;
      return mapBudgetItemRow(row);
    });
  }

  /**
   * Sets a period-specific override for a category budget item without rewriting past months.
   */
  setPeriodOverride(params: {
    readonly ledgerId: Uuid;
    readonly budgetItemId: Uuid;
    readonly periodStart: string;
    readonly amountMinor: bigint;
  }): BudgetPeriodOverrideRecord {
    if (!ISO_DATE_RE.test(params.periodStart)) {
      throw new RangeError(`Invalid periodStart date: ${params.periodStart}`);
    }
    if (params.amountMinor < 0n) {
      throw new RangeError('Budget period override must be non-negative.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      const overrideId = deterministicBudgetOverrideId(params.budgetItemId, params.periodStart);
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const amountSql = minorUnitsToSqliteInt(params.amountMinor);

      const existing = this.ctx.driver.getFirst<RawBudgetOverrideRow>(
        'SELECT * FROM budget_period_overrides WHERE id = ? AND ledger_id = ?;',
        [overrideId, params.ledgerId],
      );

      if (existing) {
        this.ctx.driver.run(
          `UPDATE budget_period_overrides
           SET amount_minor = ?, deleted_at = NULL, updated_at = ?
           WHERE id = ? AND ledger_id = ?;`,
          [amountSql, now, overrideId, params.ledgerId],
        );
      } else {
        this.ctx.driver.run(
          `INSERT INTO budget_period_overrides (
            id, ledger_id, budget_item_id, period_start, amount_minor,
            created_at, updated_at, version, field_clock, origin_device_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
          [
            overrideId,
            params.ledgerId,
            params.budgetItemId,
            params.periodStart,
            amountSql,
            now,
            now,
            this.ctx.deviceId,
          ],
        );
      }

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: params.ledgerId,
        entity: 'budget_period_override',
        entityId: overrideId,
        op: 'upsert',
        baseVersion: existing ? existing.version : null,
        hlc,
        changedFields: ['period_start', 'amount_minor'],
        payload: {
          id: overrideId,
          ledger_id: params.ledgerId,
          budget_item_id: params.budgetItemId,
          period_start: params.periodStart,
          amount_minor: serializeMinorUnits(params.amountMinor),
        },
      });

      this.ctx.driver.run('UPDATE budget_period_overrides SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        overrideId,
      ]);

      const row = this.ctx.driver.getFirst<RawBudgetOverrideRow>(
        'SELECT * FROM budget_period_overrides WHERE id = ?;',
        [overrideId],
      )!;
      return mapBudgetOverrideRow(row);
    });
  }

  removeCategoryBudget(ledgerId: Uuid, budgetItemId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.ctx.driver.getFirst<RawBudgetItemRow>(
        'SELECT * FROM budget_items WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL;',
        [budgetItemId, ledgerId],
      );
      if (!existing) {
        return;
      }
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);

      this.ctx.driver.run(
        'UPDATE budget_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ?;',
        [now, now, budgetItemId, ledgerId],
      );

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'budget_item',
        entityId: budgetItemId,
        op: 'delete',
        baseVersion: existing.version,
        hlc,
        changedFields: ['deleted_at'],
        payload: { id: budgetItemId, ledger_id: ledgerId, deleted_at: now },
      });

      this.ctx.driver.run('UPDATE budget_items SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        budgetItemId,
      ]);
    });
  }
}
