/**
 * Pure bigint helpers for multi-account split-tender expense/income transactions (M6 Stage 8).
 * Zero floating-point arithmetic, zero UI/React/SQLite dependencies (ADR-0010).
 */
import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { allocateMinorUnits } from '@/core/money';
import type { TransactionLine } from '@/domain/transactions/types';

export interface SplitTenderLegInput {
  readonly accountId: Uuid | null;
  /** Positive minor units entered for this leg, or null if blank/unparseable. */
  readonly amountMinor: bigint | null;
}

export interface SplitTenderEvaluation {
  readonly totalMinor: bigint;
  readonly allocatedMinor: bigint;
  /** totalMinor - allocatedMinor (>0n under-allocated, 0n matched, <0n over-allocated). */
  readonly remainingMinor: bigint;
  /** Strictly non-negative magnitude by which legs exceed totalMinor. */
  readonly overAllocatedMinor: bigint;
  readonly legCount: number;
  readonly hasMinimumLegs: boolean;
  readonly hasMissingAccount: boolean;
  readonly hasDuplicateAccount: boolean;
  readonly hasInvalidAmount: boolean;
  readonly isBalanced: boolean;
  readonly isValid: boolean;
}

/**
 * Evaluates a draft multi-account split-tender entry using exact bigint minor-unit arithmetic.
 */
export function evaluateSplitTenderLegs(
  totalMinor: bigint | null,
  legs: readonly SplitTenderLegInput[],
): SplitTenderEvaluation {
  const safeTotal = totalMinor !== null && totalMinor > 0n ? totalMinor : 0n;
  let allocatedMinor = 0n;
  let hasMissingAccount = false;
  let hasDuplicateAccount = false;
  let hasInvalidAmount = false;
  const seenAccounts = new Set<Uuid>();

  for (const leg of legs) {
    if (!leg.accountId) {
      hasMissingAccount = true;
    } else if (seenAccounts.has(leg.accountId)) {
      hasDuplicateAccount = true;
    } else {
      seenAccounts.add(leg.accountId);
    }

    if (leg.amountMinor === null || leg.amountMinor <= 0n) {
      hasInvalidAmount = true;
    } else {
      allocatedMinor += leg.amountMinor;
    }
  }

  const remainingMinor = safeTotal - allocatedMinor;
  const overAllocatedMinor = remainingMinor < 0n ? -remainingMinor : 0n;
  const hasMinimumLegs = legs.length >= 2;
  const isBalanced = safeTotal > 0n && remainingMinor === 0n;
  const isValid =
    hasMinimumLegs && !hasMissingAccount && !hasDuplicateAccount && !hasInvalidAmount && isBalanced;

  return Object.freeze({
    totalMinor: safeTotal,
    allocatedMinor,
    remainingMinor,
    overAllocatedMinor,
    legCount: legs.length,
    hasMinimumLegs,
    hasMissingAccount,
    hasDuplicateAccount,
    hasInvalidAmount,
    isBalanced,
    isValid,
  });
}

/**
 * Sums positive leg amounts (ignoring null/non-positive entries) in exact bigint minor units.
 */
export function sumSplitLegMinors(legs: readonly SplitTenderLegInput[]): bigint {
  let sum = 0n;
  for (const leg of legs) {
    if (leg.amountMinor !== null && leg.amountMinor > 0n) {
      sum += leg.amountMinor;
    }
  }
  return sum;
}

/**
 * Computes exact equal split portions using M2 largest-remainder allocation so leg portions
 * always sum identically to `totalMinor` without losing a single minor unit.
 */
export function computeEvenSplitLegAmounts(
  totalMinor: bigint,
  legCount: number,
): readonly bigint[] {
  if (totalMinor <= 0n || !Number.isInteger(legCount) || legCount < 2) {
    throw new RangeError('Even split requires a positive totalMinor and at least 2 legs.');
  }
  const weights = Array.from({ length: legCount }, () => 1n);
  return allocateMinorUnits(totalMinor, weights);
}

/**
 * Computes the exact positive minor-unit amount that makes a target leg balance the remaining
 * unallocated total (accounting for any existing amount currently entered in `targetIndex`).
 */
export function computeFillRemainingForLeg(
  totalMinor: bigint | null,
  legs: readonly SplitTenderLegInput[],
  targetIndex: number,
): bigint {
  if (totalMinor === null || totalMinor <= 0n || targetIndex < 0 || targetIndex >= legs.length) {
    return 0n;
  }
  let otherLegsSum = 0n;
  for (let i = 0; i < legs.length; i += 1) {
    if (i === targetIndex) continue;
    const amt = legs[i]?.amountMinor ?? null;
    if (amt !== null && amt > 0n) {
      otherLegsSum += amt;
    }
  }
  const remainingForLeg = totalMinor - otherLegsSum;
  return remainingForLeg > 0n ? remainingForLeg : 0n;
}

export interface TransactionLegsSummary {
  readonly distinctAccountIds: readonly Uuid[];
  readonly isMultiAccount: boolean;
  readonly allSameCurrency: boolean;
  readonly primaryCurrency: CurrencyCode | null;
  readonly reportingCurrency: CurrencyCode | null;
  /** Exact signed sum of line.amountMinor when allSameCurrency is true; otherwise 0n. */
  readonly totalNativeMinor: bigint;
  /** Exact signed sum of line.reportingAmountMinor across all lines. */
  readonly totalReportingMinor: bigint;
}

/**
 * Summarizes the account/currency footprint and exact totals of a transaction's lines.
 */
export function summarizeTransactionLegs(
  lines: readonly TransactionLine[],
): TransactionLegsSummary {
  if (lines.length === 0) {
    return Object.freeze({
      distinctAccountIds: Object.freeze([]),
      isMultiAccount: false,
      allSameCurrency: true,
      primaryCurrency: null,
      reportingCurrency: null,
      totalNativeMinor: 0n,
      totalReportingMinor: 0n,
    });
  }

  const primaryCurrency = lines[0]!.currency;
  const reportingCurrency = lines[0]!.reportingCurrency;
  const distinctAccountIds: Uuid[] = [];
  const seenAccounts = new Set<Uuid>();
  let allSameCurrency = true;
  let totalNativeMinor = 0n;
  let totalReportingMinor = 0n;

  for (const line of lines) {
    if (!seenAccounts.has(line.accountId)) {
      seenAccounts.add(line.accountId);
      distinctAccountIds.push(line.accountId);
    }
    if (line.currency !== primaryCurrency) {
      allSameCurrency = false;
    }
    totalNativeMinor += line.amountMinor;
    totalReportingMinor += line.reportingAmountMinor;
  }

  return Object.freeze({
    distinctAccountIds: Object.freeze(distinctAccountIds),
    isMultiAccount: distinctAccountIds.length > 1,
    allSameCurrency,
    primaryCurrency,
    reportingCurrency,
    totalNativeMinor: allSameCurrency ? totalNativeMinor : 0n,
    totalReportingMinor,
  });
}
