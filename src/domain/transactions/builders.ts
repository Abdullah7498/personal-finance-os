/**
 * Validated immutable builders for transaction aggregates (ADR-0010, ADR-0014).
 * Computes and freezes FX snapshots at creation time without mutating historical inputs.
 */
import { createFxSnapshot, type FxRate } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney, type Money } from '@/core/money';
import { assertValidTransactionAggregate } from '@/domain/transactions/invariants';
import {
  TransactionInvariantError,
  type TransactionAggregate,
  type TransactionLine,
  type TransactionSource,
  type TransactionStatus,
  type TransactionValidationContext,
} from '@/domain/transactions/types';

export interface BaseTransactionMeta {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly status?: TransactionStatus;
  readonly occurredAt: string;
  readonly localDate: string;
  readonly timezone: string;
  readonly description?: string | null;
  readonly merchantId?: Uuid | null;
  readonly notes?: string | null;
  readonly source?: TransactionSource;
  readonly recurringOccurrenceId?: Uuid | null;
  readonly tagIds?: readonly Uuid[];
}

export interface CategorizedLineDraft {
  readonly id: Uuid;
  readonly categoryId: Uuid;
  /** Signed minor units (positive for income/refund, negative for expense). */
  readonly amountMinor: bigint;
  /** Optional per-line account override for multi-account split-tender expense/income. */
  readonly accountId?: Uuid;
  /** Optional per-line FX snapshot override when a split leg uses a different account currency. */
  readonly fxRate?: FxRate;
  readonly memo?: string | null;
}

export function buildCategorizedTransaction(
  params: BaseTransactionMeta & {
    readonly type: 'income' | 'expense' | 'refund';
    readonly accountId: Uuid;
    readonly fxRate: FxRate;
    readonly lines: readonly CategorizedLineDraft[];
  },
  context: TransactionValidationContext,
): TransactionAggregate {
  const builtLines: TransactionLine[] = params.lines.map((draft, index) => {
    const lineAccountId = draft.accountId ?? params.accountId;
    const lineFxRate = draft.fxRate ?? params.fxRate;
    const account = context.accountsById.get(lineAccountId);
    const lineCurrency = account ? account.currency : lineFxRate.base;
    const money = createMoney(draft.amountMinor, lineCurrency);
    const snapshot = createFxSnapshot(money, lineFxRate);
    return Object.freeze({
      id: draft.id,
      position: index,
      role: params.lines.length === 1 ? 'primary' : 'split',
      accountId: lineAccountId,
      categoryId: draft.categoryId,
      amountMinor: money.amountMinor,
      currency: money.currency,
      reportingCurrency: snapshot.reportingCurrency,
      fxRate: snapshot.fxRate,
      fxRateSource: snapshot.fxRateSource,
      fxRateDate: snapshot.fxRateDate,
      reportingAmountMinor: snapshot.reportingAmountMinor,
      memo: draft.memo ?? null,
    });
  });

  const aggregate: TransactionAggregate = Object.freeze({
    id: params.id,
    ledgerId: params.ledgerId,
    type: params.type,
    status: params.status ?? 'cleared',
    occurredAt: params.occurredAt,
    localDate: params.localDate,
    timezone: params.timezone,
    description: params.description ?? null,
    merchantId: params.merchantId ?? null,
    notes: params.notes ?? null,
    source: params.source ?? 'manual',
    recurringOccurrenceId: params.recurringOccurrenceId ?? null,
    tagIds: Object.freeze([...(params.tagIds ?? [])]),
    lines: Object.freeze(builtLines),
    deletedAt: null,
  });

  return assertValidTransactionAggregate(aggregate, context);
}

