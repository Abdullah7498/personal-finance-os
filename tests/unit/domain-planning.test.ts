import { createIdentityFxRate } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { createMoney } from '@/core/money';
import {
  deriveMonthlyBudgetSummary,
  deriveSavingsGoalProgress,
  deriveSavingsGoalsOverview,
  type GoalContributionInput,
  type SavingsGoalInput,
} from '@/domain/planning';
import {
  buildCategorizedTransaction,
  buildTransferTransaction,
  type AccountRef,
  type CategoryRef,
} from '@/domain/transactions';

const LEDGER_ID = '01956666-0000-7000-8000-000000000001' as Uuid;
const BANK_ID = '01956666-0000-7000-8000-000000000010' as Uuid;
const WALLET_ID = '01956666-0000-7000-8000-000000000011' as Uuid;

const CAT_GROCERIES = '01956666-0000-7000-8000-000000000101' as Uuid;
const CAT_SHOPPING = '01956666-0000-7000-8000-000000000102' as Uuid;
const CAT_DINING = '01956666-0000-7000-8000-000000000103' as Uuid;
const CAT_TRANSPORT = '01956666-0000-7000-8000-000000000104' as Uuid;

const ITEM_GROCERIES = '01956666-0000-7000-8000-000000000201' as Uuid;
const ITEM_SHOPPING = '01956666-0000-7000-8000-000000000202' as Uuid;
const ITEM_DINING = '01956666-0000-7000-8000-000000000203' as Uuid;

const CTX = {
  ledgerId: LEDGER_ID,
  reportingCurrency: 'PKR' as const,
  accountsById: new Map<Uuid, AccountRef>([
    [BANK_ID, { id: BANK_ID, ledgerId: LEDGER_ID, kind: 'bank', currency: 'PKR' }],
    [WALLET_ID, { id: WALLET_ID, ledgerId: LEDGER_ID, kind: 'mobile_wallet', currency: 'PKR' }],
  ]),
  categoriesById: new Map<Uuid, CategoryRef>([
    [CAT_GROCERIES, { id: CAT_GROCERIES, ledgerId: LEDGER_ID, kind: 'expense' }],
    [CAT_SHOPPING, { id: CAT_SHOPPING, ledgerId: LEDGER_ID, kind: 'expense' }],
    [CAT_DINING, { id: CAT_DINING, ledgerId: LEDGER_ID, kind: 'expense' }],
    [CAT_TRANSPORT, { id: CAT_TRANSPORT, ledgerId: LEDGER_ID, kind: 'expense' }],
  ]),
};

function makeId(n: number): Uuid {
  return `01956666-0000-7000-8000-${String(n).padStart(12, '0')}` as Uuid;
}

