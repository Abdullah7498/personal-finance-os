/**
 * Transactions repository (docs/specs/data-model.md §5.5, sync-protocol.md §7.2 & §9).
 *
 * Every financial write executes atomically inside ONE `BEGIN IMMEDIATE` SQLite transaction:
 *   1. Validates all financial invariants using M2 domain builders/validators.
 *   2. Persists `transactions` + `transaction_lines` + `transaction_tags`.
 *   3. Appends a provisional `transaction_revisions` snapshot (never silently loses history).
 *   4. Appends an uncoalesced `sync_outbox` record chained via `parent_mutation_id`.
 *   5. Advances persisted HLC in `sync_state`.
 */
import type { CurrencyCode, FxRate, FxRateSource } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { serializeMinorUnits, type Money } from '@/core/money';
import {
  assertValidTransactionAggregate,
  buildCategorizedTransaction,
  buildTransferTransaction,
  buildUncategorizedTransaction,
  deriveAccountBalances,
  deriveCashFlowSummary,
  type CategorizedLineDraft,
  type CashFlowSummary,
  type DerivedAccountBalance,
  type LineRole,
  type TransactionAggregate,
  type TransactionLine,
  type TransactionSource,
  type TransactionStatus,
  type TransactionType,
  type TransactionValidationContext,
} from '@/domain/transactions';
import { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from '@/data/db/driver';
import { ForeignKeyViolationError } from '@/data/db/errors';
import { AccountRepository } from '@/data/repositories/accountRepository';
import { CategoryRepository } from '@/data/repositories/categoryRepository';
import {
  canonicalJsonStringify,
  tickPersistedHlc,
  type RepositoryContext,
} from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export type RevisionReason =
  'create' | 'edit' | 'void' | 'unvoid' | 'delete' | 'restore' | 'merge' | 'conflict_resolution';

export interface StoredTransaction {
  readonly aggregate: TransactionAggregate;
  readonly revision: number;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TransactionRevisionRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly transactionId: Uuid;
  readonly revision: number;
  readonly reason: RevisionReason;
  readonly snapshot: Record<string, unknown>;
  readonly changedFields: readonly string[];
  readonly mutationId: Uuid | null;
  readonly deviceId: Uuid | null;
  readonly actorUserId: string;
  readonly hlc: string;
  readonly createdAt: number;
  readonly isProvisional: boolean;
}

interface RawTxRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  type: string;
  status: string;
  occurred_at: number;
  local_date: string;
  timezone: string;
  description: string | null;
  merchant_id: string | null;
  notes: string | null;
  source: string;
  recurring_occurrence_id: string | null;
  revision: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

interface RawLineRow extends Record<string, unknown> {
  id: string;
  position: number;
  role: string;
  account_id: string;
  category_id: string | null;
  amount_minor: number;
  currency_code: string;
  reporting_currency: string;
  fx_rate: string;
  fx_rate_source: string;
  fx_rate_date: string;
  reporting_amount_minor: number;
  memo: string | null;
}

interface RawRevisionRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  transaction_id: string;
  revision: number;
  reason: string;
  snapshot: string;
  changed_fields: string;
  mutation_id: string | null;
  device_id: string | null;
  actor_user_id: string;
  hlc: string;
  created_at: number;
  is_provisional: number;
}

function serializeAggregateWirePayload(
  agg: TransactionAggregate,
  createdAtMs: number,
  updatedAtMs: number,
  deviceId: Uuid,
): Record<string, unknown> {
  return {
    id: agg.id,
    ledger_id: agg.ledgerId,
    type: agg.type,
    status: agg.status,
    occurred_at: agg.occurredAt,
    local_date: agg.localDate,
    timezone: agg.timezone,
    description: agg.description,
    merchant_id: agg.merchantId,
    notes: agg.notes,
    source: agg.source,
    recurring_occurrence_id: agg.recurringOccurrenceId,
    tag_ids: [...agg.tagIds],
    lines: agg.lines.map((line) => ({
      id: line.id,
      position: line.position,
      role: line.role,
      account_id: line.accountId,
      category_id: line.categoryId,
      amount_minor: serializeMinorUnits(line.amountMinor),
      currency_code: line.currency,
      reporting_currency: line.reportingCurrency,
      fx_rate: line.fxRate,
      fx_rate_source: line.fxRateSource,
      fx_rate_date: line.fxRateDate,
      reporting_amount_minor: serializeMinorUnits(line.reportingAmountMinor),
      memo: line.memo,
    })),
    created_at: new Date(createdAtMs).toISOString(),
    updated_at: new Date(updatedAtMs).toISOString(),
    origin_device_id: deviceId,
    deleted_at: agg.deletedAt,
  };
}

