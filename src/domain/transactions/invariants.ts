/**
 * Transaction aggregate invariant validator (docs/specs/data-model.md §5.5, sync-protocol.md §8.6).
 * Enforces identical financial rules locally as the server push RPC.
 */
import { createFxRate, convertMoney } from '@/core/currency';
import { absBigInt, createMoney, MAX_AMOUNT_MINOR } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import type {
  TransactionAggregate,
  TransactionInvariantViolation,
  TransactionLine,
  TransactionValidationContext,
  TransactionValidationResult,
} from '@/domain/transactions/types';
import { TransactionInvariantError } from '@/domain/transactions/types';

export const MAX_LINES_PER_TRANSACTION = 50;

function validateCommonLine(
  tx: TransactionAggregate,
  line: TransactionLine,
  index: number,
  context: TransactionValidationContext,
  errors: TransactionInvariantViolation[],
): void {
  const path = `lines[${index}]`;

  if (line.position !== index) {
    errors.push({
      code: 'INVALID_LINE_POSITION',
      path: `${path}.position`,
      message: `Expected contiguous position ${index}, received ${line.position}`,
    });
  }

  if (line.amountMinor === 0n) {
    errors.push({
      code: 'ZERO_AMOUNT',
      path: `${path}.amountMinor`,
      message: 'Transaction line amount must be non-zero',
    });
  }

  if (absBigInt(line.amountMinor) > MAX_AMOUNT_MINOR) {
    errors.push({
      code: 'AMOUNT_OUT_OF_BOUNDS',
      path: `${path}.amountMinor`,
      message: `Line amount exceeds ±${MAX_AMOUNT_MINOR.toString()} minor units`,
    });
  }

  if (absBigInt(line.reportingAmountMinor) > MAX_AMOUNT_MINOR) {
    errors.push({
      code: 'AMOUNT_OUT_OF_BOUNDS',
      path: `${path}.reportingAmountMinor`,
      message: `Reporting amount exceeds ±${MAX_AMOUNT_MINOR.toString()} minor units`,
    });
  }

  const account = context.accountsById.get(line.accountId);
  if (!account) {
    errors.push({
      code: 'MISSING_ACCOUNT',
      path: `${path}.accountId`,
      message: `Account ${line.accountId} not found`,
    });
  } else {
    if (account.ledgerId !== tx.ledgerId) {
      errors.push({
        code: 'CROSS_LEDGER_ACCOUNT',
        path: `${path}.accountId`,
        message: `Account ${line.accountId} belongs to a different ledger`,
      });
    }
    if (account.currency !== line.currency) {
      errors.push({
        code: 'CURRENCY_MISMATCH',
        path: `${path}.currency`,
        message: `Line currency ${line.currency} does not match account currency ${account.currency}`,
      });
    }
  }

  if (line.fxRateSource === 'implied_transfer' && tx.type !== 'transfer') {
    errors.push({
      code: 'INVALID_FX_SNAPSHOT',
      path: `${path}.fxRateSource`,
      message: 'fxRateSource "implied_transfer" is only permitted on cross-currency transfers',
    });
  }

  // Verify immutable FX snapshot & exact half-even reportingAmountMinor (PF208 parity).
  if (absBigInt(line.amountMinor) <= MAX_AMOUNT_MINOR) {
    try {
      const fxRate = createFxRate({
        base: line.currency,
        quote: line.reportingCurrency,
        rate: line.fxRate,
        source: line.fxRateSource,
        date: line.fxRateDate,
      });
      const lineMoney = createMoney(line.amountMinor, line.currency);
      const expectedReporting = convertMoney(lineMoney, fxRate, 'half_even');
      if (expectedReporting.amountMinor !== line.reportingAmountMinor) {
        errors.push({
          code: 'REPORTING_AMOUNT_MISMATCH',
          path: `${path}.reportingAmountMinor`,
          message: `Expected reportingAmountMinor ${expectedReporting.amountMinor.toString()}, received ${line.reportingAmountMinor.toString()}`,
        });
      }
    } catch (err) {
      errors.push({
        code: 'INVALID_FX_SNAPSHOT',
        path: `${path}.fxRate`,
        message: err instanceof Error ? err.message : 'Invalid FX snapshot',
      });
    }
  }
}

