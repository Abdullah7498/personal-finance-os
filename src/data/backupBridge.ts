/**
 * SQLite <-> BackupSnapshotV1 export & atomic restore bridge (M6 Stage 5, ADR-0022).
 *
 * Guarantees:
 *  - Exports all accounts, categories, transactions, lines, budgets, savings goals,
 *    contributions, and non-sensitive device preferences into a validated BackupSnapshotV1.
 *  - Validates the entire snapshot (including `extensions.pfosM6`) BEFORE opening a
 *    SQLite write transaction.
 *  - Restores atomically inside a single `BEGIN IMMEDIATE` transaction with post-restore
 *    `PRAGMA foreign_key_check`; any failure rolls back completely, leaving existing data intact.
 *  - Never exports raw SQLite files, passphrases, or encryption keys.
 */
import { isCurrencyCode, type CurrencyCode, type FxRateSource } from '@/core/currency';
import { assertUuid, type Uuid } from '@/core/ids';
import { MAX_AMOUNT_MINOR, serializeMinorUnits } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';
import type { TransactionSource, TransactionStatus, TransactionType } from '@/domain/transactions';
import { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from '@/data/db/driver';
import type { LocalFinanceRuntime } from '@/data/localRuntime';

export const LOCAL_BACKUP_SCHEMA_VERSION = 6 as const;
const APP_VERSION = '0.1.0';
const CANONICAL_INT_RE = /^(?:0|-?[1-9]\d*)$/;

export interface SqliteBackupSnapshot {
  readonly snapshotVersion: 1;
  readonly exportedAt: string;
  readonly appVersion: string;
  readonly schemaVersion: number;
  readonly ledger: {
    readonly id: string;
    readonly name: string;
    readonly reportingCurrency: CurrencyCode;
    readonly timezone: string;
    readonly monthStartDay: number;
    readonly weekStart: number;
  };
  readonly accounts: readonly {
    readonly id: string;
    readonly ledgerId: string;
    readonly name: string;
    readonly kind: string;
    readonly currency: CurrencyCode;
    readonly includeInNetWorth: boolean;
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
  }[];
  readonly categories: readonly {
    readonly id: string;
    readonly ledgerId: string;
    readonly name: string;
    readonly kind: 'income' | 'expense';
    readonly parentId?: string | null;
    readonly slug?: string | null;
    readonly isSystem: boolean;
    readonly deletedAt?: string | null;
  }[];
  readonly transactions: readonly {
    readonly id: string;
    readonly ledgerId: string;
    readonly type: TransactionType;
    readonly status: TransactionStatus;
    readonly occurredAt: string;
    readonly localDate: string;
    readonly timezone: string;
    readonly description?: string | null;
    readonly merchantId?: string | null;
    readonly notes?: string | null;
    readonly source: TransactionSource;
    readonly tagIds: readonly string[];
    readonly lines: readonly {
      readonly id: string;
      readonly position: number;
      readonly role: 'primary' | 'split' | 'transfer_out' | 'transfer_in';
      readonly accountId: string;
      readonly categoryId: string | null;
      readonly amountMinor: string;
      readonly currency: CurrencyCode;
      readonly reportingCurrency: CurrencyCode;
      readonly fxRate: string;
      readonly fxRateSource: FxRateSource;
      readonly fxRateDate: string;
      readonly reportingAmountMinor: string;
      readonly memo?: string | null;
    }[];
    readonly deletedAt?: string | null;
  }[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export class SnapshotBridgeValidationError extends Error {
  readonly field?: string;
  constructor(message: string, field?: string) {
    super(message);
    this.name = 'SnapshotBridgeValidationError';
    this.field = field;
  }
}

interface ExtendedAccountMeta {
  readonly id: string;
  readonly institution: string | null;
  readonly icon: string | null;
  readonly color: string | null;
  readonly creditLimitMinor: string | null;
  readonly billingCycleDay: number | null;
  readonly paymentDueDay: number | null;
  readonly sortKey: string;
  readonly notes: string | null;
}

interface ExtendedCategoryMeta {
  readonly id: string;
  readonly icon: string | null;
  readonly color: string | null;
  readonly sortKey: string;
  readonly archivedAt: string | null;
}

interface ExtendedBudgetRecord {
  readonly id: string;
  readonly name: string;
  readonly period: 'weekly' | 'monthly' | 'yearly';
  readonly currency: CurrencyCode;
  readonly overallLimitMinor: string | null;
  readonly startsOn: string;
  readonly endsOn: string | null;
  readonly rollover: 'none' | 'surplus' | 'surplus_and_deficit';
  readonly alertThresholds: readonly number[];
}

interface ExtendedBudgetItemRecord {
  readonly id: string;
  readonly budgetId: string;
  readonly categoryId: string;
  readonly amountMinor: string;
}

interface ExtendedBudgetOverrideRecord {
  readonly id: string;
  readonly budgetItemId: string;
  readonly periodStart: string;
  readonly amountMinor: string;
}

interface ExtendedGoalRecord {
  readonly id: string;
  readonly name: string;
  readonly targetAmountMinor: string;
  readonly currency: CurrencyCode;
  readonly targetDate: string | null;
  readonly tracking: 'contributions' | 'linked_account';
  readonly linkedAccountId: string | null;
  readonly startingAmountMinor: string;
  readonly status: 'active' | 'paused' | 'achieved' | 'archived';
  readonly achievedAt: string | null;
  readonly icon: string | null;
  readonly color: string | null;
  readonly notes: string | null;
}

interface ExtendedGoalContributionRecord {
  readonly id: string;
  readonly goalId: string;
  readonly amountMinor: string;
  readonly currency: CurrencyCode;
  readonly fxRateToGoal: string;
  readonly goalAmountMinor: string;
  readonly contributedOn: string;
  readonly transactionId: string | null;
  readonly note: string | null;
}

interface ExtendedReceiptRecord {
  readonly id: string;
  readonly transactionId: string | null;
  readonly contentHash: string;
  readonly mime: 'image/jpeg' | 'image/png' | 'image/webp';
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
  readonly capturedAt: string;
  readonly ocrEngine: string | null;
  readonly ocrStatus: 'pending' | 'done' | 'failed' | 'skipped';
  readonly ocrText: string | null;
  readonly parsedJson: string | null;
  readonly parseVersion: number | null;
}

export interface PfosM6BackupExtension {
  readonly accountMeta: readonly ExtendedAccountMeta[];
  readonly categoryMeta: readonly ExtendedCategoryMeta[];
  readonly budgets: readonly ExtendedBudgetRecord[];
  readonly budgetItems: readonly ExtendedBudgetItemRecord[];
  readonly budgetOverrides: readonly ExtendedBudgetOverrideRecord[];
  readonly savingsGoals: readonly ExtendedGoalRecord[];
  readonly goalContributions: readonly ExtendedGoalContributionRecord[];
  readonly receipts?: readonly ExtendedReceiptRecord[];
  readonly preferences: {
    readonly privacyHideAmountsDefault: boolean;
  };
}

function parseIntMinor(raw: unknown, path: string): bigint {
  if (typeof raw !== 'string' || !CANONICAL_INT_RE.test(raw)) {
    throw new SnapshotBridgeValidationError(`Expected integer minor-unit string at ${path}.`, path);
  }
  const value = BigInt(raw);
  const abs = value < 0n ? -value : value;
  if (abs > MAX_AMOUNT_MINOR) {
    throw new SnapshotBridgeValidationError(`Amount out of bounds at ${path}.`, path);
  }
  return value;
}

function parseOptionalIsoMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new SnapshotBridgeValidationError(`Invalid ISO timestamp: ${raw}`);
  }
  return ms;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parsePfosM6Extension(
  extensions: Readonly<Record<string, unknown>> | undefined,
): PfosM6BackupExtension | null {
  if (!extensions || extensions.pfosM6 === undefined) {
    return null;
  }
  const raw = extensions.pfosM6;
  if (!isPlainObject(raw)) {
    throw new SnapshotBridgeValidationError(
      'Invalid pfosM6 backup extension object.',
      'extensions.pfosM6',
    );
  }

  const accountMeta: ExtendedAccountMeta[] = [];
  if (Array.isArray(raw.accountMeta)) {
    for (let i = 0; i < raw.accountMeta.length; i += 1) {
      const item = raw.accountMeta[i];
      if (!isPlainObject(item) || typeof item.id !== 'string') {
        throw new SnapshotBridgeValidationError(`Invalid accountMeta[${i}].`, 'extensions.pfosM6');
      }
      if (item.creditLimitMinor !== null && item.creditLimitMinor !== undefined) {
        const lim = parseIntMinor(item.creditLimitMinor, `accountMeta[${i}].creditLimitMinor`);
        if (lim < 0n) {
          throw new SnapshotBridgeValidationError(
            'Negative creditLimitMinor.',
            'extensions.pfosM6',
          );
        }
      }
      const bDay =
        typeof item.billingCycleDay === 'number' &&
        Number.isInteger(item.billingCycleDay) &&
        item.billingCycleDay >= 1 &&
        item.billingCycleDay <= 28
          ? item.billingCycleDay
          : null;
      const dDay =
        typeof item.paymentDueDay === 'number' &&
        Number.isInteger(item.paymentDueDay) &&
        item.paymentDueDay >= 1 &&
        item.paymentDueDay <= 28
          ? item.paymentDueDay
          : null;
      accountMeta.push({
        id: item.id,
        institution: typeof item.institution === 'string' ? item.institution.slice(0, 60) : null,
        icon: typeof item.icon === 'string' ? item.icon : null,
        color: typeof item.color === 'string' ? item.color : null,
        creditLimitMinor: typeof item.creditLimitMinor === 'string' ? item.creditLimitMinor : null,
        billingCycleDay: bDay,
        paymentDueDay: dDay,
        sortKey: typeof item.sortKey === 'string' && item.sortKey.length > 0 ? item.sortKey : 'a0',
        notes: typeof item.notes === 'string' ? item.notes.slice(0, 500) : null,
      });
    }
  }

  const categoryMeta: ExtendedCategoryMeta[] = [];
  if (Array.isArray(raw.categoryMeta)) {
    for (let i = 0; i < raw.categoryMeta.length; i += 1) {
      const item = raw.categoryMeta[i];
      if (!isPlainObject(item) || typeof item.id !== 'string') {
        throw new SnapshotBridgeValidationError(`Invalid categoryMeta[${i}].`, 'extensions.pfosM6');
      }
      categoryMeta.push({
        id: item.id,
        icon: typeof item.icon === 'string' ? item.icon : null,
        color: typeof item.color === 'string' ? item.color : null,
        sortKey: typeof item.sortKey === 'string' && item.sortKey.length > 0 ? item.sortKey : 'a0',
        archivedAt: typeof item.archivedAt === 'string' ? item.archivedAt : null,
      });
    }
  }

  const budgets: ExtendedBudgetRecord[] = [];
  if (Array.isArray(raw.budgets)) {
    for (let i = 0; i < raw.budgets.length; i += 1) {
      const b = raw.budgets[i];
      if (!isPlainObject(b) || typeof b.id !== 'string' || typeof b.name !== 'string') {
        throw new SnapshotBridgeValidationError(`Invalid budgets[${i}].`, 'extensions.pfosM6');
      }
      if (typeof b.currency !== 'string' || !isCurrencyCode(b.currency)) {
        throw new SnapshotBridgeValidationError(`Invalid budget currency at budgets[${i}].`);
      }
      if (typeof b.startsOn !== 'string' || !isValidIsoLocalDate(b.startsOn)) {
        throw new SnapshotBridgeValidationError(`Invalid budget startsOn at budgets[${i}].`);
      }
      let overallLimitMinor: string | null = null;
      if (b.overallLimitMinor !== null && b.overallLimitMinor !== undefined) {
        const val = parseIntMinor(b.overallLimitMinor, `budgets[${i}].overallLimitMinor`);
        if (val <= 0n) {
          throw new SnapshotBridgeValidationError(
            `overallLimitMinor must be > 0 at budgets[${i}].`,
          );
        }
        overallLimitMinor = b.overallLimitMinor as string;
      }
      const period =
        b.period === 'weekly' || b.period === 'monthly' || b.period === 'yearly'
          ? b.period
          : 'monthly';
      const rollover =
        b.rollover === 'none' || b.rollover === 'surplus' || b.rollover === 'surplus_and_deficit'
          ? b.rollover
          : 'none';
      const thresholds =
        Array.isArray(b.alertThresholds) &&
        b.alertThresholds.every((n) => typeof n === 'number' && Number.isInteger(n))
          ? (b.alertThresholds as number[])
          : [80, 100];

      budgets.push({
        id: b.id,
        name: b.name.slice(0, 60),
        period,
        currency: b.currency,
        overallLimitMinor,
        startsOn: b.startsOn,
        endsOn: typeof b.endsOn === 'string' && isValidIsoLocalDate(b.endsOn) ? b.endsOn : null,
        rollover,
        alertThresholds: thresholds,
      });
    }
  }

  const budgetItems: ExtendedBudgetItemRecord[] = [];
  if (Array.isArray(raw.budgetItems)) {
    for (let i = 0; i < raw.budgetItems.length; i += 1) {
      const item = raw.budgetItems[i];
      if (
        !isPlainObject(item) ||
        typeof item.id !== 'string' ||
        typeof item.budgetId !== 'string' ||
        typeof item.categoryId !== 'string'
      ) {
        throw new SnapshotBridgeValidationError(`Invalid budgetItems[${i}].`, 'extensions.pfosM6');
      }
      const amt = parseIntMinor(item.amountMinor, `budgetItems[${i}].amountMinor`);
      if (amt <= 0n) {
        throw new SnapshotBridgeValidationError(`budgetItems[${i}].amountMinor must be > 0.`);
      }
      budgetItems.push({
        id: item.id,
        budgetId: item.budgetId,
        categoryId: item.categoryId,
        amountMinor: item.amountMinor as string,
      });
    }
  }

  const budgetOverrides: ExtendedBudgetOverrideRecord[] = [];
  if (Array.isArray(raw.budgetOverrides)) {
    for (let i = 0; i < raw.budgetOverrides.length; i += 1) {
      const ov = raw.budgetOverrides[i];
      if (
        !isPlainObject(ov) ||
        typeof ov.id !== 'string' ||
        typeof ov.budgetItemId !== 'string' ||
        typeof ov.periodStart !== 'string' ||
        !isValidIsoLocalDate(ov.periodStart)
      ) {
        throw new SnapshotBridgeValidationError(
          `Invalid budgetOverrides[${i}].`,
          'extensions.pfosM6',
        );
      }
      const amt = parseIntMinor(ov.amountMinor, `budgetOverrides[${i}].amountMinor`);
      if (amt < 0n) {
        throw new SnapshotBridgeValidationError(`budgetOverrides[${i}].amountMinor must be >= 0.`);
      }
      budgetOverrides.push({
        id: ov.id,
        budgetItemId: ov.budgetItemId,
        periodStart: ov.periodStart,
        amountMinor: ov.amountMinor as string,
      });
    }
  }

  const savingsGoals: ExtendedGoalRecord[] = [];
  if (Array.isArray(raw.savingsGoals)) {
    for (let i = 0; i < raw.savingsGoals.length; i += 1) {
      const g = raw.savingsGoals[i];
      if (!isPlainObject(g) || typeof g.id !== 'string' || typeof g.name !== 'string') {
        throw new SnapshotBridgeValidationError(`Invalid savingsGoals[${i}].`, 'extensions.pfosM6');
      }
      if (typeof g.currency !== 'string' || !isCurrencyCode(g.currency)) {
        throw new SnapshotBridgeValidationError(`Invalid goal currency at savingsGoals[${i}].`);
      }
      const targetAmt = parseIntMinor(g.targetAmountMinor, `savingsGoals[${i}].targetAmountMinor`);
      if (targetAmt <= 0n) {
        throw new SnapshotBridgeValidationError(
          `Goal targetAmountMinor must be > 0 at savingsGoals[${i}].`,
        );
      }
      const startAmt = parseIntMinor(
        g.startingAmountMinor,
        `savingsGoals[${i}].startingAmountMinor`,
      );
      if (startAmt < 0n) {
        throw new SnapshotBridgeValidationError(
          `Goal startingAmountMinor must be >= 0 at savingsGoals[${i}].`,
        );
      }
      const tracking = g.tracking === 'linked_account' ? 'linked_account' : 'contributions';
      const status =
        g.status === 'active' ||
        g.status === 'paused' ||
        g.status === 'achieved' ||
        g.status === 'archived'
          ? g.status
          : 'active';

      savingsGoals.push({
        id: g.id,
        name: g.name.slice(0, 60),
        targetAmountMinor: g.targetAmountMinor as string,
        currency: g.currency,
        targetDate:
          typeof g.targetDate === 'string' && isValidIsoLocalDate(g.targetDate)
            ? g.targetDate
            : null,
        tracking,
        linkedAccountId: typeof g.linkedAccountId === 'string' ? g.linkedAccountId : null,
        startingAmountMinor: g.startingAmountMinor as string,
        status,
        achievedAt: typeof g.achievedAt === 'string' ? g.achievedAt : null,
        icon: typeof g.icon === 'string' ? g.icon : null,
        color: typeof g.color === 'string' ? g.color : null,
        notes: typeof g.notes === 'string' ? g.notes.slice(0, 500) : null,
      });
    }
  }

  const goalContributions: ExtendedGoalContributionRecord[] = [];
  if (Array.isArray(raw.goalContributions)) {
    for (let i = 0; i < raw.goalContributions.length; i += 1) {
      const c = raw.goalContributions[i];
      if (
        !isPlainObject(c) ||
        typeof c.id !== 'string' ||
        typeof c.goalId !== 'string' ||
        typeof c.contributedOn !== 'string' ||
        !isValidIsoLocalDate(c.contributedOn)
      ) {
        throw new SnapshotBridgeValidationError(
          `Invalid goalContributions[${i}].`,
          'extensions.pfosM6',
        );
      }
      if (typeof c.currency !== 'string' || !isCurrencyCode(c.currency)) {
        throw new SnapshotBridgeValidationError(
          `Invalid contribution currency at goalContributions[${i}].`,
        );
      }
      const amt = parseIntMinor(c.amountMinor, `goalContributions[${i}].amountMinor`);
      const goalAmt = parseIntMinor(c.goalAmountMinor, `goalContributions[${i}].goalAmountMinor`);
      if (amt === 0n || goalAmt === 0n) {
        throw new SnapshotBridgeValidationError(
          `Contribution amount must be non-zero at goalContributions[${i}].`,
        );
      }
      goalContributions.push({
        id: c.id,
        goalId: c.goalId,
        amountMinor: c.amountMinor as string,
        currency: c.currency,
        fxRateToGoal:
          typeof c.fxRateToGoal === 'string' && c.fxRateToGoal.length > 0 ? c.fxRateToGoal : '1',
        goalAmountMinor: c.goalAmountMinor as string,
        contributedOn: c.contributedOn,
        transactionId: typeof c.transactionId === 'string' ? c.transactionId : null,
        note: typeof c.note === 'string' ? c.note.slice(0, 140) : null,
      });
    }
  }

  const receipts: ExtendedReceiptRecord[] = [];
  if (Array.isArray(raw.receipts)) {
    for (let i = 0; i < raw.receipts.length; i += 1) {
      const r = raw.receipts[i];
      if (
        !isPlainObject(r) ||
        typeof r.id !== 'string' ||
        typeof r.contentHash !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(r.contentHash) ||
        typeof r.capturedAt !== 'string'
      ) {
        throw new SnapshotBridgeValidationError(`Invalid receipts[${i}].`, 'extensions.pfosM6');
      }
      const mime = r.mime === 'image/png' || r.mime === 'image/webp' ? r.mime : 'image/jpeg';
      const ocrStatus =
        r.ocrStatus === 'pending' ||
        r.ocrStatus === 'done' ||
        r.ocrStatus === 'failed' ||
        r.ocrStatus === 'skipped'
          ? r.ocrStatus
          : 'skipped';
      const byteSize =
        typeof r.byteSize === 'number' &&
        Number.isInteger(r.byteSize) &&
        r.byteSize > 0 &&
        r.byteSize <= 15_000_000
          ? r.byteSize
          : 1;
      receipts.push({
        id: r.id,
        transactionId: typeof r.transactionId === 'string' ? r.transactionId : null,
        contentHash: r.contentHash.toLowerCase(),
        mime,
        byteSize,
        width:
          typeof r.width === 'number' && Number.isInteger(r.width) && r.width >= 0 ? r.width : 0,
        height:
          typeof r.height === 'number' && Number.isInteger(r.height) && r.height >= 0
            ? r.height
            : 0,
        capturedAt: r.capturedAt,
        ocrEngine: typeof r.ocrEngine === 'string' ? r.ocrEngine : null,
        ocrStatus,
        ocrText: typeof r.ocrText === 'string' ? r.ocrText.slice(0, 20_000) : null,
        parsedJson: typeof r.parsedJson === 'string' ? r.parsedJson : null,
        parseVersion:
          typeof r.parseVersion === 'number' && Number.isInteger(r.parseVersion)
            ? r.parseVersion
            : null,
      });
    }
  }

  const prefs = isPlainObject(raw.preferences) ? raw.preferences : {};

  return {
    accountMeta,
    categoryMeta,
    budgets,
    budgetItems,
    budgetOverrides,
    savingsGoals,
    goalContributions,
    receipts,
    preferences: {
      privacyHideAmountsDefault: prefs.privacyHideAmountsDefault === true,
    },
  };
}

/**
 * Exports the entire active encrypted SQLite ledger into a strictly validated `BackupSnapshotV1`.
 */
export function exportRuntimeToBackupSnapshot(runtime: LocalFinanceRuntime): SqliteBackupSnapshot {
  const ledger = runtime.ledgerRepo.getById(runtime.ledgerId);
  if (!ledger) {
    throw new SnapshotBridgeValidationError(
      'Active personal ledger could not be loaded for export.',
    );
  }

  const allAccounts = runtime.accountRepo.listByLedger(runtime.ledgerId, { includeArchived: true });
  const allCategories = runtime.categoryRepo.listByLedger(runtime.ledgerId, {
    includeArchived: true,
  });
  const allTransactions = runtime.transactionRepo.listByLedger(runtime.ledgerId, {
    includeDeleted: false,
  });

  const monthlyBudget = runtime.budgetRepo.getPrimaryMonthlyBudget(runtime.ledgerId);
  const budgetItems = monthlyBudget
    ? runtime.budgetRepo.listBudgetItems(runtime.ledgerId, monthlyBudget.id)
    : [];
  const budgetOverrides = monthlyBudget
    ? runtime.budgetRepo.listOverrides(runtime.ledgerId, monthlyBudget.id)
    : [];
  const savingsGoals = runtime.savingsGoalRepo.listByLedger(runtime.ledgerId, {
    includeArchived: true,
  });
  const goalContributions = runtime.savingsGoalRepo.listContributionsByLedger(runtime.ledgerId);
  const allReceipts = runtime.receiptRepo.listByLedger(runtime.ledgerId, { includeDeleted: false });
  const prefs = runtime.getPreferences();

  const accounts: SqliteBackupSnapshot['accounts'] = allAccounts.map((acc) => ({
    id: acc.id,
    ledgerId: acc.ledgerId,
    name: acc.name,
    kind: acc.kind,
    currency: acc.currency,
    includeInNetWorth: acc.includeInNetWorth,
    archivedAt: acc.archivedAt === null ? null : new Date(acc.archivedAt).toISOString(),
    deletedAt: acc.deletedAt === null ? null : new Date(acc.deletedAt).toISOString(),
  }));

  const categories: SqliteBackupSnapshot['categories'] = allCategories.map((cat) => ({
    id: cat.id,
    ledgerId: cat.ledgerId,
    name: cat.name,
    kind: cat.kind,
    parentId: cat.parentId,
    slug: cat.slug,
    isSystem: cat.isSystem,
    deletedAt: cat.deletedAt === null ? null : new Date(cat.deletedAt).toISOString(),
  }));

  const transactions: SqliteBackupSnapshot['transactions'] = allTransactions.map(
    ({ aggregate: tx }) => {
      const lines = tx.lines.map((line) => ({
        id: line.id,
        position: line.position,
        role: line.role,
        accountId: line.accountId,
        categoryId: line.categoryId,
        amountMinor: serializeMinorUnits(line.amountMinor),
        currency: line.currency,
        reportingCurrency: line.reportingCurrency,
        fxRate: line.fxRate,
        fxRateSource: line.fxRateSource,
        fxRateDate: line.fxRateDate,
        reportingAmountMinor: serializeMinorUnits(line.reportingAmountMinor),
        memo: line.memo,
      }));

      return {
        id: tx.id,
        ledgerId: tx.ledgerId,
        type: tx.type,
        status: tx.status,
        occurredAt: tx.occurredAt,
        localDate: tx.localDate,
        timezone: tx.timezone,
        description: tx.description,
        merchantId: tx.merchantId,
        notes: tx.notes,
        source: tx.source,
        tagIds: [...tx.tagIds],
        lines,
        deletedAt: tx.deletedAt,
      };
    },
  );

  const pfosM6: PfosM6BackupExtension = {
    accountMeta: allAccounts.map((acc) => ({
      id: acc.id,
      institution: acc.institution,
      icon: acc.icon,
      color: acc.color,
      creditLimitMinor:
        acc.creditLimitMinor === null ? null : serializeMinorUnits(acc.creditLimitMinor),
      billingCycleDay: acc.billingCycleDay,
      paymentDueDay: acc.paymentDueDay,
      sortKey: acc.sortKey,
      notes: acc.notes,
    })),
    categoryMeta: allCategories.map((cat) => ({
      id: cat.id,
      icon: cat.icon,
      color: cat.color,
      sortKey: cat.sortKey,
      archivedAt: cat.archivedAt === null ? null : new Date(cat.archivedAt).toISOString(),
    })),
    budgets: monthlyBudget
      ? [
          {
            id: monthlyBudget.id,
            name: monthlyBudget.name,
            period: monthlyBudget.period,
            currency: monthlyBudget.currency,
            overallLimitMinor:
              monthlyBudget.overallLimitMinor === null
                ? null
                : serializeMinorUnits(monthlyBudget.overallLimitMinor),
            startsOn: monthlyBudget.startsOn,
            endsOn: monthlyBudget.endsOn,
            rollover: monthlyBudget.rollover,
            alertThresholds: [...monthlyBudget.alertThresholds],
          },
        ]
      : [],
    budgetItems: budgetItems.map((i) => ({
      id: i.id,
      budgetId: i.budgetId,
      categoryId: i.categoryId,
      amountMinor: serializeMinorUnits(i.amountMinor),
    })),
    budgetOverrides: budgetOverrides.map((o) => ({
      id: o.id,
      budgetItemId: o.budgetItemId,
      periodStart: o.periodStart,
      amountMinor: serializeMinorUnits(o.amountMinor),
    })),
    savingsGoals: savingsGoals.map((g) => ({
      id: g.id,
      name: g.name,
      targetAmountMinor: serializeMinorUnits(g.targetAmountMinor),
      currency: g.currency,
      targetDate: g.targetDate,
      tracking: g.tracking,
      linkedAccountId: g.linkedAccountId,
      startingAmountMinor: serializeMinorUnits(g.startingAmountMinor),
      status: g.status,
      achievedAt: g.achievedAt === null ? null : new Date(g.achievedAt).toISOString(),
      icon: g.icon,
      color: g.color,
      notes: g.notes,
    })),
    goalContributions: goalContributions.map((c) => ({
      id: c.id,
      goalId: c.goalId,
      amountMinor: serializeMinorUnits(c.amountMinor),
      currency: c.currency,
      fxRateToGoal: c.fxRateToGoal,
      goalAmountMinor: serializeMinorUnits(c.goalAmountMinor),
      contributedOn: c.contributedOn,
      transactionId: c.transactionId,
      note: c.note,
    })),
    receipts: allReceipts.map((r) => ({
      id: r.id,
      transactionId: r.transactionId,
      contentHash: r.contentHash,
      mime: r.mime,
      byteSize: r.byteSize,
      width: r.width,
      height: r.height,
      capturedAt: new Date(r.capturedAt).toISOString(),
      ocrEngine: r.ocrEngine,
      ocrStatus: r.ocrStatus,
      ocrText: r.ocrText,
      parsedJson: r.parsedJson,
      parseVersion: r.parseVersion,
    })),
    preferences: {
      privacyHideAmountsDefault: prefs.privacyHideAmountsDefault,
    },
  };

  const snapshot: SqliteBackupSnapshot = {
    snapshotVersion: 1,
    exportedAt: new Date(runtime.ctx.nowMs()).toISOString(),
    appVersion: APP_VERSION,
    schemaVersion: LOCAL_BACKUP_SCHEMA_VERSION,
    ledger: {
      id: ledger.id,
      name: ledger.name,
      reportingCurrency: ledger.reportingCurrency,
      timezone: ledger.timezone,
      monthStartDay: ledger.monthStartDay,
      weekStart: ledger.weekStart,
    },
    accounts,
    categories,
    transactions,
    extensions: {
      pfosM6,
      pfosReservations: runtime.getSnapshot().reservations.map((r) => ({
        ...r,
        amountMinor: serializeMinorUnits(r.amountMinor),
      })),
    },
  };

  return snapshot;
}

export interface BackupRestoreCounts {
  readonly accountCount: number;
  readonly categoryCount: number;
  readonly transactionCount: number;
  readonly budgetItemCount: number;
  readonly goalCount: number;
  readonly contributionCount: number;
}

/**
 * Atomically replaces the local SQLite ledger state with a pre-validated decrypted backup snapshot.
 * On any constraint or foreign-key error, the entire SQLite transaction rolls back untouched.
 */
export function restoreRuntimeFromBackupSnapshot(
  runtime: LocalFinanceRuntime,
  snapshot: SqliteBackupSnapshot,
): BackupRestoreCounts {
  const ext = parsePfosM6Extension(snapshot.extensions);
  const rawReservations = snapshot.extensions?.pfosReservations ?? [];
  if (!Array.isArray(rawReservations)) {
    throw new SnapshotBridgeValidationError('Invalid reservations backup.');
  }
  const reservations = rawReservations.map((r: unknown) => {
    if (!isPlainObject(r) || typeof r.id !== 'string' || typeof r.accountId !== 'string' ||
        typeof r.name !== 'string' || !r.name.trim() || r.name.length > 60 ||
        (r.remindOn !== null && (typeof r.remindOn !== 'string' || !isValidIsoLocalDate(r.remindOn))) ||
        !snapshot.accounts.some((a) => a.id === r.accountId)) {
      throw new SnapshotBridgeValidationError('Invalid reservation in backup.');
    }
    const amount = parseIntMinor(r.amountMinor, 'reservations.amountMinor');
    if (amount <= 0n) throw new SnapshotBridgeValidationError('Invalid reservation amount.');
    return { id: assertUuid(r.id), accountId: assertUuid(r.accountId), name: r.name,
      amount, remindOn: r.remindOn as string | null };
  });

  const accountMetaById = new Map<string, ExtendedAccountMeta>();
  for (const m of ext?.accountMeta ?? []) {
    accountMetaById.set(m.id, m);
  }
  const categoryMetaById = new Map<string, ExtendedCategoryMeta>();
  for (const m of ext?.categoryMeta ?? []) {
    categoryMetaById.set(m.id, m);
  }

  const now = runtime.ctx.nowMs();
  const deviceId = runtime.ctx.deviceId;
  const driver = runtime.db.driver;

  driver.withImmediateTransaction(() => {
    // 1. Wipe existing ledger-scoped tables in strict reverse FK order
    driver.run('DELETE FROM goal_contributions;');
    driver.run('DELETE FROM savings_goals;');
    driver.run('DELETE FROM budget_period_overrides;');
    driver.run('DELETE FROM budget_items;');
    driver.run('DELETE FROM budgets;');
    driver.run('DELETE FROM receipts;');
    driver.run('DELETE FROM transaction_tags;');
    driver.run('DELETE FROM transaction_revisions;');
    driver.run('DELETE FROM transaction_lines;');
    driver.run('DELETE FROM transactions;');
    driver.run('DELETE FROM account_balance_cache;');
    driver.run('DELETE FROM reservations;');
    driver.run('DELETE FROM accounts;');
    driver.run('DELETE FROM merchants;');
    driver.run('DELETE FROM tags;');
    driver.run('DELETE FROM categories;');
    driver.run('DELETE FROM sync_conflicts;');
    driver.run('DELETE FROM sync_outbox;');
    driver.run('DELETE FROM sync_scopes;');
    driver.run('DELETE FROM ledgers;');
    driver.run("DELETE FROM sync_state WHERE key = 'demo_data_loaded';");

    // 2. Restore ledger
    driver.run(
      `INSERT INTO ledgers (
         id, name, kind, reporting_currency, timezone, month_start_day, week_start,
         created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
       ) VALUES (?, ?, 'personal', ?, ?, ?, ?, ?, ?, 0, '{}', NULL, ?);`,
      [
        snapshot.ledger.id,
        snapshot.ledger.name,
        snapshot.ledger.reportingCurrency,
        snapshot.ledger.timezone,
        snapshot.ledger.monthStartDay,
        snapshot.ledger.weekStart,
        now,
        now,
        deviceId,
      ],
    );
    driver.run(
      `INSERT OR IGNORE INTO sync_scopes (scope_type, scope_id, cursor, inbox_cursor, status)
       VALUES ('ledger', ?, 0, 0, 'idle');`,
      [snapshot.ledger.id],
    );

    // 3. Restore categories (parents first to satisfy parent_id FK)
    const sortedCategories = [...snapshot.categories].sort((a, b) => {
      const aHasParent = a.parentId ? 1 : 0;
      const bHasParent = b.parentId ? 1 : 0;
      return aHasParent - bHasParent;
    });

    for (const cat of sortedCategories) {
      const meta = categoryMetaById.get(cat.id);
      driver.run(
        `INSERT INTO categories (
           id, ledger_id, name, kind, parent_id, icon, color, slug,
           is_system, is_unmodified_seed, sort_key, archived_at, deleted_at,
           created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, '{}', NULL, ?);`,
        [
          cat.id,
          snapshot.ledger.id,
          cat.name,
          cat.kind,
          cat.parentId ?? null,
          meta?.icon ?? null,
          meta?.color ?? null,
          cat.slug ?? null,
          cat.isSystem ? 1 : 0,
          meta?.sortKey ?? 'a0',
          parseOptionalIsoMs(meta?.archivedAt),
          parseOptionalIsoMs(cat.deletedAt),
          now,
          now,
          deviceId,
        ],
      );
    }

    // 4. Restore accounts
    for (const acc of snapshot.accounts) {
      const meta = accountMetaById.get(acc.id);
      const creditLimitSql =
        acc.kind === 'credit_card' &&
        meta?.creditLimitMinor !== null &&
        meta?.creditLimitMinor !== undefined
          ? minorUnitsToSqliteInt(BigInt(meta.creditLimitMinor))
          : null;
      const extraObj: Record<string, unknown> = {};
      if (acc.kind === 'credit_card') {
        if (meta?.billingCycleDay !== null && meta?.billingCycleDay !== undefined) {
          extraObj.statement_day = meta.billingCycleDay;
        }
        if (meta?.paymentDueDay !== null && meta?.paymentDueDay !== undefined) {
          extraObj.due_day = meta.paymentDueDay;
        }
      }
      const extraSql = Object.keys(extraObj).length > 0 ? JSON.stringify(extraObj) : null;

      driver.run(
        `INSERT INTO accounts (
           id, ledger_id, name, kind, currency_code, institution, icon, color,
           include_in_net_worth, credit_limit_minor, sort_key, notes,
           archived_at, deleted_at, created_at, updated_at, version, field_clock,
           last_mutation_id, origin_device_id, extra
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', NULL, ?, ?);`,
        [
          acc.id,
          snapshot.ledger.id,
          acc.name,
          acc.kind,
          acc.currency,
          meta?.institution ?? null,
          meta?.icon ?? null,
          meta?.color ?? null,
          acc.includeInNetWorth ? 1 : 0,
          creditLimitSql,
          meta?.sortKey ?? 'a0',
          meta?.notes ?? null,
          parseOptionalIsoMs(acc.archivedAt),
          parseOptionalIsoMs(acc.deletedAt),
          now,
          now,
          deviceId,
          extraSql,
        ],
      );
    }

    // 5. Restore transactions & lines
    for (const tx of snapshot.transactions) {
      const occurredAtMs = Date.parse(tx.occurredAt);
      const deletedAtMs = parseOptionalIsoMs(tx.deletedAt);
      driver.run(
        `INSERT INTO transactions (
           id, ledger_id, type, status, occurred_at, local_date, timezone,
           description, merchant_id, notes, source, revision, deleted_at,
           created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, 0, '{}', NULL, ?);`,
        [
          tx.id,
          snapshot.ledger.id,
          tx.type,
          tx.status,
          occurredAtMs,
          tx.localDate,
          tx.timezone,
          tx.description ?? null,
          tx.notes ?? null,
          tx.source,
          deletedAtMs,
          now,
          now,
          deviceId,
        ],
      );

      for (const line of tx.lines) {
        driver.run(
          `INSERT INTO transaction_lines (
             id, ledger_id, transaction_id, position, role, account_id, category_id,
             amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source,
             fx_rate_date, reporting_amount_minor, memo
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            line.id,
            snapshot.ledger.id,
            tx.id,
            line.position,
            line.role,
            line.accountId,
            line.categoryId,
            minorUnitsToSqliteInt(BigInt(line.amountMinor)),
            line.currency,
            line.reportingCurrency,
            line.fxRate,
            line.fxRateSource,
            line.fxRateDate,
            minorUnitsToSqliteInt(BigInt(line.reportingAmountMinor)),
            line.memo ?? null,
          ],
        );
      }
    }

    // 6. Restore budgets, items, overrides, savings goals, contributions, and preferences (if present)
    if (ext) {
      for (const b of ext.budgets) {
        driver.run(
          `INSERT INTO budgets (
             id, ledger_id, name, period, currency_code, overall_limit_minor,
             starts_on, ends_on, rollover, alert_thresholds, sort_key,
             created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'a0', ?, ?, 0, '{}', ?);`,
          [
            b.id,
            snapshot.ledger.id,
            b.name,
            b.period,
            b.currency,
            b.overallLimitMinor === null
              ? null
              : minorUnitsToSqliteInt(BigInt(b.overallLimitMinor)),
            b.startsOn,
            b.endsOn,
            b.rollover,
            JSON.stringify(b.alertThresholds),
            now,
            now,
            deviceId,
          ],
        );
      }

      for (const item of ext.budgetItems) {
        driver.run(
          `INSERT INTO budget_items (
             id, ledger_id, budget_id, category_id, amount_minor,
             created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
          [
            item.id,
            snapshot.ledger.id,
            item.budgetId,
            item.categoryId,
            minorUnitsToSqliteInt(BigInt(item.amountMinor)),
            now,
            now,
            deviceId,
          ],
        );
      }

      for (const ov of ext.budgetOverrides) {
        driver.run(
          `INSERT INTO budget_period_overrides (
             id, ledger_id, budget_item_id, period_start, amount_minor,
             created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
          [
            ov.id,
            snapshot.ledger.id,
            ov.budgetItemId,
            ov.periodStart,
            minorUnitsToSqliteInt(BigInt(ov.amountMinor)),
            now,
            now,
            deviceId,
          ],
        );
      }

      for (const g of ext.savingsGoals) {
        driver.run(
          `INSERT INTO savings_goals (
             id, ledger_id, name, target_amount_minor, currency_code, target_date,
             tracking, linked_account_id, starting_amount_minor, status, achieved_at,
             icon, color, notes, sort_key, created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'a0', ?, ?, 0, '{}', ?);`,
          [
            g.id,
            snapshot.ledger.id,
            g.name,
            minorUnitsToSqliteInt(BigInt(g.targetAmountMinor)),
            g.currency,
            g.targetDate,
            g.tracking,
            g.linkedAccountId,
            minorUnitsToSqliteInt(BigInt(g.startingAmountMinor)),
            g.status,
            parseOptionalIsoMs(g.achievedAt),
            g.icon,
            g.color,
            g.notes,
            now,
            now,
            deviceId,
          ],
        );
      }

      for (const c of ext.goalContributions) {
        driver.run(
          `INSERT INTO goal_contributions (
             id, ledger_id, goal_id, amount_minor, currency_code, fx_rate_to_goal,
             goal_amount_minor, contributed_on, transaction_id, note,
             created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?);`,
          [
            c.id,
            snapshot.ledger.id,
            c.goalId,
            minorUnitsToSqliteInt(BigInt(c.amountMinor)),
            c.currency,
            c.fxRateToGoal,
            minorUnitsToSqliteInt(BigInt(c.goalAmountMinor)),
            c.contributedOn,
            c.transactionId,
            c.note,
            now,
            now,
            deviceId,
          ],
        );
      }

      for (const r of ext.receipts ?? []) {
        const capturedAtMs = parseOptionalIsoMs(r.capturedAt) ?? now;
        driver.run(
          `INSERT INTO receipts (
             id, ledger_id, transaction_id, content_hash, mime, byte_size, width, height,
             captured_at, ocr_engine, ocr_status, ocr_text, parsed, parse_version,
             storage_path, local_uri, local_present, deleted_at,
             created_at, updated_at, version, field_clock, origin_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, 0, '{}', ?);`,
          [
            r.id,
            snapshot.ledger.id,
            r.transactionId,
            r.contentHash,
            r.mime,
            r.byteSize,
            r.width,
            r.height,
            capturedAtMs,
            r.ocrEngine,
            r.ocrStatus,
            r.ocrText,
            r.parsedJson,
            r.parseVersion,
            now,
            now,
            deviceId,
          ],
        );
      }

      driver.run('INSERT OR REPLACE INTO device_prefs (key, value) VALUES (?, ?);', [
        'privacy.hide_amounts_default',
        ext.preferences.privacyHideAmountsDefault ? '1' : '0',
      ]);
    }

    for (const r of reservations) {
      driver.run('INSERT INTO reservations (id, ledger_id, account_id, name, amount_minor, remind_on, created_at) VALUES (?, ?, ?, ?, ?, ?, ?);',
        [r.id, snapshot.ledger.id, r.accountId, r.name, minorUnitsToSqliteInt(r.amount), r.remindOn, now]);
    }

    // 7. Strict foreign key integrity check before committing restore transaction
    const fkViolations = driver.getAll<Record<string, unknown>>('PRAGMA foreign_key_check;');
    if (fkViolations.length > 0) {
      throw new SnapshotBridgeValidationError(
        `Restored backup failed foreign key integrity check (${fkViolations.length} violation(s)).`,
      );
    }
  });

  // Update active ledgerId on runtime instance (safe after commit)
  runtime.setActiveLedgerId(snapshot.ledger.id as Uuid);

  // Verify minor-unit readability on restored lines via sqliteIntToMinorUnits sanity check
  const sampleLine = driver.getFirst<{ amount_minor: number }>(
    'SELECT amount_minor FROM transaction_lines LIMIT 1;',
  );
  if (sampleLine) {
    sqliteIntToMinorUnits(sampleLine.amount_minor);
  }

  return {
    accountCount: snapshot.accounts.length,
    categoryCount: snapshot.categories.length,
    transactionCount: snapshot.transactions.length,
    budgetItemCount: ext?.budgetItems.length ?? 0,
    goalCount: ext?.savingsGoals.length ?? 0,
    contributionCount: ext?.goalContributions.length ?? 0,
  };
}
