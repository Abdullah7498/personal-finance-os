/**
 * Strict schema & financial-invariant validation for encrypted backup snapshots
 * before encryption and before restore (ADR-0010, ADR-0022).
 */
import { isCurrencyCode, parseFxRateString, type FxRateSource } from '@/core/currency';
import { MAX_AMOUNT_MINOR } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import { BackupValidationError } from '@/services/backup/errors';
import type {
  BackupAccountRecord,
  BackupCategoryRecord,
  BackupSnapshotV1,
  BackupTransactionLineRecord,
  BackupTransactionRecord,
} from '@/services/backup/types';

const INTEGER_STRING_REGEX = /^-?\d+$/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_ACCOUNT_KINDS = new Set([
  'cash',
  'bank',
  'mobile_wallet',
  'credit_card',
  'savings',
  'investment',
  'loan',
  'other',
]);

const VALID_TX_TYPES = new Set([
  'income',
  'expense',
  'refund',
  'transfer',
  'adjustment',
  'opening_balance',
]);

const VALID_TX_STATUSES = new Set(['cleared', 'pending', 'void']);
const VALID_TX_SOURCES = new Set(['manual', 'recurring', 'receipt', 'import', 'backup_restore']);
const VALID_LINE_ROLES = new Set(['primary', 'split', 'transfer_out', 'transfer_in']);
const VALID_FX_SOURCES = new Set<FxRateSource>([
  'identity',
  'provider_open_er_api',
  'provider_currency_api',
  'cached',
  'manual',
  'implied_transfer',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoPrototypePollution(value: unknown, path: string, depth = 0): void {
  if (depth > 20) {
    throw new BackupValidationError('Backup structure exceeds maximum nesting depth.', path);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoPrototypePollution(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new BackupValidationError('Backup contains forbidden object property key.', path);
      }
      assertNoPrototypePollution(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        depth + 1,
      );
    }
  }
}

function assertNonEmptyString(value: unknown, path: string, maxLen = 256): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLen) {
    throw new BackupValidationError(`Expected non-empty string at ${path}.`, path);
  }
  return value;
}

function assertIntegerMinorString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !INTEGER_STRING_REGEX.test(value)) {
    throw new BackupValidationError(
      `Expected exact integer minor-unit string at ${path} (floats are forbidden).`,
      path,
    );
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new BackupValidationError(`Invalid integer minor-unit string at ${path}.`, path);
  }
  const abs = parsed < 0n ? -parsed : parsed;
  if (abs > MAX_AMOUNT_MINOR) {
    throw new BackupValidationError(`Minor-unit amount exceeds bounds at ${path}.`, path);
  }
  return value;
}

function validateAccount(raw: unknown, index: number, ledgerId: string): BackupAccountRecord {
  const path = `accounts[${index}]`;
  if (!isPlainRecord(raw)) {
    throw new BackupValidationError(`Invalid account record at ${path}.`, path);
  }
  const id = assertNonEmptyString(raw.id, `${path}.id`, 64);
  const accLedgerId = assertNonEmptyString(raw.ledgerId, `${path}.ledgerId`, 64);
  if (accLedgerId !== ledgerId) {
    throw new BackupValidationError(`Account belongs to a different ledger at ${path}.`, path);
  }
  const name = assertNonEmptyString(raw.name, `${path}.name`, 60);
  if (typeof raw.kind !== 'string' || !VALID_ACCOUNT_KINDS.has(raw.kind)) {
    throw new BackupValidationError(`Unsupported account kind at ${path}.kind.`, `${path}.kind`);
  }
  if (typeof raw.currency !== 'string' || !isCurrencyCode(raw.currency)) {
    throw new BackupValidationError(
      `Unsupported currency at ${path}.currency.`,
      `${path}.currency`,
    );
  }
  if (typeof raw.includeInNetWorth !== 'boolean') {
    throw new BackupValidationError(
      `Expected boolean includeInNetWorth at ${path}.`,
      `${path}.includeInNetWorth`,
    );
  }

  return {
    id,
    ledgerId: accLedgerId,
    name,
    kind: raw.kind,
    currency: raw.currency,
    includeInNetWorth: raw.includeInNetWorth,
    archivedAt: typeof raw.archivedAt === 'string' ? raw.archivedAt : null,
    deletedAt: typeof raw.deletedAt === 'string' ? raw.deletedAt : null,
  };
}