function validateCategorizedType(
  tx: TransactionAggregate,
  expectedSign: 'positive' | 'negative',
  expectedCategoryKind: 'income' | 'expense',
  context: TransactionValidationContext,
  errors: TransactionInvariantViolation[],
): void {
  const firstAccountId = tx.lines[0]?.accountId;

  tx.lines.forEach((line, index) => {
    const path = `lines[${index}]`;

    if (line.role !== 'primary' && line.role !== 'split') {
      errors.push({
        code: 'INVALID_LINE_ROLE',
        path: `${path}.role`,
        message: `${tx.type} lines must use role "primary" or "split", got "${line.role}"`,
      });
    }

    if (expectedSign === 'positive' && line.amountMinor <= 0n) {
      errors.push({
        code: 'INVALID_LINE_SIGN',
        path: `${path}.amountMinor`,
        message: `${tx.type} lines must have strictly positive amountMinor`,
      });
    }

    if (expectedSign === 'negative' && line.amountMinor >= 0n) {
      errors.push({
        code: 'INVALID_LINE_SIGN',
        path: `${path}.amountMinor`,
        message: `${tx.type} lines must have strictly negative amountMinor`,
      });
    }

    if (tx.type === 'refund' && firstAccountId !== undefined && line.accountId !== firstAccountId) {
      errors.push({
        code: 'MIXED_ACCOUNTS',
        path: `${path}.accountId`,
        message: `All lines of a ${tx.type} transaction must post to the same account`,
      });
    }

    if (line.categoryId === null) {
      errors.push({
        code: 'MISSING_CATEGORY',
        path: `${path}.categoryId`,
        message: `${tx.type} lines require a category`,
      });
    } else {
      const category = context.categoriesById.get(line.categoryId);
      if (!category) {
        errors.push({
          code: 'MISSING_CATEGORY',
          path: `${path}.categoryId`,
          message: `Category ${line.categoryId} not found`,
        });
      } else {
        if (category.ledgerId !== tx.ledgerId) {
          errors.push({
            code: 'CROSS_LEDGER_CATEGORY',
            path: `${path}.categoryId`,
            message: `Category ${line.categoryId} belongs to a different ledger`,
          });
        }
        if (category.kind !== expectedCategoryKind) {
          errors.push({
            code: 'CATEGORY_KIND_MISMATCH',
            path: `${path}.categoryId`,
            message: `${tx.type} requires a "${expectedCategoryKind}" category, got "${category.kind}"`,
          });
        }
      }
    }
  });
}

function validateTransfer(tx: TransactionAggregate, errors: TransactionInvariantViolation[]): void {
  if (tx.lines.length !== 2) {
    errors.push({
      code: 'INVALID_TRANSFER_STRUCTURE',
      path: 'lines',
      message: `Transfer must contain exactly 2 lines (transfer_out and transfer_in), got ${tx.lines.length}`,
    });
    return;
  }

  const outLines = tx.lines.filter((l) => l.role === 'transfer_out');
  const inLines = tx.lines.filter((l) => l.role === 'transfer_in');

  if (outLines.length !== 1 || inLines.length !== 1) {
    errors.push({
      code: 'INVALID_TRANSFER_STRUCTURE',
      path: 'lines',
      message: 'Transfer must have exactly one "transfer_out" line and one "transfer_in" line',
    });
    return;
  }

  const outLine = outLines[0]!;
  const inLine = inLines[0]!;

  if (outLine.amountMinor >= 0n) {
    errors.push({
      code: 'INVALID_LINE_SIGN',
      path: 'lines',
      message: 'transfer_out line must have strictly negative amountMinor',
    });
  }

  if (inLine.amountMinor <= 0n) {
    errors.push({
      code: 'INVALID_LINE_SIGN',
      path: 'lines',
      message: 'transfer_in line must have strictly positive amountMinor',
    });
  }

  if (outLine.accountId === inLine.accountId) {
    errors.push({
      code: 'TRANSFER_SAME_ACCOUNT',
      path: 'lines',
      message: 'Transfer source and destination accounts must be different',
    });
  }

  tx.lines.forEach((line, index) => {
    if (line.categoryId !== null) {
      errors.push({
        code: 'UNEXPECTED_CATEGORY',
        path: `lines[${index}].categoryId`,
        message: 'Transfer lines must not have a category',
      });
    }
  });

  if (outLine.currency === inLine.currency) {
    if (outLine.amountMinor + inLine.amountMinor !== 0n) {
      errors.push({
        code: 'TRANSFER_UNBALANCED',
        path: 'lines',
        message: `Same-currency transfer legs must sum to 0 (got out=${outLine.amountMinor.toString()}, in=${inLine.amountMinor.toString()})`,
      });
    }
    if (outLine.fxRateSource === 'implied_transfer' || inLine.fxRateSource === 'implied_transfer') {
      errors.push({
        code: 'INVALID_FX_SNAPSHOT',
        path: 'lines',
        message: 'Same-currency transfer legs must not use fxRateSource "implied_transfer"',
      });
    }
  }
}

