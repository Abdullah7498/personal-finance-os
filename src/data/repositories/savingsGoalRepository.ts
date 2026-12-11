/**
 * Savings goals & contributions repository (docs/specs/data-model.md §5.6).
 * Keeps savings allocations strictly separate from expense transactions so cash-flow
 * and spending analytics are never distorted.
 */
import { assertCurrencyCode, type CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { serializeMinorUnits } from '@/core/money';
import { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from '@/data/db/driver';
import { ForeignKeyViolationError } from '@/data/db/errors';
import { tickPersistedHlc, type RepositoryContext } from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export type GoalTrackingMode = 'contributions' | 'linked_account';
export type GoalStatus = 'active' | 'paused' | 'achieved' | 'archived';

export interface SavingsGoalRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly targetAmountMinor: bigint;
  readonly currency: CurrencyCode;
  readonly targetDate: string | null;
  readonly tracking: GoalTrackingMode;
  readonly linkedAccountId: Uuid | null;
  readonly startingAmountMinor: bigint;
  readonly status: GoalStatus;
  readonly achievedAt: number | null;
  readonly icon: string | null;
  readonly color: string | null;
  readonly notes: string | null;
  readonly sortKey: string;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface GoalContributionRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly goalId: Uuid;
  /** Positive = allocation/deposit into goal; negative = withdrawal from goal. */
  readonly amountMinor: bigint;
  readonly currency: CurrencyCode;
  readonly fxRateToGoal: string;
  readonly goalAmountMinor: bigint;
  readonly contributedOn: string;
  readonly transactionId: Uuid | null;
  readonly note: string | null;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface CreateSavingsGoalInput {
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly targetAmountMinor: bigint;
  readonly currency: CurrencyCode;
  readonly targetDate?: string | null;
  readonly tracking?: GoalTrackingMode;
  readonly linkedAccountId?: Uuid | null;
  readonly startingAmountMinor?: bigint;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly notes?: string | null;
}

export interface UpdateSavingsGoalPatch {
  readonly name?: string;
  readonly targetAmountMinor?: bigint;
  readonly targetDate?: string | null;
  readonly status?: GoalStatus;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly notes?: string | null;
}

export interface AddGoalContributionInput {
  readonly ledgerId: Uuid;
  readonly goalId: Uuid;
  /** Non-zero signed bigint minor units in goal currency (positive = deposit, negative = withdrawal). */
  readonly amountMinor: bigint;
  readonly contributedOn: string;
  readonly transactionId?: Uuid | null;
  readonly note?: string | null;
}

interface RawSavingsGoalRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  name: string;
  target_amount_minor: number;
  currency_code: string;
  target_date: string | null;
  tracking: string;
  linked_account_id: string | null;
  starting_amount_minor: number;
  status: string;
  achieved_at: number | null;
  icon: string | null;
  color: string | null;
  notes: string | null;
  sort_key: string;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawGoalContributionRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  goal_id: string;
  amount_minor: number;
  currency_code: string;
  fx_rate_to_goal: string;
  goal_amount_minor: number;
  contributed_on: string;
  transaction_id: string | null;
  note: string | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function mapGoalRow(row: RawSavingsGoalRow): SavingsGoalRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    name: row.name,
    targetAmountMinor: sqliteIntToMinorUnits(row.target_amount_minor),
    currency: assertCurrencyCode(row.currency_code),
    targetDate: row.target_date,
    tracking: row.tracking as GoalTrackingMode,
    linkedAccountId: row.linked_account_id ? (row.linked_account_id as Uuid) : null,
    startingAmountMinor: sqliteIntToMinorUnits(row.starting_amount_minor),
    status: row.status as GoalStatus,
    achievedAt: row.achieved_at,
    icon: row.icon,
    color: row.color,
    notes: row.notes,
    sortKey: row.sort_key,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function mapContributionRow(row: RawGoalContributionRow): GoalContributionRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    goalId: row.goal_id as Uuid,
    amountMinor: sqliteIntToMinorUnits(row.amount_minor),
    currency: assertCurrencyCode(row.currency_code),
    fxRateToGoal: row.fx_rate_to_goal,
    goalAmountMinor: sqliteIntToMinorUnits(row.goal_amount_minor),
    contributedOn: row.contributed_on,
    transactionId: row.transaction_id ? (row.transaction_id as Uuid) : null,
    note: row.note,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

export class SavingsGoalRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  listByLedger(ledgerId: Uuid, options?: { includeArchived?: boolean }): SavingsGoalRecord[] {
    const includeArchived = options?.includeArchived ?? false;
    const rows = this.ctx.driver.getAll<RawSavingsGoalRow>(
      includeArchived
        ? `SELECT * FROM savings_goals
           WHERE ledger_id = ? AND deleted_at IS NULL
           ORDER BY sort_key ASC, created_at ASC;`
        : `SELECT * FROM savings_goals
           WHERE ledger_id = ? AND deleted_at IS NULL AND status != 'archived'
           ORDER BY sort_key ASC, created_at ASC;`,
      [ledgerId],
    );
    return rows.map(mapGoalRow);
  }

  getById(ledgerId: Uuid, goalId: Uuid): SavingsGoalRecord | null {
    const row = this.ctx.driver.getFirst<RawSavingsGoalRow>(
      'SELECT * FROM savings_goals WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL;',
      [goalId, ledgerId],
    );
    return row ? mapGoalRow(row) : null;
  }

  listContributionsByLedger(ledgerId: Uuid): GoalContributionRecord[] {
    const rows = this.ctx.driver.getAll<RawGoalContributionRow>(
      `SELECT * FROM goal_contributions
       WHERE ledger_id = ? AND deleted_at IS NULL
       ORDER BY contributed_on DESC, created_at DESC;`,
      [ledgerId],
    );
    return rows.map(mapContributionRow);
  }

  listContributionsByGoal(ledgerId: Uuid, goalId: Uuid): GoalContributionRecord[] {
    const rows = this.ctx.driver.getAll<RawGoalContributionRow>(
      `SELECT * FROM goal_contributions
       WHERE ledger_id = ? AND goal_id = ? AND deleted_at IS NULL
       ORDER BY contributed_on DESC, created_at DESC;`,
      [ledgerId, goalId],
    );
    return rows.map(mapContributionRow);
  }

  create(input: CreateSavingsGoalInput): SavingsGoalRecord {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 60) {
      throw new RangeError('Goal name must be between 1 and 60 characters.');
    }
    if (input.targetAmountMinor <= 0n) {
      throw new RangeError('Target amount must be greater than zero.');
    }
    const startingAmountMinor = input.startingAmountMinor ?? 0n;
    if (startingAmountMinor < 0n) {
      throw new RangeError('Starting saved amount cannot be negative.');
    }
    const currency = assertCurrencyCode(input.currency);
    const targetDate = input.targetDate?.trim() ? input.targetDate.trim() : null;
    if (targetDate !== null && !ISO_DATE_RE.test(targetDate)) {
      throw new RangeError(`Invalid target date: ${targetDate}`);
    }
    const tracking: GoalTrackingMode = input.tracking ?? 'contributions';
    const linkedAccountId = input.linkedAccountId ?? null;
    if (tracking === 'linked_account' && linkedAccountId === null) {
      throw new RangeError('Linked account is required when tracking mode is linked_account.');
    }
    if (tracking === 'contributions' && linkedAccountId !== null) {
      throw new RangeError('Linked account must be null when tracking mode is contributions.');
    }

    const notes = input.notes?.trim() ? input.notes.trim() : null;
    if (notes !== null && notes.length > 500) {
      throw new RangeError('Goal notes must be 500 characters or fewer.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      if (linkedAccountId !== null) {
        const acc = this.ctx.driver.getFirst<{ id: string; currency_code: string }>(
          'SELECT id, currency_code FROM accounts WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL;',
          [linkedAccountId, input.ledgerId],
        );
        if (!acc) {
          throw new ForeignKeyViolationError(`Linked account ${linkedAccountId} not found.`);
        }
        if (acc.currency_code !== currency) {
          throw new RangeError(
            `Linked account currency (${acc.currency_code}) must match goal currency (${currency}).`,
          );
        }
      }

      const id = this.ctx.nextUuid();
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const isAchievedOnCreate = startingAmountMinor >= input.targetAmountMinor;
      const status: GoalStatus = isAchievedOnCreate ? 'achieved' : 'active';
      const achievedAt = isAchievedOnCreate ? now : null;

      this.ctx.driver.run(
        `INSERT INTO savings_goals (
          id, ledger_id, name, target_amount_minor, currency_code, target_date,
          tracking, linked_account_id, starting_amount_minor, status, achieved_at,
          icon, color, notes, sort_key, created_at, updated_at, version, field_clock, origin_device_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'a0', ?, ?, 0, '{}', ?);`,
        [
          id,
          input.ledgerId,
          name,
          minorUnitsToSqliteInt(input.targetAmountMinor),
          currency,
          targetDate,
          tracking,
          linkedAccountId,
          minorUnitsToSqliteInt(startingAmountMinor),
          status,
          achievedAt,
          input.icon ?? 'target',
          input.color ?? 'chart.emerald',
          notes,
          now,
          now,
          this.ctx.deviceId,
        ],
      );

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: input.ledgerId,
        entity: 'savings_goal',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: ['name', 'target_amount_minor', 'currency_code', 'status'],
        payload: {
          id,
          ledger_id: input.ledgerId,
          name,
          target_amount_minor: serializeMinorUnits(input.targetAmountMinor),
          currency_code: currency,
          starting_amount_minor: serializeMinorUnits(startingAmountMinor),
          target_date: targetDate,
          status,
        },
      });

      this.ctx.driver.run('UPDATE savings_goals SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        id,
      ]);

      return this.getById(input.ledgerId, id)!;
    });
  }

  update(ledgerId: Uuid, goalId: Uuid, patch: UpdateSavingsGoalPatch): SavingsGoalRecord {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, goalId);
      if (!existing) {
        throw new ForeignKeyViolationError(`Savings goal ${goalId} not found.`);
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (nextName.length < 1 || nextName.length > 60) {
        throw new RangeError('Goal name must be between 1 and 60 characters.');
      }

      const nextTarget =
        patch.targetAmountMinor !== undefined
          ? patch.targetAmountMinor
          : existing.targetAmountMinor;
      if (nextTarget <= 0n) {
        throw new RangeError('Target amount must be greater than zero.');
      }

      const nextTargetDate =
        patch.targetDate !== undefined ? patch.targetDate?.trim() || null : existing.targetDate;
      if (nextTargetDate !== null && !ISO_DATE_RE.test(nextTargetDate)) {
        throw new RangeError(`Invalid target date: ${nextTargetDate}`);
      }

      const nextNotes = patch.notes !== undefined ? patch.notes?.trim() || null : existing.notes;
      if (nextNotes !== null && nextNotes.length > 500) {
        throw new RangeError('Goal notes must be 500 characters or fewer.');
      }

      const nextStatus = patch.status ?? existing.status;
      const now = this.ctx.nowMs();
      const nextAchievedAt = nextStatus === 'achieved' ? (existing.achievedAt ?? now) : null;
      const nextIcon = patch.icon !== undefined ? patch.icon : existing.icon;
      const nextColor = patch.color !== undefined ? patch.color : existing.color;
      const hlc = tickPersistedHlc(this.ctx);

      this.ctx.driver.run(
        `UPDATE savings_goals
         SET name = ?, target_amount_minor = ?, target_date = ?, status = ?,
             achieved_at = ?, icon = ?, color = ?, notes = ?, updated_at = ?
         WHERE id = ? AND ledger_id = ?;`,
        [
          nextName,
          minorUnitsToSqliteInt(nextTarget),
          nextTargetDate,
          nextStatus,
          nextAchievedAt,
          nextIcon,
          nextColor,
          nextNotes,
          now,
          goalId,
          ledgerId,
        ],
      );

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'savings_goal',
        entityId: goalId,
        op: 'upsert',
        baseVersion: existing.version,
        hlc,
        changedFields: ['name', 'target_amount_minor', 'target_date', 'status', 'notes'],
        payload: {
          id: goalId,
          ledger_id: ledgerId,
          name: nextName,
          target_amount_minor: serializeMinorUnits(nextTarget),
          target_date: nextTargetDate,
          status: nextStatus,
          notes: nextNotes,
        },
      });

      this.ctx.driver.run('UPDATE savings_goals SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        goalId,
      ]);

      return this.getById(ledgerId, goalId)!;
    });
  }

  deleteGoal(ledgerId: Uuid, goalId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, goalId);
      if (!existing) {
        return;
      }
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);

      this.ctx.driver.run(
        'UPDATE savings_goals SET deleted_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ?;',
        [now, now, goalId, ledgerId],
      );

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'savings_goal',
        entityId: goalId,
        op: 'delete',
        baseVersion: existing.version,
        hlc,
        changedFields: ['deleted_at'],
        payload: { id: goalId, ledger_id: ledgerId, deleted_at: now },
      });

      this.ctx.driver.run('UPDATE savings_goals SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        goalId,
      ]);
    });
  }

  addContribution(input: AddGoalContributionInput): GoalContributionRecord {
    if (input.amountMinor === 0n) {
      throw new RangeError('Contribution amount must be non-zero.');
    }
    if (!ISO_DATE_RE.test(input.contributedOn)) {
      throw new RangeError(`Invalid contribution date: ${input.contributedOn}`);
    }
    const note = input.note?.trim() ? input.note.trim() : null;
    if (note !== null && note.length > 140) {
      throw new RangeError('Contribution note must be 140 characters or fewer.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      const goal = this.getById(input.ledgerId, input.goalId);
      if (!goal) {
        throw new ForeignKeyViolationError(`Savings goal ${input.goalId} not found.`);
      }

      // Compute current saved balance strictly in bigint to guard against over-withdrawal.
      const existingContribs = this.listContributionsByGoal(input.ledgerId, input.goalId);
      let currentSaved = goal.startingAmountMinor;
      for (const c of existingContribs) {
        currentSaved += c.goalAmountMinor;
      }
      const nextSaved = currentSaved + input.amountMinor;
      if (nextSaved < 0n) {
        throw new RangeError('Withdrawal cannot exceed the current saved balance for this goal.');
      }

      const id = this.ctx.nextUuid();
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const amountSql = minorUnitsToSqliteInt(input.amountMinor);

      this.ctx.driver.run(
        `INSERT INTO goal_contributions (
          id, ledger_id, goal_id, amount_minor, currency_code, fx_rate_to_goal,
          goal_amount_minor, contributed_on, transaction_id, note,
          created_at, updated_at, version, field_clock, origin_device_id
        ) VALUES (?, ?, ?, ?, ?, '1', ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
        [
          id,
          input.ledgerId,
          input.goalId,
          amountSql,
          goal.currency,
          amountSql,
          input.contributedOn,
          input.transactionId ?? null,
          note,
          now,
          now,
          this.ctx.deviceId,
        ],
      );

      // Keep goal achieved status synchronized with current saved progress.
      if (goal.status === 'active' && nextSaved >= goal.targetAmountMinor) {
        this.ctx.driver.run(
          `UPDATE savings_goals SET status = 'achieved', achieved_at = ?, updated_at = ?
           WHERE id = ? AND ledger_id = ?;`,
          [now, now, goal.id, input.ledgerId],
        );
      } else if (goal.status === 'achieved' && nextSaved < goal.targetAmountMinor) {
        this.ctx.driver.run(
          `UPDATE savings_goals SET status = 'active', achieved_at = NULL, updated_at = ?
           WHERE id = ? AND ledger_id = ?;`,
          [now, goal.id, input.ledgerId],
        );
      }

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: input.ledgerId,
        entity: 'goal_contribution',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: ['goal_id', 'amount_minor', 'goal_amount_minor', 'contributed_on', 'note'],
        payload: {
          id,
          ledger_id: input.ledgerId,
          goal_id: input.goalId,
          amount_minor: serializeMinorUnits(input.amountMinor),
          currency_code: goal.currency,
          fx_rate_to_goal: '1',
          goal_amount_minor: serializeMinorUnits(input.amountMinor),
          contributed_on: input.contributedOn,
          note,
        },
      });

      this.ctx.driver.run('UPDATE goal_contributions SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        id,
      ]);

      const row = this.ctx.driver.getFirst<RawGoalContributionRow>(
        'SELECT * FROM goal_contributions WHERE id = ?;',
        [id],
      )!;
      return mapContributionRow(row);
    });
  }

  deleteContribution(ledgerId: Uuid, contributionId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.ctx.driver.getFirst<RawGoalContributionRow>(
        'SELECT * FROM goal_contributions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL;',
        [contributionId, ledgerId],
      );
      if (!existing) {
        return;
      }
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);

      this.ctx.driver.run(
        'UPDATE goal_contributions SET deleted_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ?;',
        [now, now, contributionId, ledgerId],
      );

      // Re-evaluate goal achieved state after deleting contribution.
      const goal = this.getById(ledgerId, existing.goal_id as Uuid);
      if (goal) {
        const remainingContribs = this.listContributionsByGoal(ledgerId, goal.id);
        let saved = goal.startingAmountMinor;
        for (const c of remainingContribs) {
          saved += c.goalAmountMinor;
        }
        if (goal.status === 'achieved' && saved < goal.targetAmountMinor) {
          this.ctx.driver.run(
            `UPDATE savings_goals SET status = 'active', achieved_at = NULL, updated_at = ?
             WHERE id = ? AND ledger_id = ?;`,
            [now, goal.id, ledgerId],
          );
        }
      }

      const mutation = this.outbox.enqueue({
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'goal_contribution',
        entityId: contributionId,
        op: 'delete',
        baseVersion: existing.version,
        hlc,
        changedFields: ['deleted_at'],
        payload: { id: contributionId, ledger_id: ledgerId, deleted_at: now },
      });

      this.ctx.driver.run('UPDATE goal_contributions SET last_mutation_id = ? WHERE id = ?;', [
        mutation?.mutationId ?? null,
        contributionId,
      ]);
    });
  }
}