function diffChangedFields(prev: TransactionAggregate, next: TransactionAggregate): string[] {
  const fields: string[] = [];
  if (prev.type !== next.type) fields.push('type');
  if (prev.status !== next.status) fields.push('status');
  if (
    prev.occurredAt !== next.occurredAt ||
    prev.localDate !== next.localDate ||
    prev.timezone !== next.timezone
  ) {
    fields.push('occurred_at');
  }
  if (prev.description !== next.description) fields.push('description');
  if (prev.merchantId !== next.merchantId) fields.push('merchant_id');
  if (prev.notes !== next.notes) fields.push('notes');
  if (prev.deletedAt !== next.deletedAt) fields.push('deleted_at');
  if (canonicalJsonStringify([...prev.tagIds]) !== canonicalJsonStringify([...next.tagIds])) {
    fields.push('tag_ids');
  }

  const lineMoneySig = (lines: readonly TransactionLine[]) =>
    lines.map((l) => [
      l.id,
      l.position,
      l.role,
      l.accountId,
      l.amountMinor.toString(),
      l.currency,
      l.reportingCurrency,
      l.fxRate,
      l.fxRateSource,
      l.fxRateDate,
      l.reportingAmountMinor.toString(),
    ]);
  if (
    canonicalJsonStringify(lineMoneySig(prev.lines)) !==
    canonicalJsonStringify(lineMoneySig(next.lines))
  ) {
    fields.push('lines.money');
  }

  const lineCatSig = (lines: readonly TransactionLine[]) => lines.map((l) => [l.id, l.categoryId]);
  if (
    canonicalJsonStringify(lineCatSig(prev.lines)) !==
    canonicalJsonStringify(lineCatSig(next.lines))
  ) {
    fields.push('lines.categories');
  }

  const lineMemoSig = (lines: readonly TransactionLine[]) => lines.map((l) => [l.id, l.memo]);
  if (
    canonicalJsonStringify(lineMemoSig(prev.lines)) !==
    canonicalJsonStringify(lineMemoSig(next.lines))
  ) {
    fields.push('lines.memos');
  }

  return fields;
}

export class TransactionRepository {
  private readonly ctx: RepositoryContext;
  private readonly accounts: AccountRepository;
  private readonly categories: CategoryRepository;
  private readonly outbox: OutboxRepository;

  constructor(
    ctx: RepositoryContext,
    deps?: {
      readonly accounts?: AccountRepository;
      readonly categories?: CategoryRepository;
      readonly outbox?: OutboxRepository;
    },
  ) {
    this.ctx = ctx;
    this.outbox = deps?.outbox ?? new OutboxRepository(ctx);
    this.accounts = deps?.accounts ?? new AccountRepository(ctx, this.outbox);
    this.categories = deps?.categories ?? new CategoryRepository(ctx, this.outbox);
  }

  private buildValidationContext(
    ledgerId: Uuid,
    excludeTransactionId?: Uuid,
  ): TransactionValidationContext {
    const accountsById = this.accounts.listAccountRefs(ledgerId);
    const categoriesById = this.categories.listCategoryRefs(ledgerId);

    const obRows = excludeTransactionId
      ? this.ctx.driver.getAll<{ account_id: string }>(
          `SELECT DISTINCT tl.account_id
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           WHERE t.ledger_id = ? AND t.type = 'opening_balance'
             AND t.deleted_at IS NULL AND t.status != 'void' AND t.id != ?;`,
          [ledgerId, excludeTransactionId],
        )
      : this.ctx.driver.getAll<{ account_id: string }>(
          `SELECT DISTINCT tl.account_id
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           WHERE t.ledger_id = ? AND t.type = 'opening_balance'
             AND t.deleted_at IS NULL AND t.status != 'void';`,
          [ledgerId],
        );

    const existingOpeningBalanceAccountIds = new Set<Uuid>(obRows.map((r) => r.account_id as Uuid));

    return {
      accountsById,
      categoriesById,
      existingOpeningBalanceAccountIds,
    };
  }