function validateCategory(raw: unknown, index: number, ledgerId: string): BackupCategoryRecord {
  const path = `categories[${index}]`;
  if (!isPlainRecord(raw)) {
    throw new BackupValidationError(`Invalid category record at ${path}.`, path);
  }
  const id = assertNonEmptyString(raw.id, `${path}.id`, 64);
  const catLedgerId = assertNonEmptyString(raw.ledgerId, `${path}.ledgerId`, 64);
  if (catLedgerId !== ledgerId) {
    throw new BackupValidationError(`Category belongs to a different ledger at ${path}.`, path);
  }
  const name = assertNonEmptyString(raw.name, `${path}.name`, 40);
  if (raw.kind !== 'income' && raw.kind !== 'expense') {
    throw new BackupValidationError(`Invalid category kind at ${path}.kind.`, `${path}.kind`);
  }
  if (typeof raw.isSystem !== 'boolean') {
    throw new BackupValidationError(`Expected boolean isSystem at ${path}.`, `${path}.isSystem`);
  }

  return {
    id,
    ledgerId: catLedgerId,
    name,
    kind: raw.kind,
    parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
    slug: typeof raw.slug === 'string' ? raw.slug : null,
    isSystem: raw.isSystem,
    deletedAt: typeof raw.deletedAt === 'string' ? raw.deletedAt : null,
  };
}

function validateTransactionLine(
  raw: unknown,
  txType: BackupTransactionRecord['type'],
  txIndex: number,
  lineIndex: number,
): BackupTransactionLineRecord {
  const path = `transactions[${txIndex}].lines[${lineIndex}]`;
  if (!isPlainRecord(raw)) {
    throw new BackupValidationError(`Invalid transaction line at ${path}.`, path);
  }

  const id = assertNonEmptyString(raw.id, `${path}.id`, 64);
  if (typeof raw.position !== 'number' || !Number.isInteger(raw.position) || raw.position < 0) {
    throw new BackupValidationError(
      `Invalid line position at ${path}.position.`,
      `${path}.position`,
    );
  }
  if (typeof raw.role !== 'string' || !VALID_LINE_ROLES.has(raw.role)) {
    throw new BackupValidationError(`Invalid line role at ${path}.role.`, `${path}.role`);
  }
  const accountId = assertNonEmptyString(raw.accountId, `${path}.accountId`, 64);
  if (raw.categoryId !== null && typeof raw.categoryId !== 'string') {
    throw new BackupValidationError(
      `Invalid categoryId at ${path}.categoryId.`,
      `${path}.categoryId`,
    );
  }
  const amountMinor = assertIntegerMinorString(raw.amountMinor, `${path}.amountMinor`);
  if (BigInt(amountMinor) === 0n) {
    throw new BackupValidationError(
      `Line amountMinor must be non-zero at ${path}.`,
      `${path}.amountMinor`,
    );
  }
  if (typeof raw.currency !== 'string' || !isCurrencyCode(raw.currency)) {
    throw new BackupValidationError(`Invalid currency at ${path}.currency.`, `${path}.currency`);
  }
  if (typeof raw.reportingCurrency !== 'string' || !isCurrencyCode(raw.reportingCurrency)) {
    throw new BackupValidationError(
      `Invalid reportingCurrency at ${path}.reportingCurrency.`,
      `${path}.reportingCurrency`,
    );
  }
  const fxRateRaw = assertNonEmptyString(raw.fxRate, `${path}.fxRate`, 40);
  let parsedFxCanonical: string;
  try {
    parsedFxCanonical = parseFxRateString(fxRateRaw).canonical;
  } catch {
    throw new BackupValidationError(`Invalid fxRate at ${path}.fxRate.`, `${path}.fxRate`);
  }
  if (
    typeof raw.fxRateSource !== 'string' ||
    !VALID_FX_SOURCES.has(raw.fxRateSource as FxRateSource)
  ) {
    throw new BackupValidationError(
      `Invalid fxRateSource at ${path}.fxRateSource.`,
      `${path}.fxRateSource`,
    );
  }
  if (raw.currency === raw.reportingCurrency) {
    if (raw.fxRateSource !== 'identity' || parsedFxCanonical !== '1') {
      throw new BackupValidationError(
        `Reporting-currency line must use identity fxRateSource and rate "1" at ${path}.`,
        `${path}.fxRateSource`,
      );
    }
  } else if (raw.fxRateSource === 'identity') {
    throw new BackupValidationError(
      `Non-reporting-currency line must not use identity fxRateSource at ${path}.`,
      `${path}.fxRateSource`,
    );
  }
  if (raw.fxRateSource === 'implied_transfer' && txType !== 'transfer') {
    throw new BackupValidationError(
      `implied_transfer is only permitted on transfer transactions at ${path}.`,
      `${path}.fxRateSource`,
    );
  }
  if (typeof raw.fxRateDate !== 'string' || !isValidIsoLocalDate(raw.fxRateDate)) {
    throw new BackupValidationError(
      `Invalid fxRateDate at ${path}.fxRateDate.`,
      `${path}.fxRateDate`,
    );
  }
  const reportingAmountMinor = assertIntegerMinorString(
    raw.reportingAmountMinor,
    `${path}.reportingAmountMinor`,
  );

  return {
    id,
    position: raw.position,
    role: raw.role as BackupTransactionLineRecord['role'],
    accountId,
    categoryId: raw.categoryId,
    amountMinor,
    currency: raw.currency,
    reportingCurrency: raw.reportingCurrency,
    fxRate: fxRateRaw,
    fxRateSource: raw.fxRateSource as FxRateSource,
    fxRateDate: raw.fxRateDate,
    reportingAmountMinor,
    memo: typeof raw.memo === 'string' ? raw.memo : null,
  };
}

