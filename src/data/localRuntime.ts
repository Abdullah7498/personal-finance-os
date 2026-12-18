/**
 * Local-first encrypted SQLite finance runtime (M6).
 *
 * Wraps the existing M3 encrypted SQLCipher lifecycle and repositories into a cohesive
 * offline-first runtime for the mobile application:
 *  - Opens `pfos_local.db` fail-closed via `openEncryptedDatabase` (requireSqlCipher=true on device).
 *  - Bootstraps the default personal ledger (`PKR`, `Asia/Karachi`) and deterministic default categories.
 *  - Computes all balances, net worth, cash flow, and 14-day spend buckets strictly from SQLite rows
 *    using M2 bigint domain functions (transfers/opening balances NEVER count as income or expense).
 *  - Provides an explicit opt-in `seedDemoData()` action (never invoked automatically on startup).
 */
import {
  computeImpliedTransferFxRate,
  convertMoney,
  createFxRate,
  createIdentityFxRate,
  type CurrencyCode,
  type FxRate,
} from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { isValidIsoLocalDate } from '@/core/time';
import { absBigInt, createMoney, type Money } from '@/core/money';
import {
  deriveMonthlyBudgetSummary,
  deriveSavingsGoalsOverview,
  type MonthlyBudgetSummary,
  type SavingsGoalsOverview,
} from '@/domain/planning';
import {
  deriveAccountBalances,
  deriveAccountClass,
  deriveCashFlowSummary,
  deriveCreditCardSummary,
  derivePeriodAnalytics,
  deriveSelectableMonthKeys,
  isTransactionActive,
  type AccountBalanceSnapshot,
  type AccountClass,
  type AccountKind,
  type AnalyticsPeriod,
  type CashFlowSummary,
  type CreditCardSummary,
  type DerivedAccountBalance,
  type PeriodAnalytics,
  type TransactionAggregate,
  type TransactionLine,
  type TransactionType,
} from '@/domain/transactions';
import {
  type DbIdentity,
  openEncryptedDatabase,
  minorUnitsToSqliteInt,
  sqliteIntToMinorUnits,
  type DatabaseFileInspector,
  type EncryptedDatabaseHandle,
  type RandomBytesSource,
  type SecureKeyStore,
  type SqlDriverFactory,
} from '@/data/db';
import {
  AccountRepository,
  BudgetRepository,
  CategoryRepository,
  createRepositoryContext,
  tickPersistedHlc,
  LedgerRepository,
  OutboxRepository,
  ReceiptRepository,
  SavingsGoalRepository,
  TransactionRepository,
  type AccountRecord,
  type BudgetItemRecord,
  type BudgetPeriodOverrideRecord,
  type BudgetRecord,
  type CategoryRecord,
  type CreateReceiptInput,
  type GoalContributionRecord,
  type LedgerRecord,
  type ReceiptRecord,
  type RepositoryContext,
  type SavingsGoalRecord,
  type StoredTransaction,
  type TransactionRevisionRecord,
  type UpdateAccountPatch,
  type UpdateSavingsGoalPatch,
} from '@/data/repositories';
import { logger } from '@/lib/logger';

export interface SplitTenderLegParams {
  readonly accountId: Uuid;
  readonly amountMinorPositive: bigint;
  readonly fxRateToReporting?: string;
  readonly memo?: string | null;
}

export interface CreateCategorizedTransactionParams {
  readonly type: 'expense' | 'income' | 'refund';
  readonly accountId: Uuid;
  readonly categoryId: Uuid;
  readonly amountMinorPositive: bigint;
  readonly localDate: string;
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly source?: 'manual' | 'receipt';
  readonly fxRateToReporting?: string;
  /** Optional multi-account split-tender legs (expense or income only, >= 2 distinct accounts). */
  readonly splitLegs?: readonly SplitTenderLegParams[];
}

export interface UpdateTransactionDetailsPatch {
  readonly description?: string | null;
  readonly notes?: string | null;
  readonly localDate?: string;
  readonly categoryId?: Uuid;
  readonly amountMinorPositive?: bigint;
  /** Optional replacement split-tender legs for expense/income transactions. */
  readonly splitLegs?: readonly SplitTenderLegParams[];
}

export interface AccountWithBalance {
  readonly account: AccountRecord;
  readonly accountClass: AccountClass;
  readonly balance: DerivedAccountBalance;
  /** Account balance expressed in ledger reporting currency (exact bigint sum of line snapshots). */
  readonly reportingBalance: Money;
  /** Non-null only for credit_card accounts (derived strictly in bigint domain math). */
  readonly creditCard: CreditCardSummary | null;
}

export interface DailyCashFlowBucket {
  readonly localDate: string;
  readonly dayOfMonth: string;
  readonly incomeMinor: bigint;
  readonly expenseMinor: bigint;
}

export interface CategorySpendItem {
  readonly category: CategoryRecord;
  readonly amount: Money;
  /** Integer percentage in [0..100] of total monthly expense (bigint math, no floats). */
  readonly sharePercent: number;
}

export interface LocalDevicePreferences {
  readonly privacyHideAmountsDefault: boolean;
  readonly lastBackupAt: string | null;
  readonly lastBackupFileName: string | null;
}

export interface MoneyReservation {
  readonly id: Uuid;
  readonly accountId: Uuid;
  readonly name: string;
  readonly amountMinor: bigint;
  readonly remindOn: string | null;
}

export interface LedgerSnapshot {
  readonly ledger: LedgerRecord;
  readonly reservations: readonly MoneyReservation[];
  /** Active (non-archived) accounts. */
  readonly accounts: readonly AccountWithBalance[];
  readonly assetAccounts: readonly AccountWithBalance[];
  readonly liabilityAccounts: readonly AccountWithBalance[];
  readonly archivedAccounts: readonly AccountWithBalance[];
  readonly accountsById: ReadonlyMap<Uuid, AccountRecord>;
  readonly categories: readonly CategoryRecord[];
  readonly categoriesById: ReadonlyMap<Uuid, CategoryRecord>;
  readonly transactions: readonly StoredTransaction[];
  readonly netWorth: Money;
  readonly liquidAssets: Money;
  readonly totalAssets: Money;
  readonly totalLiabilities: Money;
  readonly currentMonthKey: string;
  readonly thisMonthCashFlow: CashFlowSummary;
  readonly allTimeCashFlow: CashFlowSummary;
  readonly dailyBuckets: readonly DailyCashFlowBucket[];
  readonly topExpenseCategories: readonly CategorySpendItem[];
  readonly monthlyBudget: BudgetRecord | null;
  readonly budgetItems: readonly BudgetItemRecord[];
  readonly budgetOverrides: readonly BudgetPeriodOverrideRecord[];
  readonly savingsGoals: readonly SavingsGoalRecord[];
  readonly goalContributions: readonly GoalContributionRecord[];
  readonly receipts: readonly ReceiptRecord[];
  readonly receiptsByTransactionId: ReadonlyMap<Uuid, ReceiptRecord>;
  readonly preferences: LocalDevicePreferences;
  readonly demoDataLoaded: boolean;
  readonly cipherVersion: string | null;
}

export type TransactionTypeFilter =
  'all' | 'expense' | 'income' | 'transfer' | 'refund' | 'opening_balance';

export interface TransactionFilterState {
  readonly query: string;
  readonly type: TransactionTypeFilter;
  readonly accountId: Uuid | null;
  readonly categoryId: Uuid | null;
  readonly monthKey?: string | null;
  readonly includeVoid?: boolean;
}

export interface OpenLocalFinanceRuntimeOptions {
  readonly identity?: DbIdentity;
  readonly driverFactory: SqlDriverFactory;
  readonly keyStore: SecureKeyStore;
  readonly fileInspector: DatabaseFileInspector;
  readonly randomBytes: RandomBytesSource;
  readonly requireSqlCipher?: boolean;
  readonly nowMs?: () => number;
}