export function buildTransferTransaction(
  params: BaseTransactionMeta & {
    readonly outLineId: Uuid;
    readonly inLineId: Uuid;
    readonly fromAccountId: Uuid;
    readonly toAccountId: Uuid;
    /** Positive magnitude leaving fromAccount (stored as negative on transfer_out). */
    readonly outAmount: Money;
    /** Positive magnitude arriving in toAccount (stored as positive on transfer_in). */
    readonly inAmount: Money;
    readonly outFxRate: FxRate;
    readonly inFxRate: FxRate;
  },
  context: TransactionValidationContext,
): TransactionAggregate {
  if (params.outAmount.amountMinor <= 0n || params.inAmount.amountMinor <= 0n) {
    throw new TransactionInvariantError([
      {
        code: 'INVALID_LINE_SIGN',
        path: params.outAmount.amountMinor <= 0n ? 'outAmount' : 'inAmount',
        message:
          'Transfer builder requires strictly positive magnitudes for outAmount and inAmount',
      },
    ]);
  }

  const signedOut = createMoney(-params.outAmount.amountMinor, params.outAmount.currency);
  const signedIn = createMoney(params.inAmount.amountMinor, params.inAmount.currency);

  const outSnap = createFxSnapshot(signedOut, params.outFxRate);
  const inSnap = createFxSnapshot(signedIn, params.inFxRate);

  const outLine: TransactionLine = Object.freeze({
    id: params.outLineId,
    position: 0,
    role: 'transfer_out',
    accountId: params.fromAccountId,
    categoryId: null,
    amountMinor: signedOut.amountMinor,
    currency: signedOut.currency,
    reportingCurrency: outSnap.reportingCurrency,
    fxRate: outSnap.fxRate,
    fxRateSource: outSnap.fxRateSource,
    fxRateDate: outSnap.fxRateDate,
    reportingAmountMinor: outSnap.reportingAmountMinor,
    memo: null,
  });

  const inLine: TransactionLine = Object.freeze({
    id: params.inLineId,
    position: 1,
    role: 'transfer_in',
    accountId: params.toAccountId,
    categoryId: null,
    amountMinor: signedIn.amountMinor,
    currency: signedIn.currency,
    reportingCurrency: inSnap.reportingCurrency,
    fxRate: inSnap.fxRate,
    fxRateSource: inSnap.fxRateSource,
    fxRateDate: inSnap.fxRateDate,
    reportingAmountMinor: inSnap.reportingAmountMinor,
    memo: null,
  });

  const aggregate: TransactionAggregate = Object.freeze({
    id: params.id,
    ledgerId: params.ledgerId,
    type: 'transfer',
    status: params.status ?? 'cleared',
    occurredAt: params.occurredAt,
    localDate: params.localDate,
    timezone: params.timezone,
    description: params.description ?? null,
    merchantId: params.merchantId ?? null,
    notes: params.notes ?? null,
    source: params.source ?? 'manual',
    recurringOccurrenceId: params.recurringOccurrenceId ?? null,
    tagIds: Object.freeze([...(params.tagIds ?? [])]),
    lines: Object.freeze([outLine, inLine]),
    deletedAt: null,
  });

  return assertValidTransactionAggregate(aggregate, context);
}

export function buildUncategorizedTransaction(
  params: BaseTransactionMeta & {
    readonly type: 'opening_balance' | 'adjustment';
    readonly lineId: Uuid;
    readonly accountId: Uuid;
    readonly amount: Money;
    readonly fxRate: FxRate;
    readonly memo?: string | null;
  },
  context: TransactionValidationContext,
): TransactionAggregate {
  const snap = createFxSnapshot(params.amount, params.fxRate);

  const line: TransactionLine = Object.freeze({
    id: params.lineId,
    position: 0,
    role: 'primary',
    accountId: params.accountId,
    categoryId: null,
    amountMinor: params.amount.amountMinor,
    currency: params.amount.currency,
    reportingCurrency: snap.reportingCurrency,
    fxRate: snap.fxRate,
    fxRateSource: snap.fxRateSource,
    fxRateDate: snap.fxRateDate,
    reportingAmountMinor: snap.reportingAmountMinor,
    memo: params.memo ?? null,
  });

  const aggregate: TransactionAggregate = Object.freeze({
    id: params.id,
    ledgerId: params.ledgerId,
    type: params.type,
    status: params.status ?? 'cleared',
    occurredAt: params.occurredAt,
    localDate: params.localDate,
    timezone: params.timezone,
    description: params.description ?? null,
    merchantId: params.merchantId ?? null,
    notes: params.notes ?? null,
    source: params.source ?? 'manual',
    recurringOccurrenceId: params.recurringOccurrenceId ?? null,
    tagIds: Object.freeze([...(params.tagIds ?? [])]),
    lines: Object.freeze([line]),
    deletedAt: null,
  });

  return assertValidTransactionAggregate(aggregate, context);
}