function validateTransaction(
  raw: unknown,
  index: number,
  ledgerId: string,
): BackupTransactionRecord {
  const path = `transactions[${index}]`;
  if (!isPlainRecord(raw)) {
    throw new BackupValidationError(`Invalid transaction record at ${path}.`, path);
  }
  const id = assertNonEmptyString(raw.id, `${path}.id`, 64);
  const txLedgerId = assertNonEmptyString(raw.ledgerId, `${path}.ledgerId`, 64);
  if (txLedgerId !== ledgerId) {
    throw new BackupValidationError(`Transaction belongs to a different ledger at ${path}.`, path);
  }
  if (typeof raw.type !== 'string' || !VALID_TX_TYPES.has(raw.type)) {
    throw new BackupValidationError(`Invalid transaction type at ${path}.type.`, `${path}.type`);
  }
  if (typeof raw.status !== 'string' || !VALID_TX_STATUSES.has(raw.status)) {
    throw new BackupValidationError(
      `Invalid transaction status at ${path}.status.`,
      `${path}.status`,
    );
  }
  const occurredAt = assertNonEmptyString(raw.occurredAt, `${path}.occurredAt`, 64);
  if (typeof raw.localDate !== 'string' || !isValidIsoLocalDate(raw.localDate)) {
    throw new BackupValidationError(`Invalid localDate at ${path}.localDate.`, `${path}.localDate`);
  }
  const timezone = assertNonEmptyString(raw.timezone, `${path}.timezone`, 64);
  if (typeof raw.source !== 'string' || !VALID_TX_SOURCES.has(raw.source)) {
    throw new BackupValidationError(`Invalid source at ${path}.source.`, `${path}.source`);
  }
  if (
    !Array.isArray(raw.tagIds) ||
    !raw.tagIds.every((t) => typeof t === 'string' && t.length > 0)
  ) {
    throw new BackupValidationError(`Invalid tagIds at ${path}.tagIds.`, `${path}.tagIds`);
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0 || raw.lines.length > 50) {
    throw new BackupValidationError(
      `Transaction must have 1–50 lines at ${path}.lines.`,
      `${path}.lines`,
    );
  }
  const txType = raw.type as BackupTransactionRecord['type'];
  const lines = raw.lines.map((line, li) => validateTransactionLine(line, txType, index, li));

  return {
    id,
    ledgerId: txLedgerId,
    type: raw.type as BackupTransactionRecord['type'],
    status: raw.status as BackupTransactionRecord['status'],
    occurredAt,
    localDate: raw.localDate,
    timezone,
    description: typeof raw.description === 'string' ? raw.description : null,
    merchantId: typeof raw.merchantId === 'string' ? raw.merchantId : null,
    notes: typeof raw.notes === 'string' ? raw.notes : null,
    source: raw.source as BackupTransactionRecord['source'],
    tagIds: [...raw.tagIds],
    lines,
    deletedAt: typeof raw.deletedAt === 'string' ? raw.deletedAt : null,
  };
}