describe('Domain pure bigint budgets & savings goals', () => {
  it('computes monthly overall and category budget status, overspending, refund offsets, and transfer exclusion', () => {
    const rate = createIdentityFxRate('PKR', '2026-12-05');

    // Groceries: Rs 17,000 / Rs 20,000 -> 85% (warning)
    const groceriesTx = buildCategorizedTransaction(
      {
        id: makeId(1),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-05T10:00:00Z',
        localDate: '2026-12-05',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: rate,
        lines: [{ id: makeId(101), categoryId: CAT_GROCERIES, amountMinor: -17_000_00n }],
      },
      CTX,
    );

    // Shopping: Rs 30,000 spend - Rs 4,000 refund = Rs 26,000 net / Rs 25,000 limit -> over_budget by Rs 1,000 (104%)
    const shoppingTx = buildCategorizedTransaction(
      {
        id: makeId(2),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-06T10:00:00Z',
        localDate: '2026-12-06',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: rate,
        lines: [{ id: makeId(102), categoryId: CAT_SHOPPING, amountMinor: -30_000_00n }],
      },
      CTX,
    );
    const shoppingRefund = buildCategorizedTransaction(
      {
        id: makeId(3),
        ledgerId: LEDGER_ID,
        type: 'refund',
        occurredAt: '2026-12-07T10:00:00Z',
        localDate: '2026-12-07',
        timezone: 'Asia/Karachi',
        accountId: BANK_ID,
        fxRate: rate,
        lines: [{ id: makeId(103), categoryId: CAT_SHOPPING, amountMinor: 4_000_00n }],
      },
      CTX,
    );

    // Dining: Rs 3,000 / Rs 10,000 -> 30% (on_track)
    const diningTx = buildCategorizedTransaction(
      {
        id: makeId(4),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-08T10:00:00Z',
        localDate: '2026-12-08',
        timezone: 'Asia/Karachi',
        accountId: WALLET_ID,
        fxRate: rate,
        lines: [{ id: makeId(104), categoryId: CAT_DINING, amountMinor: -3_000_00n }],
      },
      CTX,
    );

    // Unbudgeted Transport: Rs 5,000
    const transportTx = buildCategorizedTransaction(
      {
        id: makeId(5),
        ledgerId: LEDGER_ID,
        type: 'expense',
        occurredAt: '2026-12-08T11:00:00Z',
        localDate: '2026-12-08',
        timezone: 'Asia/Karachi',
        accountId: WALLET_ID,
        fxRate: rate,
        lines: [{ id: makeId(105), categoryId: CAT_TRANSPORT, amountMinor: -5_000_00n }],
      },
      CTX,
    );

    // Internal transfer Rs 50,000 MUST NOT inflate budget spent
    const transferTx = buildTransferTransaction(
      {
        id: makeId(6),
        ledgerId: LEDGER_ID,
        occurredAt: '2026-12-09T10:00:00Z',
        localDate: '2026-12-09',
        timezone: 'Asia/Karachi',
        fromAccountId: BANK_ID,
        toAccountId: WALLET_ID,
        outLineId: makeId(106),
        inLineId: makeId(107),
        outAmount: createMoney(50_000_00n, 'PKR'),
        inAmount: createMoney(50_000_00n, 'PKR'),
        outFxRate: rate,
        inFxRate: rate,
      },
      CTX,
    );

    const summary = deriveMonthlyBudgetSummary({
      monthKey: '2026-12',
      reportingCurrency: 'PKR',
      overallLimitMinor: 50_000_00n,
      items: [
        { id: ITEM_DINING, categoryId: CAT_DINING, amountMinor: 10_000_00n },
        { id: ITEM_GROCERIES, categoryId: CAT_GROCERIES, amountMinor: 20_000_00n },
        { id: ITEM_SHOPPING, categoryId: CAT_SHOPPING, amountMinor: 25_000_00n },
      ],
      transactions: [groceriesTx, shoppingTx, shoppingRefund, diningTx, transportTx, transferTx],
    });

    // Total net spend = 17,000 + 26,000 + 3,000 + 5,000 = 51,000 (> 50,000 overall limit!)
    expect(summary.totalSpent.amountMinor).toBe(51_000_00n);
    expect(summary.overallStatus).toBe('over_budget');
    expect(summary.overallOverBudgetAmount.amountMinor).toBe(1_000_00n);
    expect(summary.overallRemaining?.amountMinor).toBe(-1_000_00n);
    expect(summary.overallUsedPercent).toBe(102n);
    expect(summary.excludedTransferCount).toBe(1);
    expect(summary.overBudgetCategoryCount).toBe(1);
    expect(summary.warningCategoryCount).toBe(1);

    // Categories sorted by urgency: Shopping (over_budget) -> Groceries (warning) -> Dining (on_track)
    expect(summary.categories.map((c) => c.categoryId)).toEqual([
      CAT_SHOPPING,
      CAT_GROCERIES,
      CAT_DINING,
    ]);
    expect(summary.categories[0]!.spent.amountMinor).toBe(26_000_00n);
    expect(summary.categories[0]!.overBudgetAmount.amountMinor).toBe(1_000_00n);
    expect(summary.categories[0]!.status).toBe('over_budget');
    expect(summary.categories[1]!.status).toBe('warning');
    expect(summary.categories[1]!.usedPercent).toBe(85n);
    expect(summary.categories[2]!.status).toBe('on_track');

    // Unbudgeted spending tracked separately
    expect(summary.unbudgetedCategories).toHaveLength(1);
    expect(summary.unbudgetedCategories[0]!.categoryId).toBe(CAT_TRANSPORT);
    expect(summary.totalUnbudgetedSpend.amountMinor).toBe(5_000_00n);

    // Period override changes effective limit for that month without mutating base item
    const overridden = deriveMonthlyBudgetSummary({
      monthKey: '2026-12',
      reportingCurrency: 'PKR',
      overallLimitMinor: 60_000_00n,
      items: [{ id: ITEM_SHOPPING, categoryId: CAT_SHOPPING, amountMinor: 25_000_00n }],
      overrides: [
        { budgetItemId: ITEM_SHOPPING, periodStart: '2026-12-01', amountMinor: 35_000_00n },
      ],
      transactions: [shoppingTx, shoppingRefund],
    });
    expect(overridden.categories[0]!.limit.amountMinor).toBe(35_000_00n);
    expect(overridden.categories[0]!.status).toBe('on_track');
  });

  it('tracks savings goals progress, withdrawals, achieved status, and currency totals accurately', () => {
    const goalA: SavingsGoalInput = {
      id: makeId(301),
      name: 'Emergency fund',
      targetAmountMinor: 500_000_00n,
      currency: 'PKR',
      targetDate: '2027-06-30',
      tracking: 'contributions',
      linkedAccountId: null,
      startingAmountMinor: 50_000_00n,
      status: 'active',
      icon: 'target',
      color: 'chart.emerald',
      notes: null,
    };

    const goalB: SavingsGoalInput = {
      id: makeId(302),
      name: 'Travel USD',
      targetAmountMinor: 1_000_00n,
      currency: 'USD',
      targetDate: null,
      tracking: 'contributions',
      linkedAccountId: null,
      startingAmountMinor: 0n,
      status: 'active',
      icon: 'target',
      color: 'chart.azure',
      notes: null,
    };

    const contributions: GoalContributionInput[] = [
      {
        id: makeId(401),
        goalId: goalA.id,
        goalAmountMinor: 100_000_00n,
        contributedOn: '2026-11-15',
        note: 'Nov deposit',
        createdAt: 1000,
      },
      {
        id: makeId(402),
        goalId: goalA.id,
        goalAmountMinor: -25_000_00n,
        contributedOn: '2026-12-02',
        note: 'Car repair draw',
        createdAt: 2000,
      },
      {
        id: makeId(403),
        goalId: goalB.id,
        goalAmountMinor: 1_200_00n,
        contributedOn: '2026-12-05',
        note: 'Funded in full',
        createdAt: 3000,
      },
    ];

    const progressA = deriveSavingsGoalProgress(goalA, contributions);
    expect(progressA.savedAmount.amountMinor).toBe(125_000_00n); // 50k + 100k - 25k
    expect(progressA.remainingAmount.amountMinor).toBe(375_000_00n);
    expect(progressA.progressPercent).toBe(25n);
    expect(progressA.isAchieved).toBe(false);
    expect(progressA.contributions[0]!.id).toBe(makeId(402)); // sorted newest first

    const progressB = deriveSavingsGoalProgress(goalB, contributions);
    expect(progressB.savedAmount.amountMinor).toBe(1_200_00n);
    expect(progressB.remainingAmount.amountMinor).toBe(0n);
    expect(progressB.surplusAmount.amountMinor).toBe(200_00n);
    expect(progressB.progressPercent).toBe(120n);
    expect(progressB.isAchieved).toBe(true);

    const overview = deriveSavingsGoalsOverview([goalA, goalB], contributions);
    expect(overview.activeCount).toBe(1);
    expect(overview.achievedCount).toBe(1);
    expect(overview.totalsByCurrency).toHaveLength(2);
  });
});