  private hydrateRow(row: RawTxRow): StoredTransaction {
    const lineRows = this.ctx.driver.getAll<RawLineRow>(
      'SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY position ASC;',
      [row.id],
    );
    const tagRows = this.ctx.driver.getAll<{ tag_id: string }>(
      'SELECT tag_id FROM transaction_tags WHERE transaction_id = ? ORDER BY tag_id ASC;',
      [row.id],
    );

    const lines: TransactionLine[] = lineRows.map((lr) =>
      Object.freeze({
        id: lr.id as Uuid,
        position: lr.position,
        role: lr.role as LineRole,
        accountId: lr.account_id as Uuid,
        categoryId: lr.category_id as Uuid | null,
        amountMinor: sqliteIntToMinorUnits(lr.amount_minor),
        currency: lr.currency_code as CurrencyCode,
        reportingCurrency: lr.reporting_currency as CurrencyCode,
        fxRate: lr.fx_rate,
        fxRateSource: lr.fx_rate_source as FxRateSource,
        fxRateDate: lr.fx_rate_date,
        reportingAmountMinor: sqliteIntToMinorUnits(lr.reporting_amount_minor),
        memo: lr.memo,
      }),
    );

    const aggregate: TransactionAggregate = Object.freeze({
      id: row.id as Uuid,
      ledgerId: row.ledger_id as Uuid,
      type: row.type as TransactionType,
      status: row.status as TransactionStatus,
      occurredAt: new Date(row.occurred_at).toISOString(),
      localDate: row.local_date,
      timezone: row.timezone,
      description: row.description,
      merchantId: row.merchant_id as Uuid | null,
      notes: row.notes,
      source: row.source as TransactionSource,
      recurringOccurrenceId: row.recurring_occurrence_id as Uuid | null,
      tagIds: Object.freeze(tagRows.map((t) => t.tag_id as Uuid)),
      lines: Object.freeze(lines),
      deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at).toISOString(),
    });