/**
 * Validates an untrusted backup snapshot thoroughly before encryption or restore.
 */
export function validateBackupSnapshot(raw: unknown): BackupSnapshotV1 {
  assertNoPrototypePollution(raw, 'snapshot');

  if (!isPlainRecord(raw)) {
    throw new BackupValidationError('Backup snapshot must be a JSON object.', 'snapshot');
  }
  if (raw.snapshotVersion !== 1) {
    throw new BackupValidationError(
      'Unsupported backup snapshotVersion (expected 1).',
      'snapshotVersion',
    );
  }
  const exportedAt = assertNonEmptyString(raw.exportedAt, 'exportedAt', 64);
  const appVersion = assertNonEmptyString(raw.appVersion, 'appVersion', 40);
  if (
    typeof raw.schemaVersion !== 'number' ||
    !Number.isInteger(raw.schemaVersion) ||
    raw.schemaVersion < 1
  ) {
    throw new BackupValidationError('Invalid schemaVersion in backup snapshot.', 'schemaVersion');
  }

  if (!isPlainRecord(raw.ledger)) {
    throw new BackupValidationError('Backup snapshot is missing ledger metadata.', 'ledger');
  }
  const ledgerId = assertNonEmptyString(raw.ledger.id, 'ledger.id', 64);
  const ledgerName = assertNonEmptyString(raw.ledger.name, 'ledger.name', 60);
  if (
    typeof raw.ledger.reportingCurrency !== 'string' ||
    !isCurrencyCode(raw.ledger.reportingCurrency)
  ) {
    throw new BackupValidationError(
      'Invalid ledger reportingCurrency.',
      'ledger.reportingCurrency',
    );
  }
  const ledgerTimezone = assertNonEmptyString(raw.ledger.timezone, 'ledger.timezone', 64);
  if (
    typeof raw.ledger.monthStartDay !== 'number' ||
    !Number.isInteger(raw.ledger.monthStartDay) ||
    raw.ledger.monthStartDay < 1 ||
    raw.ledger.monthStartDay > 28
  ) {
    throw new BackupValidationError('Invalid ledger monthStartDay (1–28).', 'ledger.monthStartDay');
  }
  if (
    typeof raw.ledger.weekStart !== 'number' ||
    !Number.isInteger(raw.ledger.weekStart) ||
    raw.ledger.weekStart < 1 ||
    raw.ledger.weekStart > 7
  ) {
    throw new BackupValidationError('Invalid ledger weekStart (1–7).', 'ledger.weekStart');
  }

  if (!Array.isArray(raw.accounts)) {
    throw new BackupValidationError('Backup snapshot accounts must be an array.', 'accounts');
  }
  if (!Array.isArray(raw.categories)) {
    throw new BackupValidationError('Backup snapshot categories must be an array.', 'categories');
  }
  if (!Array.isArray(raw.transactions)) {
    throw new BackupValidationError(
      'Backup snapshot transactions must be an array.',
      'transactions',
    );
  }

  const accounts = raw.accounts.map((a, i) => validateAccount(a, i, ledgerId));
  const categories = raw.categories.map((c, i) => validateCategory(c, i, ledgerId));
  const transactions = raw.transactions.map((t, i) => validateTransaction(t, i, ledgerId));

  let extensions: Readonly<Record<string, unknown>> | undefined;
  if (raw.extensions !== undefined) {
    if (!isPlainRecord(raw.extensions)) {
      throw new BackupValidationError(
        'Backup snapshot extensions must be a plain object.',
        'extensions',
      );
    }
    extensions = { ...raw.extensions };
  }

  return {
    snapshotVersion: 1,
    exportedAt,
    appVersion,
    schemaVersion: raw.schemaVersion,
    ledger: {
      id: ledgerId,
      name: ledgerName,
      reportingCurrency: raw.ledger.reportingCurrency,
      timezone: ledgerTimezone,
      monthStartDay: raw.ledger.monthStartDay,
      weekStart: raw.ledger.weekStart,
    },
    accounts,
    categories,
    transactions,
    ...(extensions !== undefined ? { extensions } : {}),
  };
}
