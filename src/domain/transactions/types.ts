/**
 * Pure TypeScript transaction domain types (docs/specs/data-model.md §4 & §5.5, ADR-0014).
 * Zero React Native, Expo, SQLite, or Supabase dependencies.
 */
import type { CurrencyCode, FxRateSource } from '@/core/currency';
import type { Uuid } from '@/core/ids';

export type AccountKind =
  'cash' | 'bank' | 'mobile_wallet' | 'credit_card' | 'savings' | 'investment' | 'loan' | 'other';

export type AccountClass = 'asset' | 'liability';

export function deriveAccountClass(kind: AccountKind): AccountClass {
  return kind === 'credit_card' || kind === 'loan' ? 'liability' : 'asset';
}

export interface AccountRef {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly kind: AccountKind;
  readonly currency: CurrencyCode;
  readonly includeInNetWorth?: boolean;
}

export type CategoryKind = 'income' | 'expense';

export interface CategoryRef {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly kind: CategoryKind;
}

export type TransactionType =
  'income' | 'expense' | 'refund' | 'transfer' | 'adjustment' | 'opening_balance';

export type TransactionStatus = 'cleared' | 'pending' | 'void';

export type TransactionSource = 'manual' | 'recurring' | 'receipt' | 'import' | 'backup_restore';

export type LineRole = 'primary' | 'split' | 'transfer_out' | 'transfer_in';

export interface TransactionLine {
  readonly id: Uuid;
  readonly position: number;
  readonly role: LineRole;
  readonly accountId: Uuid;
  readonly categoryId: Uuid | null;
  /** Signed minor units in the account's native currency (negative = outflow). */
  readonly amountMinor: bigint;
  readonly currency: CurrencyCode;
  /** Immutable reporting currency & FX snapshot captured at creation time. */
  readonly reportingCurrency: CurrencyCode;
  readonly fxRate: string;
  readonly fxRateSource: FxRateSource;
  readonly fxRateDate: string;
  readonly reportingAmountMinor: bigint;
  readonly memo: string | null;
}

export interface TransactionAggregate {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly type: TransactionType;
  readonly status: TransactionStatus;
  /** ISO-8601 UTC instant of the event. */
  readonly occurredAt: string;
  /** Calendar date YYYY-MM-DD in `timezone` (drives all period analytics). */
  readonly localDate: string;
  /** IANA timezone string, e.g. 'Asia/Karachi'. */
  readonly timezone: string;
  readonly description: string | null;
  readonly merchantId: Uuid | null;
  readonly notes: string | null;
  readonly source: TransactionSource;
  readonly recurringOccurrenceId: Uuid | null;
  readonly tagIds: readonly Uuid[];
  readonly lines: readonly TransactionLine[];
  readonly deletedAt: string | null;
}

export interface TransactionValidationContext {
  readonly accountsById: ReadonlyMap<Uuid, AccountRef>;
  readonly categoriesById: ReadonlyMap<Uuid, CategoryRef>;
  /**
   * Optional set of accounts that already have another active opening_balance transaction.
   * When provided, enforces at most one active opening_balance per account.
   */
  readonly existingOpeningBalanceAccountIds?: ReadonlySet<Uuid>;
}

export type InvariantViolationCode =
  | 'EMPTY_LINES'
  | 'TOO_MANY_LINES'
  | 'DUPLICATE_LINE_ID'
  | 'INVALID_LINE_POSITION'
  | 'ZERO_AMOUNT'
  | 'AMOUNT_OUT_OF_BOUNDS'
  | 'MISSING_ACCOUNT'
  | 'CROSS_LEDGER_ACCOUNT'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_FX_SNAPSHOT'
  | 'REPORTING_AMOUNT_MISMATCH'
  | 'INVALID_LINE_ROLE'
  | 'INVALID_LINE_SIGN'
  | 'MIXED_ACCOUNTS'
  | 'MISSING_CATEGORY'
  | 'UNEXPECTED_CATEGORY'
  | 'CROSS_LEDGER_CATEGORY'
  | 'CATEGORY_KIND_MISMATCH'
  | 'INVALID_TRANSFER_STRUCTURE'
  | 'TRANSFER_SAME_ACCOUNT'
  | 'TRANSFER_UNBALANCED'
  | 'INVALID_SINGLE_LINE_COUNT'
  | 'DUPLICATE_OPENING_BALANCE'
  | 'INVALID_DATE';

export interface TransactionInvariantViolation {
  readonly code: InvariantViolationCode;
  readonly path: string;
  readonly message: string;
}

export type TransactionValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly TransactionInvariantViolation[] };

export class TransactionInvariantError extends Error {
  readonly violations: readonly TransactionInvariantViolation[];

  constructor(violations: readonly TransactionInvariantViolation[]) {
    super(
      `Transaction invariant violation(s): ${violations.map((v) => `[${v.code} at ${v.path}] ${v.message}`).join('; ')}`,
    );
    this.name = 'TransactionInvariantError';
    this.violations = violations;
  }
}