    return Object.freeze({
      aggregate,
      revision: row.revision,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  private assertSameLedgerReferences(aggregate: TransactionAggregate): void {
    if (aggregate.merchantId !== null) {
      const merchant = this.ctx.driver.getFirst<{ ledger_id: string }>(
        'SELECT ledger_id FROM merchants WHERE id = ?;',
        [aggregate.merchantId],
      );
      if (!merchant || merchant.ledger_id !== aggregate.ledgerId) {
        throw new ForeignKeyViolationError(
          `Merchant ${aggregate.merchantId} does not belong to ledger ${aggregate.ledgerId}.`,
        );
      }
    }

    for (const tagId of aggregate.tagIds) {
      const tag = this.ctx.driver.getFirst<{ ledger_id: string }>(
        'SELECT ledger_id FROM tags WHERE id = ? AND deleted_at IS NULL;',
        [tagId],
      );
      if (!tag || tag.ledger_id !== aggregate.ledgerId) {
        throw new ForeignKeyViolationError(
          `Tag ${tagId} does not exist or does not belong to ledger ${aggregate.ledgerId}.`,
        );
      }
    }
  }

  private markBalanceCacheStale(accountIds: Iterable<Uuid>): void {
    const unique = new Set(accountIds);
    for (const accountId of unique) {
      this.ctx.driver.run('UPDATE account_balance_cache SET stale = 1 WHERE account_id = ?;', [
        accountId,
      ]);
    }
  }

  private persistNewAggregate(aggregate: TransactionAggregate): StoredTransaction {
    this.assertSameLedgerReferences(aggregate);
    const now = this.ctx.nowMs();
    const hlc = tickPersistedHlc(this.ctx);
    const mutationId = this.ctx.nextUuid();
    const occurredAtMs = Date.parse(aggregate.occurredAt);
    if (!Number.isSafeInteger(occurredAtMs)) {
      throw new Error(`Invalid ISO occurredAt timestamp: "${aggregate.occurredAt}"`);
    }

    this.ctx.driver.run(
      `INSERT INTO transactions (
         id, ledger_id, type, status, occurred_at, local_date, timezone,
         description, merchant_id, notes, source, recurring_occurrence_id,
         duplicate_of_id, duplicate_status, revision, deleted_at,
         created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'none', 1, NULL, ?, ?, 0, '{}', ?, ?);`,
      [
        aggregate.id,
        aggregate.ledgerId,
        aggregate.type,
        aggregate.status,
        occurredAtMs,
        aggregate.localDate,
        aggregate.timezone,
        aggregate.description,
        aggregate.merchantId,
        aggregate.notes,
        aggregate.source,
        aggregate.recurringOccurrenceId,
        now,
        now,
        mutationId,
        this.ctx.deviceId,
      ],
    );

    this.writeLinesAndTags(aggregate);
    this.markBalanceCacheStale(aggregate.lines.map((l) => l.accountId));

    const wirePayload = serializeAggregateWirePayload(aggregate, now, now, this.ctx.deviceId);
    const changedFields = [
      'type',
      'status',
      'occurred_at',
      'description',
      'merchant_id',
      'notes',
      'source',
      'recurring_occurrence_id',
      'tag_ids',
      'lines.money',
      'lines.categories',
      'lines.memos',
    ];

    this.insertProvisionalRevision({
      ledgerId: aggregate.ledgerId,
      transactionId: aggregate.id,
      revision: 1,
      reason: 'create',
      wirePayload,
      changedFields,
      mutationId,
      hlc,
      createdAt: now,
    });

    this.outbox.enqueue({
      mutationId,
      scopeType: 'ledger',
      scopeId: aggregate.ledgerId,
      entity: 'transaction',
      entityId: aggregate.id,
      op: 'upsert',
      baseVersion: null,
      hlc,
      changedFields,
      payload: wirePayload,
    });

    return this.getById(aggregate.ledgerId, aggregate.id, { includeDeleted: true })!;
  }

  private writeLinesAndTags(aggregate: TransactionAggregate): void {
    this.ctx.driver.run('DELETE FROM transaction_lines WHERE transaction_id = ?;', [aggregate.id]);
    for (const line of aggregate.lines) {
      this.ctx.driver.run(
        `INSERT INTO transaction_lines (
           id, ledger_id, transaction_id, position, role, account_id, category_id,
           amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source,
           fx_rate_date, reporting_amount_minor, memo
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          line.id,
          aggregate.ledgerId,
          aggregate.id,
          line.position,
          line.role,
          line.accountId,
          line.categoryId,
          minorUnitsToSqliteInt(line.amountMinor),
          line.currency,
          line.reportingCurrency,
          line.fxRate,
          line.fxRateSource,
          line.fxRateDate,
          minorUnitsToSqliteInt(line.reportingAmountMinor),
          line.memo,
        ],
      );
    }

    this.ctx.driver.run('DELETE FROM transaction_tags WHERE transaction_id = ?;', [aggregate.id]);
    for (const tagId of aggregate.tagIds) {
      this.ctx.driver.run(
        'INSERT INTO transaction_tags (transaction_id, tag_id, ledger_id) VALUES (?, ?, ?);',
        [aggregate.id, tagId, aggregate.ledgerId],
      );
    }
  }

  private insertProvisionalRevision(params: {
    readonly ledgerId: Uuid;
    readonly transactionId: Uuid;
    readonly revision: number;
    readonly reason: RevisionReason;
    readonly wirePayload: Record<string, unknown>;
    readonly changedFields: readonly string[];
    readonly mutationId: Uuid;
    readonly hlc: string;
    readonly createdAt: number;
  }): void {
    this.ctx.driver.run(
      `INSERT INTO transaction_revisions (
         id, ledger_id, transaction_id, revision, reason, snapshot, changed_fields,
         mutation_id, device_id, actor_user_id, hlc, created_at, version, is_provisional
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1);`,
      [
        this.ctx.nextUuid(),
        params.ledgerId,
        params.transactionId,
        params.revision,
        params.reason,
        canonicalJsonStringify(params.wirePayload),
        canonicalJsonStringify([...params.changedFields].sort()),
        params.mutationId,
        this.ctx.deviceId,
        this.ctx.actorUserId,
        params.hlc,
        params.createdAt,
      ],
    );
  }

  createCategorized(params: {
    readonly id?: Uuid;
    readonly ledgerId: Uuid;
    readonly type: 'income' | 'expense' | 'refund';
    readonly status?: TransactionStatus;
    readonly occurredAt: string;
    readonly localDate: string;
    readonly timezone: string;
    readonly accountId: Uuid;
    readonly fxRate: FxRate;
    readonly description?: string | null;
    readonly merchantId?: Uuid | null;
    readonly notes?: string | null;
    readonly source?: TransactionSource;
    readonly tagIds?: readonly Uuid[];
    readonly lines: readonly (Omit<CategorizedLineDraft, 'id'> & { readonly id?: Uuid })[];
  }): StoredTransaction {
    return this.ctx.driver.withImmediateTransaction(() => {
      const validationCtx = this.buildValidationContext(params.ledgerId);
      const aggregate = buildCategorizedTransaction(
        {
          id: params.id ?? this.ctx.nextUuid(),
          ledgerId: params.ledgerId,
          type: params.type,
          status: params.status,
          occurredAt: params.occurredAt,
          localDate: params.localDate,
          timezone: params.timezone,
          accountId: params.accountId,
          fxRate: params.fxRate,
          description: params.description,
          merchantId: params.merchantId,
          notes: params.notes,
          source: params.source,
          tagIds: params.tagIds,
          lines: params.lines.map((l) => ({
            ...l,
            id: l.id ?? this.ctx.nextUuid(),
          })),
        },
        validationCtx,
      );

      return this.persistNewAggregate(aggregate);
    });
  }

  createTransfer(params: {
    readonly id?: Uuid;
    readonly ledgerId: Uuid;
    readonly status?: TransactionStatus;
    readonly occurredAt: string;
    readonly localDate: string;
    readonly timezone: string;
    readonly fromAccountId: Uuid;
    readonly toAccountId: Uuid;
    readonly outAmount: Money;
    readonly inAmount: Money;
    readonly outFxRate: FxRate;
    readonly inFxRate: FxRate;
    readonly description?: string | null;
    readonly notes?: string | null;
    readonly source?: TransactionSource;
    readonly tagIds?: readonly Uuid[];
  }): StoredTransaction {
    return this.ctx.driver.withImmediateTransaction(() => {
      const validationCtx = this.buildValidationContext(params.ledgerId);
      const aggregate = buildTransferTransaction(
        {
          id: params.id ?? this.ctx.nextUuid(),
          ledgerId: params.ledgerId,
          status: params.status,
          occurredAt: params.occurredAt,
          localDate: params.localDate,
          timezone: params.timezone,
          outLineId: this.ctx.nextUuid(),
          inLineId: this.ctx.nextUuid(),
          fromAccountId: params.fromAccountId,
          toAccountId: params.toAccountId,
          outAmount: params.outAmount,
          inAmount: params.inAmount,
          outFxRate: params.outFxRate,
          inFxRate: params.inFxRate,
          description: params.description,
          notes: params.notes,
          source: params.source,
          tagIds: params.tagIds,
        },
        validationCtx,
      );

      return this.persistNewAggregate(aggregate);
    });
  }

  createUncategorized(params: {
    readonly id?: Uuid;
    readonly ledgerId: Uuid;
    readonly type: 'opening_balance' | 'adjustment';
    readonly status?: TransactionStatus;
    readonly occurredAt: string;
    readonly localDate: string;
    readonly timezone: string;
    readonly accountId: Uuid;
    readonly amount: Money;
    readonly fxRate: FxRate;
    readonly description?: string | null;
    readonly notes?: string | null;
    readonly memo?: string | null;
  }): StoredTransaction {
    return this.ctx.driver.withImmediateTransaction(() => {
      const validationCtx = this.buildValidationContext(params.ledgerId);
      const aggregate = buildUncategorizedTransaction(
        {
          id: params.id ?? this.ctx.nextUuid(),
          ledgerId: params.ledgerId,
          type: params.type,
          status: params.status,
          occurredAt: params.occurredAt,
          localDate: params.localDate,
          timezone: params.timezone,
          lineId: this.ctx.nextUuid(),
          accountId: params.accountId,
          amount: params.amount,
          fxRate: params.fxRate,
          description: params.description,
          notes: params.notes,
          memo: params.memo,
        },
        validationCtx,
      );

      return this.persistNewAggregate(aggregate);
    });
  }

  /**
   * Explicitly updates a transaction, recording a new provisional revision and appending
   * a chained (`parent_mutation_id`) outbox entry atomically.
   */
  update(
    ledgerId: Uuid,
    transactionId: Uuid,
    transform: (current: TransactionAggregate) => TransactionAggregate,
    reason: RevisionReason = 'edit',
  ): StoredTransaction {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, transactionId, { includeDeleted: true });
      if (!existing) {
        throw new Error(`Transaction ${transactionId} not found in ledger ${ledgerId}.`);
      }

      const candidate = transform(existing.aggregate);
      if (candidate.id !== existing.aggregate.id || candidate.ledgerId !== ledgerId) {
        throw new Error('Cannot mutate transaction id or ledgerId during update.');
      }
      if (
        candidate.source !== existing.aggregate.source ||
        candidate.recurringOccurrenceId !== existing.aggregate.recurringOccurrenceId
      ) {
        throw new Error(
          'Cannot mutate immutable transaction source or recurringOccurrenceId during update.',
        );
      }
      if (existing.aggregate.deletedAt !== null && reason !== 'restore') {
        throw new Error(
          'Cannot edit a soft-deleted transaction without explicitly restoring it first.',
        );
      }
      if (reason === 'restore' && candidate.deletedAt !== null) {
        throw new Error('Restoring a transaction requires setting deletedAt to null.');
      }

      const validationCtx = this.buildValidationContext(ledgerId, transactionId);
      assertValidTransactionAggregate(candidate, validationCtx);
      this.assertSameLedgerReferences(candidate);

      const changedFields = diffChangedFields(existing.aggregate, candidate);
      if (changedFields.length === 0) {
        return existing;
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();
      const nextRevision = existing.revision + 1;
      const occurredAtMs = Date.parse(candidate.occurredAt);
      if (!Number.isSafeInteger(occurredAtMs)) {
        throw new Error(`Invalid ISO occurredAt timestamp: "${candidate.occurredAt}"`);
      }
      const deletedAtMs = candidate.deletedAt === null ? null : Date.parse(candidate.deletedAt);
      if (deletedAtMs !== null && !Number.isSafeInteger(deletedAtMs)) {
        throw new Error(`Invalid ISO deletedAt timestamp: "${candidate.deletedAt ?? ''}"`);
      }

      this.ctx.driver.run(
        `UPDATE transactions
         SET type = ?, status = ?, occurred_at = ?, local_date = ?, timezone = ?,
             description = ?, merchant_id = ?, notes = ?, revision = ?, deleted_at = ?,
             updated_at = ?, last_mutation_id = ?, origin_device_id = ?
         WHERE ledger_id = ? AND id = ?;`,
        [
          candidate.type,
          candidate.status,
          occurredAtMs,
          candidate.localDate,
          candidate.timezone,
          candidate.description,
          candidate.merchantId,
          candidate.notes,
          nextRevision,
          deletedAtMs,
          now,
          mutationId,
          this.ctx.deviceId,
          ledgerId,
          transactionId,
        ],
      );

      this.writeLinesAndTags(candidate);
      this.markBalanceCacheStale([
        ...existing.aggregate.lines.map((l) => l.accountId),
        ...candidate.lines.map((l) => l.accountId),
      ]);

      const wirePayload = serializeAggregateWirePayload(
        candidate,
        existing.createdAt,
        now,
        this.ctx.deviceId,
      );

      this.insertProvisionalRevision({
        ledgerId,
        transactionId,
        revision: nextRevision,
        reason,
        wirePayload,
        changedFields,
        mutationId,
        hlc,
        createdAt: now,
      });

      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'transaction',
        entityId: transactionId,
        op: candidate.deletedAt !== null ? 'delete' : 'upsert',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields,
        payload: wirePayload,
      });

      return this.getById(ledgerId, transactionId, { includeDeleted: true })!;
    });
  }

  void(ledgerId: Uuid, transactionId: Uuid): StoredTransaction {
    return this.update(ledgerId, transactionId, (cur) => ({ ...cur, status: 'void' }), 'void');
  }

  softDelete(ledgerId: Uuid, transactionId: Uuid): StoredTransaction {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, transactionId, { includeDeleted: true });
      if (!existing) {
        throw new Error(`Transaction ${transactionId} not found in ledger ${ledgerId}.`);
      }
      if (existing.aggregate.deletedAt !== null) {
        return existing;
      }
      const deletedIso = new Date(this.ctx.nowMs()).toISOString();
      return this.update(
        ledgerId,
        transactionId,
        (cur) => ({ ...cur, deletedAt: deletedIso }),
        'delete',
      );
    });
  }

  getById(
    ledgerId: Uuid,
    transactionId: Uuid,
    options?: { readonly includeDeleted?: boolean },
  ): StoredTransaction | null {
    const sql = options?.includeDeleted
      ? 'SELECT * FROM transactions WHERE ledger_id = ? AND id = ?;'
      : 'SELECT * FROM transactions WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;';
    const row = this.ctx.driver.getFirst<RawTxRow>(sql, [ledgerId, transactionId]);
    return row ? this.hydrateRow(row) : null;
  }

  listByLedger(
    ledgerId: Uuid,
    options?: { readonly includeDeleted?: boolean },
  ): StoredTransaction[] {
    const sql = options?.includeDeleted
      ? 'SELECT * FROM transactions WHERE ledger_id = ? ORDER BY local_date DESC, occurred_at DESC, id DESC;'
      : 'SELECT * FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY local_date DESC, occurred_at DESC, id DESC;';
    return this.ctx.driver.getAll<RawTxRow>(sql, [ledgerId]).map((r) => this.hydrateRow(r));
  }

  listRevisions(ledgerId: Uuid, transactionId: Uuid): TransactionRevisionRecord[] {
    const rows = this.ctx.driver.getAll<RawRevisionRow>(
      `SELECT * FROM transaction_revisions
       WHERE ledger_id = ? AND transaction_id = ?
       ORDER BY revision ASC;`,
      [ledgerId, transactionId],
    );
    return rows.map((r) =>
      Object.freeze({
        id: r.id as Uuid,
        ledgerId: r.ledger_id as Uuid,
        transactionId: r.transaction_id as Uuid,
        revision: r.revision,
        reason: r.reason as RevisionReason,
        snapshot: JSON.parse(r.snapshot) as Record<string, unknown>,
        changedFields: Object.freeze(JSON.parse(r.changed_fields) as string[]),
        mutationId: r.mutation_id as Uuid | null,
        deviceId: r.device_id as Uuid | null,
        actorUserId: r.actor_user_id,
        hlc: r.hlc,
        createdAt: r.created_at,
        isProvisional: r.is_provisional === 1,
      }),
    );
  }

  deriveBalances(ledgerId: Uuid): ReadonlyMap<Uuid, DerivedAccountBalance> {
    const accounts = [...this.accounts.listAccountRefs(ledgerId).values()];
    const txs = this.listByLedger(ledgerId, { includeDeleted: true }).map((s) => s.aggregate);
    return deriveAccountBalances(accounts, txs);
  }

  deriveCashFlow(ledgerId: Uuid, reportingCurrency: CurrencyCode): CashFlowSummary {
    const txs = this.listByLedger(ledgerId, { includeDeleted: true }).map((s) => s.aggregate);
    return deriveCashFlowSummary(txs, reportingCurrency);
  }
}