function validateSingleUncategorizedLine(
  tx: TransactionAggregate,
  context: TransactionValidationContext,
  errors: TransactionInvariantViolation[],
): void {
  if (tx.lines.length !== 1) {
    errors.push({
      code: 'INVALID_SINGLE_LINE_COUNT',
      path: 'lines',
      message: `${tx.type} transaction must contain exactly 1 line, got ${tx.lines.length}`,
    });
    return;
  }

  const line = tx.lines[0]!;
  if (line.role !== 'primary') {
    errors.push({
      code: 'INVALID_LINE_ROLE',
      path: 'lines[0].role',
      message: `${tx.type} line must have role "primary", got "${line.role}"`,
    });
  }

  if (line.categoryId !== null) {
    errors.push({
      code: 'UNEXPECTED_CATEGORY',
      path: 'lines[0].categoryId',
      message: `${tx.type} line must not have a category`,
    });
  }

  if (
    tx.type === 'opening_balance' &&
    tx.deletedAt === null &&
    tx.status !== 'void' &&
    context.existingOpeningBalanceAccountIds?.has(line.accountId)
  ) {
    errors.push({
      code: 'DUPLICATE_OPENING_BALANCE',
      path: 'lines[0].accountId',
      message: `Account ${line.accountId} already has an active opening_balance transaction`,
    });
  }
}

export function validateTransactionAggregate(
  tx: TransactionAggregate,
  context: TransactionValidationContext,
): TransactionValidationResult {
  const errors: TransactionInvariantViolation[] = [];

  if (!isValidIsoLocalDate(tx.localDate)) {
    errors.push({
      code: 'INVALID_DATE',
      path: 'localDate',
      message: `Invalid localDate "${tx.localDate}": expected valid Gregorian YYYY-MM-DD`,
    });
  }

  if (tx.lines.length === 0) {
    errors.push({
      code: 'EMPTY_LINES',
      path: 'lines',
      message: 'Transaction must have at least one line',
    });
    return { ok: false, errors };
  }

  if (tx.lines.length > MAX_LINES_PER_TRANSACTION) {
    errors.push({
      code: 'TOO_MANY_LINES',
      path: 'lines',
      message: `Transaction exceeds maximum of ${MAX_LINES_PER_TRANSACTION} lines`,
    });
  }

  const seenLineIds = new Set<string>();
  tx.lines.forEach((line, index) => {
    if (seenLineIds.has(line.id)) {
      errors.push({
        code: 'DUPLICATE_LINE_ID',
        path: `lines[${index}].id`,
        message: `Duplicate line ID ${line.id}`,
      });
    }
    seenLineIds.add(line.id);
    validateCommonLine(tx, line, index, context, errors);
  });

  switch (tx.type) {
    case 'income':
      validateCategorizedType(tx, 'positive', 'income', context, errors);
      break;
    case 'expense':
      validateCategorizedType(tx, 'negative', 'expense', context, errors);
      break;
    case 'refund':
      validateCategorizedType(tx, 'positive', 'expense', context, errors);
      break;
    case 'transfer':
      validateTransfer(tx, errors);
      break;
    case 'adjustment':
    case 'opening_balance':
      validateSingleUncategorizedLine(tx, context, errors);
      break;
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function assertValidTransactionAggregate(
  tx: TransactionAggregate,
  context: TransactionValidationContext,
): TransactionAggregate {
  const result = validateTransactionAggregate(tx, context);
  if (!result.ok) {
    throw new TransactionInvariantError(result.errors);
  }
  return tx;
}