export function formatUtcDateToIso(ms: number): string {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-');
  const year = parseInt(parts[0] ?? '2026', 10);
  const month = parseInt(parts[1] ?? '1', 10) - 1;
  const day = parseInt(parts[2] ?? '1', 10);
  const dt = new Date(Date.UTC(year, month, day + deltaDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function filterStoredTransactions(
  transactions: readonly StoredTransaction[],
  filter: TransactionFilterState,
  accountsById: ReadonlyMap<Uuid, AccountRecord>,
  categoriesById: ReadonlyMap<Uuid, CategoryRecord>,
): StoredTransaction[] {
  const q = filter.query.trim().toLowerCase();
  const includeVoid = filter.includeVoid ?? true;

  return transactions.filter((stored) => {
    const tx = stored.aggregate;
    if (!includeVoid && tx.status === 'void') {
      return false;
    }
    if (filter.type !== 'all' && tx.type !== filter.type) {
      return false;
    }
    if (filter.accountId !== null) {
      const touchesAccount = tx.lines.some((line) => line.accountId === filter.accountId);
      if (!touchesAccount) {
        return false;
      }
    }
    if (filter.categoryId !== null) {
      const touchesCategory = tx.lines.some((line) => line.categoryId === filter.categoryId);
      if (!touchesCategory) {
        return false;
      }
    }
    if (filter.monthKey) {
      if (!tx.localDate.startsWith(filter.monthKey)) {
        return false;
      }
    }
    if (q.length > 0) {
      const haystackParts: string[] = [
        tx.description ?? '',
        tx.notes ?? '',
        tx.localDate,
        tx.type.replace('_', ' '),
      ];
      for (const line of tx.lines) {
        const acc = accountsById.get(line.accountId);
        if (acc) {
          haystackParts.push(acc.name, acc.currency);
        }
        if (line.categoryId) {
          const cat = categoriesById.get(line.categoryId);
          if (cat) {
            haystackParts.push(cat.name);
          }
        }
        if (line.memo) {
          haystackParts.push(line.memo);
        }
      }
      const haystack = haystackParts.join(' ').toLowerCase();
      if (!haystack.includes(q)) {
        return false;
      }
    }
    return true;
  });
}

export function deriveSnapshotMonthKeys(snapshot: LedgerSnapshot): readonly string[] {
  return deriveSelectableMonthKeys(
    snapshot.transactions.map((s) => s.aggregate),
    snapshot.currentMonthKey,
  );
}

export function deriveSnapshotAnalytics(
  snapshot: LedgerSnapshot,
  period: AnalyticsPeriod,
  trendMonths = 6,
): PeriodAnalytics {
  const accountSnapshots: AccountBalanceSnapshot[] = [
    ...snapshot.accounts,
    ...snapshot.archivedAccounts,
  ].map((item) => ({
    accountId: item.account.id,
    currency: item.account.currency,
    kind: item.account.kind,
    includeInNetWorth: item.account.includeInNetWorth,
    archived: item.account.archivedAt !== null,
    nativeBalance: item.balance.totalBalance,
    reportingBalance: item.reportingBalance,
  }));

  return derivePeriodAnalytics({
    transactions: snapshot.transactions.map((s) => s.aggregate),
    accounts: accountSnapshots,
    reportingCurrency: snapshot.ledger.reportingCurrency,
    period,
    currentMonthKey: snapshot.currentMonthKey,
    trendMonths,
  });
}

export function deriveSnapshotBudgetSummary(
  snapshot: LedgerSnapshot,
  monthKey: string,
): MonthlyBudgetSummary {
  const warningThreshold =
    snapshot.monthlyBudget?.alertThresholds[0] !== undefined
      ? BigInt(snapshot.monthlyBudget.alertThresholds[0])
      : 80n;

  return deriveMonthlyBudgetSummary({
    monthKey,
    reportingCurrency: snapshot.ledger.reportingCurrency,
    overallLimitMinor: snapshot.monthlyBudget?.overallLimitMinor ?? null,
    warningThresholdPercent: warningThreshold,
    items: snapshot.budgetItems.map((i) => ({
      id: i.id,
      categoryId: i.categoryId,
      amountMinor: i.amountMinor,
    })),
    overrides: snapshot.budgetOverrides.map((o) => ({
      budgetItemId: o.budgetItemId,
      periodStart: o.periodStart,
      amountMinor: o.amountMinor,
    })),
    transactions: snapshot.transactions.map((s) => s.aggregate),
  });
}

export function deriveSnapshotGoalsOverview(snapshot: LedgerSnapshot): SavingsGoalsOverview {
  const linkedBalances = new Map<Uuid, Money>();
  for (const item of snapshot.accounts) {
    linkedBalances.set(item.account.id, item.balance.totalBalance);
  }

  return deriveSavingsGoalsOverview(
    snapshot.savingsGoals.map((g) => ({
      id: g.id,
      name: g.name,
      targetAmountMinor: g.targetAmountMinor,
      currency: g.currency,
      targetDate: g.targetDate,
      tracking: g.tracking,
      linkedAccountId: g.linkedAccountId,
      startingAmountMinor: g.startingAmountMinor,
      status: g.status,
      icon: g.icon,
      color: g.color,
      notes: g.notes,
    })),
    snapshot.goalContributions.map((c) => ({
      id: c.id,
      goalId: c.goalId,
      goalAmountMinor: c.goalAmountMinor,
      contributedOn: c.contributedOn,
      note: c.note,
      createdAt: c.createdAt,
    })),
    linkedBalances,
  );
}

function buildDailyBuckets(
  transactions: readonly TransactionAggregate[],
  todayIso: string,
  days = 14,
): DailyCashFlowBucket[] {
  const bucketMap = new Map<string, { income: bigint; expense: bigint }>();
  const orderedDates: string[] = [];

  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const iso = shiftIsoDate(todayIso, -offset);
    orderedDates.push(iso);
    bucketMap.set(iso, { income: 0n, expense: 0n });
  }

  for (const tx of transactions) {
    if (!isTransactionActive(tx)) {
      continue;
    }
    if (tx.type === 'transfer' || tx.type === 'opening_balance' || tx.type === 'adjustment') {
      continue;
    }
    const bucket = bucketMap.get(tx.localDate);
    if (!bucket) {
      continue;
    }
    for (const line of tx.lines) {
      if (tx.type === 'income') {
        bucket.income += line.reportingAmountMinor;
      } else if (tx.type === 'expense') {
        bucket.expense += absBigInt(line.reportingAmountMinor);
      } else if (tx.type === 'refund') {
        bucket.expense -= line.reportingAmountMinor;
      }
    }
  }

  return orderedDates.map((iso) => {
    const raw = bucketMap.get(iso)!;
    const clampedExpense = raw.expense < 0n ? 0n : raw.expense;
    return Object.freeze({
      localDate: iso,
      dayOfMonth: iso.slice(8, 10),
      incomeMinor: raw.income,
      expenseMinor: clampedExpense,
    });
  });
}

export class LocalFinanceRuntime {
  readonly db: EncryptedDatabaseHandle;
  readonly ctx: RepositoryContext;
  readonly outboxRepo: OutboxRepository;
  readonly ledgerRepo: LedgerRepository;
  readonly accountRepo: AccountRepository;
  readonly categoryRepo: CategoryRepository;
  readonly transactionRepo: TransactionRepository;
  readonly budgetRepo: BudgetRepository;
  readonly savingsGoalRepo: SavingsGoalRepository;
  readonly receiptRepo: ReceiptRepository;
  ledgerId: Uuid;
  private readonly nowMs: () => number;

  constructor(
    db: EncryptedDatabaseHandle,
    ctx: RepositoryContext,
    nowMs: () => number,
    seedCashAccount: boolean,
  ) {
    this.db = db;
    this.ctx = ctx;
    this.nowMs = nowMs;
    this.outboxRepo = new OutboxRepository(ctx);
    this.ledgerRepo = new LedgerRepository(ctx, this.outboxRepo);
    this.accountRepo = new AccountRepository(ctx, this.outboxRepo);
    this.categoryRepo = new CategoryRepository(ctx, this.outboxRepo);
    this.transactionRepo = new TransactionRepository(ctx, {
      accounts: this.accountRepo,
      categories: this.categoryRepo,
      outbox: this.outboxRepo,
    });
    this.budgetRepo = new BudgetRepository(ctx, this.outboxRepo);
    this.savingsGoalRepo = new SavingsGoalRepository(ctx, this.outboxRepo);
    this.receiptRepo = new ReceiptRepository(ctx, this.outboxRepo);

    const ledger = this.ledgerRepo.bootstrapPersonalLedger();
    this.categoryRepo.seedDefaults(ledger.id);
    this.categoryRepo.mergeLocalSeedDuplicates(ledger.id);
    this.ledgerId = ledger.id;
    if (seedCashAccount) this.ensureDefaultCashAccount();
  }

  ensureDefaultCashAccount(): void {
    const ledger = this.ledgerRepo.getById(this.ledgerId);
    if (!ledger) {
      return;
    }
    const existing = this.accountRepo.listByLedger(this.ledgerId, { includeArchived: true });
    if (existing.length > 0) {
      return;
    }
    this.accountRepo.create({
      ledgerId: this.ledgerId,
      name: 'Cash Wallet',
      kind: 'cash',
      currency: ledger.reportingCurrency,
      icon: 'banknote',
      color: '#10B981',
      includeInNetWorth: true,
      sortKey: 'a0',
    });
  }

  setActiveLedgerId(nextLedgerId: Uuid): void {
    this.ledgerId = nextLedgerId;
  }

  getSnapshot(): LedgerSnapshot {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const rawAccounts = this.accountRepo.listByLedger(this.ledgerId, { includeArchived: false });
    const allAccountsForRefs = this.accountRepo.listByLedger(this.ledgerId, {
      includeArchived: true,
    });
    const categories = this.categoryRepo.listByLedger(this.ledgerId, { includeArchived: false });
    const allCategoriesForMap = this.categoryRepo.listByLedger(this.ledgerId, {
      includeArchived: true,
    });
    const transactions = this.transactionRepo.listByLedger(this.ledgerId, {
      includeDeleted: false,
    });
    const aggregates = transactions.map((s) => s.aggregate);

    const accountsById = new Map<Uuid, AccountRecord>();
    for (const acc of allAccountsForRefs) {
      accountsById.set(acc.id, acc);
    }

    const categoriesById = new Map<Uuid, CategoryRecord>();
    for (const cat of allCategoriesForMap) {
      categoriesById.set(cat.id, cat);
    }

    const accountRefs = [...this.accountRepo.listAccountRefs(this.ledgerId).values()];
    const balancesById = deriveAccountBalances(accountRefs, aggregates);

    // Derive exact reporting-currency value per account (both active and archived) from immutable line snapshots.
    const reportingMinorByAccount = new Map<Uuid, bigint>();
    for (const acc of allAccountsForRefs) {
      reportingMinorByAccount.set(acc.id, 0n);
    }
    for (const tx of aggregates) {
      if (!isTransactionActive(tx)) {
        continue;
      }
      for (const line of tx.lines) {
        if (reportingMinorByAccount.has(line.accountId)) {
          reportingMinorByAccount.set(
            line.accountId,
            (reportingMinorByAccount.get(line.accountId) ?? 0n) + line.reportingAmountMinor,
          );
        }
      }
    }

    const toAccountWithBalance = (account: AccountRecord): AccountWithBalance => {
      const balance = balancesById.get(account.id)!;
      const repMinor = reportingMinorByAccount.get(account.id) ?? 0n;
      const accountClass = deriveAccountClass(account.kind);
      const creditCard =
        account.kind === 'credit_card'
          ? deriveCreditCardSummary(balance.totalBalance, account.creditLimitMinor)
          : null;
      return Object.freeze({
        account,
        accountClass,
        balance,
        reportingBalance: createMoney(repMinor, ledger.reportingCurrency),
        creditCard,
      });
    };

    let netWorthMinor = 0n;
    let liquidAssetsMinor = 0n;
    let totalAssetsMinor = 0n;
    let totalLiabilitiesMinor = 0n;

    const accounts: AccountWithBalance[] = rawAccounts.map((account) => {
      const item = toAccountWithBalance(account);
      if (account.includeInNetWorth) {
        const repMinor = item.reportingBalance.amountMinor;
        netWorthMinor += repMinor;
        if (
          account.kind === 'cash' ||
          account.kind === 'bank' ||
          account.kind === 'mobile_wallet'
        ) {
          liquidAssetsMinor += repMinor;
        }
        if (item.accountClass === 'liability') {
          if (repMinor < 0n) {
            totalLiabilitiesMinor += -repMinor;
          } else {
            totalAssetsMinor += repMinor;
          }
        } else if (repMinor >= 0n) {
          totalAssetsMinor += repMinor;
        } else {
          totalLiabilitiesMinor += -repMinor;
        }
      }
      return item;
    });

    const assetAccounts = accounts.filter((a) => a.accountClass === 'asset');
    const liabilityAccounts = accounts.filter((a) => a.accountClass === 'liability');
    const archivedAccounts = allAccountsForRefs
      .filter((a) => a.archivedAt !== null)
      .map(toAccountWithBalance);

    const todayIso = formatUtcDateToIso(this.nowMs());
    const currentMonthKey = todayIso.slice(0, 7);
    const monthAggregates = aggregates.filter((tx) => tx.localDate.startsWith(currentMonthKey));

    const thisMonthCashFlow = deriveCashFlowSummary(monthAggregates, ledger.reportingCurrency);
    const allTimeCashFlow = deriveCashFlowSummary(aggregates, ledger.reportingCurrency);
    const dailyBuckets = buildDailyBuckets(aggregates, todayIso, 14);

    // Top expense categories for this month (exact bigint share calculation).
    const totalExpMinor = thisMonthCashFlow.totalExpense.amountMinor;
    const topExpenseCategories: CategorySpendItem[] = [];
    for (const [catId, amount] of thisMonthCashFlow.expenseByCategory.entries()) {
      if (amount.amountMinor <= 0n) {
        continue;
      }
      const category = categoriesById.get(catId);
      if (!category) {
        continue;
      }
      const sharePercent =
        totalExpMinor > 0n ? Number((amount.amountMinor * 100n) / totalExpMinor) : 0;
      topExpenseCategories.push(Object.freeze({ category, amount, sharePercent }));
    }
    topExpenseCategories.sort((a, b) =>
      b.amount.amountMinor > a.amount.amountMinor
        ? 1
        : b.amount.amountMinor < a.amount.amountMinor
          ? -1
          : 0,
    );

    const monthlyBudget = this.budgetRepo.getPrimaryMonthlyBudget(this.ledgerId);
    const budgetItems = monthlyBudget
      ? this.budgetRepo.listBudgetItems(this.ledgerId, monthlyBudget.id)
      : [];
    const budgetOverrides = monthlyBudget
      ? this.budgetRepo.listOverrides(this.ledgerId, monthlyBudget.id)
      : [];
    const savingsGoals = this.savingsGoalRepo.listByLedger(this.ledgerId, {
      includeArchived: false,
    });
    const goalContributions = this.savingsGoalRepo.listContributionsByLedger(this.ledgerId);
    const receipts = this.receiptRepo.listByLedger(this.ledgerId, { includeDeleted: false });
    const receiptsByTransactionId = new Map<Uuid, ReceiptRecord>();
    for (const r of receipts) {
      if (r.transactionId && !receiptsByTransactionId.has(r.transactionId)) {
        receiptsByTransactionId.set(r.transactionId, r);
      }
    }

    const preferences = this.getPreferences();

    const demoState = this.db.driver.getFirst<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'demo_data_loaded';",
    );

    return Object.freeze({
      ledger,
      reservations: this.listReservations(),
      accounts: Object.freeze(accounts),
      assetAccounts: Object.freeze(assetAccounts),
      liabilityAccounts: Object.freeze(liabilityAccounts),
      archivedAccounts: Object.freeze(archivedAccounts),
      accountsById,
      categories: Object.freeze(categories),
      categoriesById,
      transactions: Object.freeze(transactions),
      netWorth: createMoney(netWorthMinor, ledger.reportingCurrency),
      liquidAssets: createMoney(liquidAssetsMinor, ledger.reportingCurrency),
      totalAssets: createMoney(totalAssetsMinor, ledger.reportingCurrency),
      totalLiabilities: createMoney(totalLiabilitiesMinor, ledger.reportingCurrency),
      currentMonthKey,
      thisMonthCashFlow,
      allTimeCashFlow,
      dailyBuckets: Object.freeze(dailyBuckets),
      topExpenseCategories: Object.freeze(topExpenseCategories.slice(0, 4)),
      monthlyBudget,
      budgetItems: Object.freeze(budgetItems),
      budgetOverrides: Object.freeze(budgetOverrides),
      savingsGoals: Object.freeze(savingsGoals),
      goalContributions: Object.freeze(goalContributions),
      receipts: Object.freeze(receipts),
      receiptsByTransactionId,
      preferences,
      demoDataLoaded: demoState?.value === '1',
      cipherVersion: this.db.cipherVersion,
    });
  }

  createAccountWithOpeningBalance(params: {
    readonly name: string;
    readonly kind: AccountKind;
    readonly currency: CurrencyCode;
    readonly institution?: string | null;
    readonly includeInNetWorth?: boolean;
    readonly creditLimitMinor?: bigint | null;
    readonly billingCycleDay?: number | null;
    readonly paymentDueDay?: number | null;
    readonly notes?: string | null;
    readonly openingBalanceMinor?: bigint;
    readonly fxRateToReporting?: string;
    readonly localDate?: string;
  }): AccountRecord {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const todayIso = params.localDate ?? formatUtcDateToIso(this.nowMs());

    return this.db.driver.withImmediateTransaction(() => {
      const account = this.accountRepo.create({
        ledgerId: this.ledgerId,
        name: params.name,
        kind: params.kind,
        currency: params.currency,
        institution: params.institution ?? null,
        includeInNetWorth: params.includeInNetWorth ?? true,
        creditLimitMinor: params.kind === 'credit_card' ? (params.creditLimitMinor ?? null) : null,
        billingCycleDay: params.kind === 'credit_card' ? (params.billingCycleDay ?? null) : null,
        paymentDueDay: params.kind === 'credit_card' ? (params.paymentDueDay ?? null) : null,
        notes: params.notes ?? null,
      });

      const openingMinor = params.openingBalanceMinor ?? 0n;
      if (openingMinor !== 0n) {
        const fxRate: FxRate =
          account.currency === ledger.reportingCurrency
            ? createIdentityFxRate(account.currency, todayIso)
            : createFxRate({
                base: account.currency,
                quote: ledger.reportingCurrency,
                rate: params.fxRateToReporting ?? '1',
                source: 'manual',
                date: todayIso,
              });

        this.transactionRepo.createUncategorized({
          ledgerId: this.ledgerId,
          type: 'opening_balance',
          occurredAt: new Date(this.nowMs()).toISOString(),
          localDate: todayIso,
          timezone: ledger.timezone,
          accountId: account.id,
          amount: createMoney(openingMinor, account.currency),
          fxRate,
          description: 'Opening balance',
        });
      }

      return account;
    });
  }

  updateAccount(accountId: Uuid, patch: UpdateAccountPatch): AccountRecord {
    return this.accountRepo.update(this.ledgerId, accountId, patch);
  }

  archiveAccount(accountId: Uuid): AccountRecord {
    if (this.listReservations().some((r) => r.accountId === accountId))
      throw new Error('Release this account’s reservations before archiving it.');
    return this.accountRepo.update(this.ledgerId, accountId, { archivedAt: this.nowMs() });
  }

  unarchiveAccount(accountId: Uuid): AccountRecord {
    return this.accountRepo.update(this.ledgerId, accountId, { archivedAt: null });
  }

  private listReservations(): MoneyReservation[] {
    return this.db.driver
      .getAll<{
        id: string;
        account_id: string;
        name: string;
        amount_minor: number;
        remind_on: string | null;
      }>(
        'SELECT id, account_id, name, amount_minor, remind_on FROM reservations WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY created_at;',
        [this.ledgerId],
      )
      .map((row) => ({
        id: row.id as Uuid,
        accountId: row.account_id as Uuid,
        name: row.name,
        amountMinor: sqliteIntToMinorUnits(row.amount_minor),
        remindOn: row.remind_on,
      }));
  }

  createReservation(input: {
    accountId: Uuid;
    name: string;
    amountMinor: bigint;
    remindOn?: string | null;
  }): void {
    this.db.driver.withImmediateTransaction(() => {
      const name = input.name.trim();
      if (!name || name.length > 60 || input.amountMinor <= 0n)
        throw new Error('Enter a name and a positive amount.');
      if (input.remindOn && !isValidIsoLocalDate(input.remindOn)) {
        throw new Error('Enter a valid reminder date as YYYY-MM-DD.');
      }
      const snapshot = this.getSnapshot();
      const account = snapshot.accounts.find((item) => item.account.id === input.accountId);
      if (
        !account ||
        !['cash', 'bank', 'mobile_wallet', 'savings'].includes(account.account.kind)
      ) {
        throw new Error('Choose an active cash, bank, wallet or savings account.');
      }
      const reserved = snapshot.reservations
        .filter((r) => r.accountId === input.accountId)
        .reduce((sum, r) => sum + r.amountMinor, 0n);
      if (input.amountMinor > account.balance.totalBalance.amountMinor - reserved) {
        throw new Error('This account does not have enough unreserved money.');
      }
      const id = this.ctx.nextUuid();
      const now = this.nowMs();
      this.db.driver.run(
        'INSERT INTO reservations (id, ledger_id, account_id, name, amount_minor, remind_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?);',
        [
          id,
          this.ledgerId,
          input.accountId,
          name,
          minorUnitsToSqliteInt(input.amountMinor),
          input.remindOn ?? null,
          now,
          now,
        ],
      );
      this.enqueueReservation(id, 'upsert');
    });
  }

  private enqueueReservation(id: Uuid, op: 'upsert' | 'delete'): void {
    const row = this.db.driver.getFirst<{
      id: string;
      ledger_id: string;
      account_id: string;
      name: string;
      amount_minor: number;
      remind_on: string | null;
      created_at: number;
      updated_at: number;
      deleted_at: number | null;
      version: number;
    }>('SELECT * FROM reservations WHERE id = ? AND ledger_id = ?;', [id, this.ledgerId]);
    if (!row) return;
    this.outboxRepo.enqueue({
      scopeType: 'ledger',
      scopeId: row.ledger_id,
      entity: 'reservation',
      entityId: id,
      op,
      baseVersion: row.version || null,
      hlc: tickPersistedHlc(this.ctx),
      changedFields:
        op === 'delete' ? ['deleted_at'] : ['account_id', 'name', 'amount_minor', 'remind_on'],
      payload: { ...row, amount_minor: String(row.amount_minor) },
    });
  }

  // Existing device-only reservations are queued once when this ledger first syncs.
  queueUnsyncedReservations(): void {
    this.db.driver.withImmediateTransaction(() => {
      const rows = this.db.driver.getAll<{ id: string }>(
        `SELECT id FROM reservations r WHERE ledger_id = ? AND version = 0 AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.entity = 'reservation' AND o.entity_id = r.id)`,
        [this.ledgerId],
      );
      for (const row of rows) this.enqueueReservation(row.id as Uuid, 'upsert');
    });
  }

  releaseReservation(id: Uuid): void {
    this.db.driver.withImmediateTransaction(() => {
      const now = this.nowMs();
      this.db.driver.run(
        'UPDATE reservations SET deleted_at = ?, updated_at = ? WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;',
        [now, now, this.ledgerId, id],
      );
      this.enqueueReservation(id, 'delete');
    });
  }

  private withReservationCheck<T>(operation: () => T): T {
    if (this.listReservations().length === 0) return operation();
    return this.db.driver.withImmediateTransaction(() => {
      const before = this.getSnapshot();
      const result = operation();
      const after = this.getSnapshot();
      const totals = new Map<Uuid, bigint>();
      for (const r of before.reservations)
        totals.set(r.accountId, (totals.get(r.accountId) ?? 0n) + r.amountMinor);
      for (const [id, reserved] of totals) {
        const previous =
          before.accounts.find((a) => a.account.id === id)?.balance.totalBalance.amountMinor ?? 0n;
        const current =
          after.accounts.find((a) => a.account.id === id)?.balance.totalBalance.amountMinor ?? 0n;
        if (current < reserved && current < previous)
          throw new Error(
            'This would spend money reserved for another purpose. Release the reservation first.',
          );
      }
      return result;
    });
  }

  createCategorizedTransaction(params: CreateCategorizedTransactionParams): StoredTransaction {
    return this.withReservationCheck(() => this.createCategorizedTransactionUnchecked(params));
  }

  createTransfer(
    params: Parameters<LocalFinanceRuntime['createTransferUnchecked']>[0],
  ): StoredTransaction {
    return this.withReservationCheck(() => this.createTransferUnchecked(params));
  }

  updateTransactionDetails(
    ...args: Parameters<LocalFinanceRuntime['updateTransactionDetailsUnchecked']>
  ): StoredTransaction {
    return this.withReservationCheck(() => this.updateTransactionDetailsUnchecked(...args));
  }

  voidTransaction(id: Uuid): StoredTransaction {
    return this.withReservationCheck(() => this.voidTransactionUnchecked(id));
  }

  unvoidTransaction(id: Uuid): StoredTransaction {
    return this.withReservationCheck(() => this.unvoidTransactionUnchecked(id));
  }

  deleteTransaction(id: Uuid): StoredTransaction {
    return this.withReservationCheck(() => this.deleteTransactionUnchecked(id));
  }

  deleteTransactionAndReceipts(id: Uuid) {
    return this.db.driver.withImmediateTransaction(() => {
      const uris = this.detachReceiptsForTransaction(id);
      const transaction = this.deleteTransaction(id);
      return { transaction, uris };
    });
  }

  private createCategorizedTransactionUnchecked(
    params: CreateCategorizedTransactionParams,
  ): StoredTransaction {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    if (params.amountMinorPositive <= 0n) {
      throw new RangeError('Amount must be greater than zero.');
    }

    const resolveAccountFxRate = (
      accountCurrency: CurrencyCode,
      manualRate: string | undefined,
    ): FxRate =>
      accountCurrency === ledger.reportingCurrency
        ? createIdentityFxRate(accountCurrency, params.localDate)
        : createFxRate({
            base: accountCurrency,
            quote: ledger.reportingCurrency,
            rate: manualRate ?? params.fxRateToReporting ?? '1',
            source: 'manual',
            date: params.localDate,
          });

    if (params.splitLegs && params.splitLegs.length > 0) {
      if (params.type !== 'expense' && params.type !== 'income') {
        throw new Error('Split-tender payments are only supported for expenses and income.');
      }
      if (params.splitLegs.length < 2) {
        throw new RangeError('Split-tender requires at least two payment accounts.');
      }

      const seenAccounts = new Set<Uuid>();
      const resolvedLegs: {
        readonly account: AccountRecord;
        readonly amountMinorPositive: bigint;
        readonly fxRate: FxRate;
        readonly memo: string | null;
      }[] = [];

      let sumPositive = 0n;
      let firstCurrency: CurrencyCode | null = null;
      let allSameCurrency = true;

      for (const leg of params.splitLegs) {
        if (leg.amountMinorPositive <= 0n) {
          throw new RangeError('Each split account leg must have an amount greater than zero.');
        }
        if (seenAccounts.has(leg.accountId)) {
          throw new Error('Choose a different account for each payment leg.');
        }
        const legAccount = this.accountRepo.getById(this.ledgerId, leg.accountId);
        if (!legAccount) {
          throw new Error('One of the selected split accounts no longer exists.');
        }
        seenAccounts.add(leg.accountId);
        if (firstCurrency === null) {
          firstCurrency = legAccount.currency;
        } else if (legAccount.currency !== firstCurrency) {
          allSameCurrency = false;
        }
        sumPositive += leg.amountMinorPositive;
        resolvedLegs.push({
          account: legAccount,
          amountMinorPositive: leg.amountMinorPositive,
          fxRate: resolveAccountFxRate(legAccount.currency, leg.fxRateToReporting),
          memo: leg.memo?.trim() ? leg.memo.trim() : null,
        });
      }

      if (allSameCurrency && sumPositive !== params.amountMinorPositive) {
        throw new RangeError('Split payment legs must sum exactly to the transaction total.');
      }

      const firstLeg = resolvedLegs[0]!;
      return this.transactionRepo.createCategorized({
        ledgerId: this.ledgerId,
        type: params.type,
        occurredAt: new Date(this.nowMs()).toISOString(),
        localDate: params.localDate,
        timezone: ledger.timezone,
        accountId: firstLeg.account.id,
        fxRate: firstLeg.fxRate,
        description: params.description?.trim() ? params.description.trim() : null,
        notes: params.notes?.trim() ? params.notes.trim() : null,
        source: params.source ?? 'manual',
        lines: resolvedLegs.map((leg) => ({
          accountId: leg.account.id,
          categoryId: params.categoryId,
          amountMinor:
            params.type === 'expense' ? -leg.amountMinorPositive : leg.amountMinorPositive,
          fxRate: leg.fxRate,
          memo: leg.memo,
        })),
      });
    }

    const account = this.accountRepo.getById(this.ledgerId, params.accountId);
    if (!account) {
      throw new Error('Selected account no longer exists.');
    }

    const signedMinor =
      params.type === 'expense' ? -params.amountMinorPositive : params.amountMinorPositive;

    const fxRate = resolveAccountFxRate(account.currency, params.fxRateToReporting);

    return this.transactionRepo.createCategorized({
      ledgerId: this.ledgerId,
      type: params.type,
      occurredAt: new Date(this.nowMs()).toISOString(),
      localDate: params.localDate,
      timezone: ledger.timezone,
      accountId: account.id,
      fxRate,
      description: params.description?.trim() ? params.description.trim() : null,
      notes: params.notes?.trim() ? params.notes.trim() : null,
      source: params.source ?? 'manual',
      lines: [
        {
          categoryId: params.categoryId,
          amountMinor: signedMinor,
        },
      ],
    });
  }

  private createTransferUnchecked(params: {
    readonly fromAccountId: Uuid;
    readonly toAccountId: Uuid;
    readonly outAmountMinorPositive: bigint;
    readonly inAmountMinorPositive?: bigint;
    readonly localDate: string;
    readonly description?: string | null;
    readonly notes?: string | null;
    readonly outFxRateToReporting?: string;
  }): StoredTransaction {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const fromAcc = this.accountRepo.getById(this.ledgerId, params.fromAccountId);
    const toAcc = this.accountRepo.getById(this.ledgerId, params.toAccountId);
    if (!fromAcc || !toAcc) {
      throw new Error('Both source and destination accounts are required.');
    }

    const outAmount = createMoney(params.outAmountMinorPositive, fromAcc.currency);
    const inMinor =
      fromAcc.currency === toAcc.currency
        ? params.outAmountMinorPositive
        : (params.inAmountMinorPositive ?? 0n);
    const inAmount = createMoney(inMinor, toAcc.currency);

    let outFxRate: FxRate;
    let inFxRate: FxRate;

    if (fromAcc.currency === toAcc.currency) {
      const rate: FxRate =
        fromAcc.currency === ledger.reportingCurrency
          ? createIdentityFxRate(fromAcc.currency, params.localDate)
          : createFxRate({
              base: fromAcc.currency,
              quote: ledger.reportingCurrency,
              rate: params.outFxRateToReporting ?? '1',
              source: 'manual',
              date: params.localDate,
            });
      outFxRate = rate;
      inFxRate = rate;
    } else if (fromAcc.currency === ledger.reportingCurrency) {
      // PKR -> Foreign: reporting leg is identity, foreign leg uses implied_transfer (base=foreign, quote=PKR)
      outFxRate = createIdentityFxRate(ledger.reportingCurrency, params.localDate);
      inFxRate = computeImpliedTransferFxRate(inAmount, outAmount, params.localDate);
    } else if (toAcc.currency === ledger.reportingCurrency) {
      // Foreign -> PKR: foreign leg uses implied_transfer (base=foreign, quote=PKR), reporting leg is identity
      outFxRate = computeImpliedTransferFxRate(outAmount, inAmount, params.localDate);
      inFxRate = createIdentityFxRate(ledger.reportingCurrency, params.localDate);
    } else {
      // Foreign -> Foreign (neither is reporting): out uses manual rate to reporting, in uses implied_transfer to reporting
      outFxRate = createFxRate({
        base: fromAcc.currency,
        quote: ledger.reportingCurrency,
        rate: params.outFxRateToReporting ?? '1',
        source: 'manual',
        date: params.localDate,
      });
      const outReporting = convertMoney(outAmount, outFxRate, 'half_even');
      inFxRate = computeImpliedTransferFxRate(inAmount, outReporting, params.localDate);
    }

    return this.transactionRepo.createTransfer({
      ledgerId: this.ledgerId,
      occurredAt: new Date(this.nowMs()).toISOString(),
      localDate: params.localDate,
      timezone: ledger.timezone,
      fromAccountId: fromAcc.id,
      toAccountId: toAcc.id,
      outAmount,
      inAmount,
      outFxRate,
      inFxRate,
      description: params.description?.trim() ? params.description.trim() : null,
      notes: params.notes?.trim() ? params.notes.trim() : null,
    });
  }

  private updateTransactionDetailsUnchecked(
    transactionId: Uuid,
    patch: UpdateTransactionDetailsPatch,
  ): StoredTransaction {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;

    return this.transactionRepo.update(
      this.ledgerId,
      transactionId,
      (cur) => {
        const nextLocalDate = patch.localDate ?? cur.localDate;
        let nextLines = cur.lines;

        if (patch.splitLegs !== undefined) {
          if (cur.type !== 'expense' && cur.type !== 'income') {
            throw new Error('Split-tender legs can only be edited on expense or income entries.');
          }
          if (patch.splitLegs.length === 0) {
            throw new RangeError('At least one payment account leg is required.');
          }

          const nextCategoryId = patch.categoryId ?? cur.lines[0]?.categoryId ?? null;
          const seenAccounts = new Set<Uuid>();
          const reusedLineIds = new Set<Uuid>();
          const rebuiltLines: TransactionLine[] = [];

          for (let index = 0; index < patch.splitLegs.length; index += 1) {
            const leg = patch.splitLegs[index]!;
            if (leg.amountMinorPositive <= 0n) {
              throw new RangeError('Each payment leg must have an amount greater than zero.');
            }
            if (seenAccounts.has(leg.accountId)) {
              throw new Error('Choose a different account for each payment leg.');
            }
            seenAccounts.add(leg.accountId);

            const acc = this.accountRepo.getById(this.ledgerId, leg.accountId);
            if (!acc) {
              throw new Error('Selected payment account no longer exists.');
            }

            const matchedExisting = cur.lines.find(
              (l) => l.accountId === leg.accountId && !reusedLineIds.has(l.id),
            );
            const lineId = matchedExisting ? matchedExisting.id : this.ctx.nextUuid();
            if (matchedExisting) {
              reusedLineIds.add(matchedExisting.id);
            }

            const signedAmount =
              cur.type === 'expense' ? -leg.amountMinorPositive : leg.amountMinorPositive;
            const reportingCurrency =
              matchedExisting?.reportingCurrency ??
              cur.lines[0]?.reportingCurrency ??
              ledger.reportingCurrency;

            let fxRateStr = '1';
            let fxRateSource: TransactionLine['fxRateSource'] = 'identity';
            let fxRateDate = nextLocalDate;
            let reportingAmountMinor = signedAmount;

            if (acc.currency !== reportingCurrency) {
              const referenceLine =
                (matchedExisting && matchedExisting.currency === acc.currency
                  ? matchedExisting
                  : null) ?? cur.lines.find((l) => l.currency === acc.currency);
              const rateObj = leg.fxRateToReporting
                ? createFxRate({
                    base: acc.currency,
                    quote: reportingCurrency,
                    rate: leg.fxRateToReporting,
                    source: 'manual',
                    date: nextLocalDate,
                  })
                : referenceLine
                  ? createFxRate({
                      base: acc.currency,
                      quote: reportingCurrency,
                      rate: referenceLine.fxRate,
                      source: referenceLine.fxRateSource,
                      date: referenceLine.fxRateDate,
                    })
                  : createFxRate({
                      base: acc.currency,
                      quote: reportingCurrency,
                      rate: '1',
                      source: 'manual',
                      date: nextLocalDate,
                    });
              fxRateStr = rateObj.rate;
              fxRateSource = rateObj.source;
              fxRateDate = rateObj.date;
              reportingAmountMinor = convertMoney(
                createMoney(signedAmount, acc.currency),
                rateObj,
                'half_even',
              ).amountMinor;
            }

            rebuiltLines.push(
              Object.freeze({
                id: lineId,
                position: index,
                role: patch.splitLegs.length === 1 ? 'primary' : 'split',
                accountId: acc.id,
                categoryId: nextCategoryId,
                amountMinor: signedAmount,
                currency: acc.currency,
                reportingCurrency,
                fxRate: fxRateStr,
                fxRateSource,
                fxRateDate,
                reportingAmountMinor,
                memo:
                  leg.memo !== undefined
                    ? leg.memo?.trim() || null
                    : (matchedExisting?.memo ?? null),
              }),
            );
          }

          nextLines = Object.freeze(rebuiltLines);
        } else if (
          cur.lines.length === 1 &&
          (patch.categoryId !== undefined || patch.amountMinorPositive !== undefined)
        ) {
          const only = cur.lines[0]!;
          const nextCategory =
            cur.type === 'expense' || cur.type === 'income' || cur.type === 'refund'
              ? (patch.categoryId ?? only.categoryId)
              : only.categoryId;

          let nextAmount = only.amountMinor;
          let nextReporting = only.reportingAmountMinor;
          if (patch.amountMinorPositive !== undefined && patch.amountMinorPositive > 0n) {
            const sign = only.amountMinor < 0n ? -1n : 1n;
            nextAmount = sign * patch.amountMinorPositive;
            if (only.currency === only.reportingCurrency) {
              nextReporting = nextAmount;
            } else {
              const rate = createFxRate({
                base: only.currency,
                quote: only.reportingCurrency,
                rate: only.fxRate,
                source: only.fxRateSource,
                date: only.fxRateDate,
              });
              nextReporting = convertMoney(
                createMoney(nextAmount, only.currency),
                rate,
                'half_even',
              ).amountMinor;
            }
          }

          nextLines = Object.freeze([
            Object.freeze({
              ...only,
              categoryId: nextCategory,
              amountMinor: nextAmount,
              reportingAmountMinor: nextReporting,
            }),
          ]);
        } else if (
          cur.lines.length > 1 &&
          patch.categoryId !== undefined &&
          (cur.type === 'expense' || cur.type === 'income' || cur.type === 'refund')
        ) {
          nextLines = Object.freeze(
            cur.lines.map((line) =>
              Object.freeze({
                ...line,
                categoryId: patch.categoryId ?? line.categoryId,
              }),
            ),
          );
        }

        return Object.freeze({
          ...cur,
          localDate: nextLocalDate,
          description:
            patch.description !== undefined ? patch.description?.trim() || null : cur.description,
          notes: patch.notes !== undefined ? patch.notes?.trim() || null : cur.notes,
          lines: nextLines,
        });
      },
      'edit',
    );
  }

  private voidTransactionUnchecked(transactionId: Uuid): StoredTransaction {
    return this.transactionRepo.void(this.ledgerId, transactionId);
  }

  private unvoidTransactionUnchecked(transactionId: Uuid): StoredTransaction {
    return this.transactionRepo.update(
      this.ledgerId,
      transactionId,
      (cur) => ({ ...cur, status: 'cleared' }),
      'unvoid',
    );
  }

  private deleteTransactionUnchecked(transactionId: Uuid): StoredTransaction {
    return this.transactionRepo.softDelete(this.ledgerId, transactionId);
  }

  /**
   * Attaches a locally saved receipt to a transaction, soft-deleting any previously attached
   * active receipt for that transaction and returning old local URIs to clean up from disk.
   */
  attachReceiptToTransaction(
    input: Omit<CreateReceiptInput, 'ledgerId'> & { readonly transactionId: Uuid },
  ): { readonly receipt: ReceiptRecord; readonly replacedLocalUris: readonly string[] } {
    return this.db.driver.withImmediateTransaction(() => {
      const tx = this.transactionRepo.getById(this.ledgerId, input.transactionId);
      if (!tx) {
        throw new Error('Cannot attach receipt: transaction no longer exists.');
      }
      const replacedLocalUris = this.receiptRepo.softDeleteByTransactionId(
        this.ledgerId,
        input.transactionId,
      );
      const receipt = this.receiptRepo.create({
        ...input,
        ledgerId: this.ledgerId,
      });
      return { receipt, replacedLocalUris };
    });
  }

  /**
   * Soft-deletes a receipt attachment and returns its former local URI (if any) for disk cleanup.
   */
  removeReceipt(receiptId: Uuid): { readonly removedLocalUri: string | null } {
    return this.db.driver.withImmediateTransaction(() => {
      const existing = this.receiptRepo.getById(this.ledgerId, receiptId);
      if (!existing) {
        return { removedLocalUri: null };
      }
      const removedLocalUri = existing.localUri;
      this.receiptRepo.softDelete(this.ledgerId, receiptId);
      return { removedLocalUri };
    });
  }

  /**
   * Soft-deletes any active receipts linked to a transaction and returns their former local URIs.
   */
  detachReceiptsForTransaction(transactionId: Uuid): readonly string[] {
    return this.receiptRepo.softDeleteByTransactionId(this.ledgerId, transactionId);
  }

  listLocalReceiptUris(): readonly string[] {
    const rows = this.db.driver.getAll<{ local_uri: string }>(
      'SELECT local_uri FROM receipts WHERE local_uri IS NOT NULL;',
    );
    return rows.map((r) => r.local_uri);
  }

  getRevisions(transactionId: Uuid): TransactionRevisionRecord[] {
    return this.transactionRepo.listRevisions(this.ledgerId, transactionId);
  }

  setMonthlyOverallBudget(overallLimitMinor: bigint | null): BudgetRecord {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const todayIso = formatUtcDateToIso(this.nowMs());
    const startsOn = `${todayIso.slice(0, 7)}-01`;
    return this.budgetRepo.setMonthlyOverallLimit({
      ledgerId: this.ledgerId,
      currency: ledger.reportingCurrency,
      overallLimitMinor,
      startsOn,
    });
  }

  upsertCategoryBudget(categoryId: Uuid, amountMinor: bigint): BudgetItemRecord {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const todayIso = formatUtcDateToIso(this.nowMs());
    const startsOn = `${todayIso.slice(0, 7)}-01`;
    return this.budgetRepo.upsertCategoryBudget({
      ledgerId: this.ledgerId,
      currency: ledger.reportingCurrency,
      categoryId,
      amountMinor,
      startsOn,
    });
  }

  removeCategoryBudget(budgetItemId: Uuid): void {
    this.budgetRepo.removeCategoryBudget(this.ledgerId, budgetItemId);
  }

  createSavingsGoal(params: {
    readonly name: string;
    readonly targetAmountMinor: bigint;
    readonly currency?: CurrencyCode;
    readonly targetDate?: string | null;
    readonly startingAmountMinor?: bigint;
    readonly icon?: string | null;
    readonly color?: string | null;
    readonly notes?: string | null;
  }): SavingsGoalRecord {
    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    return this.savingsGoalRepo.create({
      ledgerId: this.ledgerId,
      name: params.name,
      targetAmountMinor: params.targetAmountMinor,
      currency: params.currency ?? ledger.reportingCurrency,
      targetDate: params.targetDate ?? null,
      startingAmountMinor: params.startingAmountMinor ?? 0n,
      icon: params.icon ?? 'target',
      color: params.color ?? 'chart.emerald',
      notes: params.notes ?? null,
    });
  }

  updateSavingsGoal(goalId: Uuid, patch: UpdateSavingsGoalPatch): SavingsGoalRecord {
    return this.savingsGoalRepo.update(this.ledgerId, goalId, patch);
  }

  deleteSavingsGoal(goalId: Uuid): void {
    this.savingsGoalRepo.deleteGoal(this.ledgerId, goalId);
  }

  addGoalContribution(params: {
    readonly goalId: Uuid;
    readonly amountMinor: bigint;
    readonly contributedOn?: string;
    readonly note?: string | null;
  }): GoalContributionRecord {
    return this.savingsGoalRepo.addContribution({
      ledgerId: this.ledgerId,
      goalId: params.goalId,
      amountMinor: params.amountMinor,
      contributedOn: params.contributedOn ?? formatUtcDateToIso(this.nowMs()),
      note: params.note ?? null,
    });
  }

  deleteGoalContribution(contributionId: Uuid): void {
    this.savingsGoalRepo.deleteContribution(this.ledgerId, contributionId);
  }

  getPreferences(): LocalDevicePreferences {
    const rows = this.db.driver.getAll<{ key: string; value: string }>(
      `SELECT key, value FROM device_prefs
       WHERE key IN ('privacy.hide_amounts_default', 'backup.last_exported_at', 'backup.last_file_name');`,
    );
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(r.key, r.value);
    }
    return Object.freeze({
      privacyHideAmountsDefault: map.get('privacy.hide_amounts_default') === '1',
      lastBackupAt: map.get('backup.last_exported_at') ?? null,
      lastBackupFileName: map.get('backup.last_file_name') ?? null,
    });
  }

  setPrivacyHideAmountsDefault(hideByDefault: boolean): LocalDevicePreferences {
    this.db.driver.run('INSERT OR REPLACE INTO device_prefs (key, value) VALUES (?, ?);', [
      'privacy.hide_amounts_default',
      hideByDefault ? '1' : '0',
    ]);
    return this.getPreferences();
  }

  recordBackupMetadata(createdAtIso: string, fileName: string): LocalDevicePreferences {
    this.db.driver.withImmediateTransaction(() => {
      this.db.driver.run('INSERT OR REPLACE INTO device_prefs (key, value) VALUES (?, ?);', [
        'backup.last_exported_at',
        createdAtIso,
      ]);
      this.db.driver.run('INSERT OR REPLACE INTO device_prefs (key, value) VALUES (?, ?);', [
        'backup.last_file_name',
        fileName,
      ]);
    });
    return this.getPreferences();
  }

  updateLedgerPreferences(patch: {
    readonly name?: string;
    readonly reportingCurrency?: CurrencyCode;
    readonly monthStartDay?: number;
  }): LedgerRecord {
    return this.ledgerRepo.update(this.ledgerId, patch);
  }

  createCategory(params: {
    readonly name: string;
    readonly kind: 'income' | 'expense';
    readonly icon?: string | null;
    readonly color?: string | null;
  }): CategoryRecord {
    return this.categoryRepo.create({
      ledgerId: this.ledgerId,
      name: params.name,
      kind: params.kind,
      icon: params.icon ?? 'circle',
      color: params.color ?? (params.kind === 'income' ? 'chart.emerald' : 'chart.azure'),
    });
  }

  updateCategory(
    categoryId: Uuid,
    patch: {
      readonly name?: string;
      readonly icon?: string | null;
      readonly color?: string | null;
    },
  ): CategoryRecord {
    return this.categoryRepo.update(this.ledgerId, categoryId, patch);
  }

  /**
   * Atomically clears all user accounts, transactions, budgets, and savings goals while keeping
   * the personal ledger and default categories intact. MUST ONLY be invoked inside the M4-A
   * `runWithDestructiveExportGate` after verified encrypted backup persistence.
   */
  wipeLocalLedgerData(): void {
    this.db.driver.withImmediateTransaction(() => {
      this.db.driver.run('DELETE FROM goal_contributions;');
      this.db.driver.run('DELETE FROM savings_goals;');
      this.db.driver.run('DELETE FROM budget_period_overrides;');
      this.db.driver.run('DELETE FROM budget_items;');
      this.db.driver.run('DELETE FROM budgets;');
      this.db.driver.run('DELETE FROM receipts;');
      this.db.driver.run('DELETE FROM transaction_tags;');
      this.db.driver.run('DELETE FROM transaction_revisions;');
      this.db.driver.run('DELETE FROM transaction_lines;');
      this.db.driver.run('DELETE FROM transactions;');
      this.db.driver.run('DELETE FROM account_balance_cache;');
      this.db.driver.run('DELETE FROM reservations;');
      this.db.driver.run('DELETE FROM accounts;');
      this.db.driver.run('DELETE FROM merchants;');
      this.db.driver.run('DELETE FROM tags;');
      this.db.driver.run('DELETE FROM sync_conflicts;');
      this.db.driver.run('DELETE FROM sync_outbox;');
      this.db.driver.run("DELETE FROM sync_state WHERE key = 'demo_data_loaded';");
    });
    this.categoryRepo.seedDefaults(this.ledgerId);
    this.ensureDefaultCashAccount();
    this.db.driver.run('DELETE FROM sync_outbox;');
  }

  /**
   * Explicit opt-in demo data seeder. NEVER invoked automatically on app launch.
   * Uses the real AccountRepository and TransactionRepository so every financial invariant,
   * revision snapshot, and outbox mutation is genuine SQLite state.
   */
  seedDemoData(): LedgerSnapshot {
    const existingDemo = this.db.driver.getFirst<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'demo_data_loaded';",
    );
    if (existingDemo?.value === '1') {
      return this.getSnapshot();
    }

    const ledger = this.ledgerRepo.getById(this.ledgerId)!;
    const categories = this.categoryRepo.listByLedger(this.ledgerId);
    const catBySlug = new Map<string, Uuid>();
    for (const c of categories) {
      if (c.slug) {
        catBySlug.set(c.slug, c.id);
      }
    }

    const todayIso = formatUtcDateToIso(this.nowMs());
    const monthStart = `${todayIso.slice(0, 7)}-01`;
    const clampToCurrentMonth = (daysAgo: number): string => {
      const shifted = shiftIsoDate(todayIso, -daysAgo);
      return shifted < monthStart ? monthStart : shifted;
    };

    this.db.driver.withImmediateTransaction(() => {
      // Replace the auto-seeded empty default Cash Wallet before loading the demo accounts.
      const preExistingAccounts = this.accountRepo.listByLedger(this.ledgerId, {
        includeArchived: true,
      });
      const preExistingTxs = this.transactionRepo.listByLedger(this.ledgerId, {
        includeDeleted: true,
      });
      if (
        preExistingAccounts.length === 1 &&
        preExistingTxs.length === 0 &&
        preExistingAccounts[0]?.kind === 'cash' &&
        preExistingAccounts[0]?.name === 'Cash Wallet'
      ) {
        this.db.driver.run('DELETE FROM accounts WHERE id = ?;', [preExistingAccounts[0].id]);
      }

      const meezan = this.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        institution: 'Meezan Bank',
        openingBalanceMinor: 245_000_00n,
        localDate: shiftIsoDate(monthStart, -5),
      });

      const jazzCash = this.createAccountWithOpeningBalance({
        name: 'JazzCash',
        kind: 'mobile_wallet',
        currency: 'PKR',
        institution: 'JazzCash',
        openingBalanceMinor: 18_500_00n,
        localDate: shiftIsoDate(monthStart, -5),
      });

      const cashWallet = this.createAccountWithOpeningBalance({
        name: 'Cash Wallet',
        kind: 'cash',
        currency: 'PKR',
        openingBalanceMinor: 14_200_00n,
        localDate: shiftIsoDate(monthStart, -5),
      });

      const usdSavings = this.createAccountWithOpeningBalance({
        name: 'USD Savings',
        kind: 'savings',
        currency: 'USD',
        institution: 'SadaPay / Wise',
        openingBalanceMinor: 350_00n,
        fxRateToReporting: '279.5',
        localDate: shiftIsoDate(monthStart, -5),
      });

      const hblVisa = this.createAccountWithOpeningBalance({
        name: 'HBL Visa',
        kind: 'credit_card',
        currency: 'PKR',
        institution: 'Habib Bank',
        creditLimitMinor: 150_000_00n,
        billingCycleDay: 5,
        paymentDueDay: 25,
        openingBalanceMinor: 0n,
        localDate: shiftIsoDate(monthStart, -5),
      });

      // Current-month income
      this.createCategorizedTransaction({
        type: 'income',
        accountId: meezan.id,
        categoryId: catBySlug.get('income.salary')!,
        amountMinorPositive: 215_000_00n,
        localDate: clampToCurrentMonth(9),
        description: 'Monthly salary',
        notes: 'Direct payroll deposit',
      });

      this.createCategorizedTransaction({
        type: 'income',
        accountId: meezan.id,
        categoryId: catBySlug.get('income.freelance')!,
        amountMinorPositive: 42_500_00n,
        localDate: clampToCurrentMonth(4),
        description: 'Design sprint retainer',
      });

      // Current-month expenses
      this.createCategorizedTransaction({
        type: 'expense',
        accountId: meezan.id,
        categoryId: catBySlug.get('expense.housing')!,
        amountMinorPositive: 55_000_00n,
        localDate: clampToCurrentMonth(8),
        description: 'Apartment rent',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: meezan.id,
        categoryId: catBySlug.get('expense.groceries')!,
        amountMinorPositive: 14_650_00n,
        localDate: clampToCurrentMonth(6),
        description: 'Imtiaz Super Market',
        notes: 'Weekly pantry and produce',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: jazzCash.id,
        categoryId: catBySlug.get('expense.utilities')!,
        amountMinorPositive: 11_480_00n,
        localDate: clampToCurrentMonth(5),
        description: 'LESCO electricity & fiber',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: cashWallet.id,
        categoryId: catBySlug.get('expense.transport')!,
        amountMinorPositive: 4_800_00n,
        localDate: clampToCurrentMonth(3),
        description: 'Fuel refill',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: meezan.id,
        categoryId: catBySlug.get('expense.shopping')!,
        amountMinorPositive: 9_200_00n,
        localDate: clampToCurrentMonth(3),
        description: 'Running shoes & gear',
      });

      // Refund on shopping — reduces net shopping expense rather than inflating income!
      this.createCategorizedTransaction({
        type: 'refund',
        accountId: meezan.id,
        categoryId: catBySlug.get('expense.shopping')!,
        amountMinorPositive: 2_200_00n,
        localDate: clampToCurrentMonth(2),
        description: 'Returned sizing item',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: jazzCash.id,
        categoryId: catBySlug.get('expense.dining')!,
        amountMinorPositive: 3_650_00n,
        localDate: clampToCurrentMonth(1),
        description: 'Dinner with family',
      });

      this.createCategorizedTransaction({
        type: 'expense',
        accountId: cashWallet.id,
        categoryId: catBySlug.get('expense.groceries')!,
        amountMinorPositive: 2_450_00n,
        localDate: todayIso,
        description: 'Fresh fruit & bakery',
      });

      // Same-currency transfer (PKR -> PKR): updates balances, EXCLUDED from income/expense
      this.createTransfer({
        fromAccountId: meezan.id,
        toAccountId: jazzCash.id,
        outAmountMinorPositive: 25_000_00n,
        localDate: clampToCurrentMonth(2),
        description: 'Top up JazzCash wallet',
      });

      // Cross-currency transfer (PKR -> USD): implied FX rate, EXCLUDED from income/expense
      this.createTransfer({
        fromAccountId: meezan.id,
        toAccountId: usdSavings.id,
        outAmountMinorPositive: 27_950_00n,
        inAmountMinorPositive: 100_00n,
        localDate: clampToCurrentMonth(1),
        description: 'Monthly USD reserve transfer',
      });

      // Credit card spend (expense increases card liability owed; reduces net worth immediately)
      this.createCategorizedTransaction({
        type: 'expense',
        accountId: hblVisa.id,
        categoryId: catBySlug.get('expense.shopping')!,
        amountMinorPositive: 24_500_00n,
        localDate: clampToCurrentMonth(4),
        description: 'Laptop accessories',
        notes: 'Charged on HBL Visa',
      });

      // Credit card partial payoff (internal Transfer: reduces bank & reduces card debt, NEVER double-counted as expense)
      this.createTransfer({
        fromAccountId: meezan.id,
        toAccountId: hblVisa.id,
        outAmountMinorPositive: 10_000_00n,
        localDate: clampToCurrentMonth(1),
        description: 'HBL Visa card payment',
      });

      // Demo monthly & category budgets (zero impact on transactions/cash flow)
      this.setMonthlyOverallBudget(140_000_00n);
      this.upsertCategoryBudget(catBySlug.get('expense.housing')!, 55_000_00n);
      this.upsertCategoryBudget(catBySlug.get('expense.shopping')!, 25_000_00n);
      this.upsertCategoryBudget(catBySlug.get('expense.groceries')!, 20_000_00n);
      this.upsertCategoryBudget(catBySlug.get('expense.utilities')!, 15_000_00n);

      // Demo savings goals & contributions (strictly isolated from consumption expenses)
      const emergencyFund = this.createSavingsGoal({
        name: 'Emergency fund',
        targetAmountMinor: 500_000_00n,
        currency: 'PKR',
        targetDate: '2027-06-30',
        color: 'chart.emerald',
        notes: 'Six months of core household expenses',
      });
      this.addGoalContribution({
        goalId: emergencyFund.id,
        amountMinor: 80_000_00n,
        contributedOn: shiftIsoDate(monthStart, -35),
        note: 'Initial reserve transfer',
      });
      this.addGoalContribution({
        goalId: emergencyFund.id,
        amountMinor: 55_000_00n,
        contributedOn: shiftIsoDate(monthStart, -12),
        note: 'November savings allocation',
      });
      this.addGoalContribution({
        goalId: emergencyFund.id,
        amountMinor: 40_000_00n,
        contributedOn: clampToCurrentMonth(3),
        note: 'December payroll allocation',
      });

      const laptopGoal = this.createSavingsGoal({
        name: 'Workstation upgrade',
        targetAmountMinor: 350_000_00n,
        currency: 'PKR',
        targetDate: '2027-03-31',
        color: 'chart.azure',
        notes: 'Dedicated freelance equipment fund',
      });
      this.addGoalContribution({
        goalId: laptopGoal.id,
        amountMinor: 75_000_00n,
        contributedOn: shiftIsoDate(monthStart, -20),
        note: 'Client milestone bonus',
      });
      this.addGoalContribution({
        goalId: laptopGoal.id,
        amountMinor: 45_000_00n,
        contributedOn: clampToCurrentMonth(2),
        note: 'Design sprint set-aside',
      });

      this.db.driver.run(
        "INSERT OR REPLACE INTO sync_state (key, value) VALUES ('demo_data_loaded', '1');",
      );
    });

    logger.info('runtime.local', 'demo_data_seeded', { ledgerId: ledger.id });
    return this.getSnapshot();
  }

  close(): void {
    this.db.close();
  }
}

export async function openLocalFinanceRuntime(
  options: OpenLocalFinanceRuntimeOptions,
): Promise<LocalFinanceRuntime> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const db = await openEncryptedDatabase({
    identity: options.identity ?? { mode: 'local' },
    driverFactory: options.driverFactory,
    keyStore: options.keyStore,
    fileInspector: options.fileInspector,
    randomBytes: options.randomBytes,
    requireSqlCipher: options.requireSqlCipher ?? true,
    nowMs,
  });

  const ctx = createRepositoryContext({
    driver: db.driver,
    randomBytes: options.randomBytes,
    actorUserId: db.descriptor.ownerTag,
    nowMs,
  });

  return new LocalFinanceRuntime(db, ctx, nowMs, (options.identity?.mode ?? 'local') === 'local');
}

export type { AccountKind, TransactionType };
