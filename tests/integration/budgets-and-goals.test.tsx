import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import {
  deriveSnapshotBudgetSummary,
  deriveSnapshotGoalsOverview,
  openLocalFinanceRuntime,
  type LocalFinanceRuntime,
} from '@/data/localRuntime';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { GoalDetailScreen } from '@/features/planning/GoalDetailScreen';
import { PlanningScreen } from '@/features/planning/PlanningScreen';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
let mockRouteParams: Record<string, string> = {};

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
  }),
  useLocalSearchParams: () => mockRouteParams,
}));

jest.mock('react-native-safe-area-context', () => {
  const actual = jest.requireActual('react-native-safe-area-context');
  return {
    ...actual,
    SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

const FIXED_NOW_MS = Date.parse('2026-12-11T10:00:00.000Z');

async function createTestRuntime(): Promise<{
  runtime: LocalFinanceRuntime;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m6-stage4-'));
  const keyRegistry = new Map<string, string>();
  const runtime = await openLocalFinanceRuntime({
    driverFactory: (dbFileName) =>
      new NodeSqliteTestDriver(dbFileName, {
        baseDir: dir,
        simulateSqlCipher: true,
        keyRegistry,
      }),
    keyStore: new InMemorySecureKeyStore(),
    fileInspector: new FsDatabaseFileInspector(dir),
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
    requireSqlCipher: true,
    nowMs: () => FIXED_NOW_MS,
  });

  return {
    runtime,
    cleanup: () => {
      try {
        runtime.close();
      } catch {
        // Ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('M6 Stage 4 — Budgets & Savings Goals backed by local SQLCipher SQLite', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockBack.mockClear();
    mockReplace.mockClear();
    mockRouteParams = {};
  });

  it('persists budgets and savings goals cleanly without distorting cash-flow expenses', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const bank = runtime.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 300_000_00n,
      });
      const wallet = runtime.createAccountWithOpeningBalance({
        name: 'JazzCash',
        kind: 'mobile_wallet',
        currency: 'PKR',
        openingBalanceMinor: 20_000_00n,
      });

      const snap0 = runtime.getSnapshot();
      const shoppingCat = snap0.categories.find((c) => c.slug === 'expense.shopping')!;
      const salaryCat = snap0.categories.find((c) => c.slug === 'income.salary')!;

      // Rejects assigning a category budget to an income category
      expect(() => runtime.upsertCategoryBudget(salaryCat.id, 10_000_00n)).toThrow();

      // Configure monthly overall budget (Rs 50,000) & Shopping category budget (Rs 20,000)
      runtime.setMonthlyOverallBudget(50_000_00n);
      runtime.upsertCategoryBudget(shoppingCat.id, 20_000_00n);

      // Spend Rs 28,000 on Shopping, receive Rs 3,000 refund (net Rs 25,000 -> over budget by Rs 5,000),
      // and execute a Rs 40,000 internal transfer (must be excluded from budget!)
      runtime.createCategorizedTransaction({
        type: 'expense',
        accountId: bank.id,
        categoryId: shoppingCat.id,
        amountMinorPositive: 28_000_00n,
        localDate: '2026-12-05',
        description: 'Winter gear',
      });
      runtime.createCategorizedTransaction({
        type: 'refund',
        accountId: bank.id,
        categoryId: shoppingCat.id,
        amountMinorPositive: 3_000_00n,
        localDate: '2026-12-06',
        description: 'Returned jacket',
      });
      runtime.createTransfer({
        fromAccountId: bank.id,
        toAccountId: wallet.id,
        outAmountMinorPositive: 40_000_00n,
        localDate: '2026-12-07',
        description: 'Top up wallet',
      });

      // Create a savings goal and contribute Rs 100,000 -> MUST NOT inflate monthly spending!
      const goal = runtime.createSavingsGoal({
        name: 'House reserve',
        targetAmountMinor: 500_000_00n,
        currency: 'PKR',
        targetDate: '2027-12-31',
      });
      runtime.addGoalContribution({
        goalId: goal.id,
        amountMinor: 100_000_00n,
        contributedOn: '2026-12-08',
        note: 'Initial allocation',
      });

      // Over-withdrawal blocked
      expect(() =>
        runtime.addGoalContribution({
          goalId: goal.id,
          amountMinor: -120_000_00n,
          contributedOn: '2026-12-09',
        }),
      ).toThrow(/Withdrawal cannot exceed/);

      // Valid partial withdrawal Rs 15,000
      runtime.addGoalContribution({
        goalId: goal.id,
        amountMinor: -15_000_00n,
        contributedOn: '2026-12-09',
        note: 'Rebalanced',
      });

      const snap = runtime.getSnapshot();
      const budget = deriveSnapshotBudgetSummary(snap, '2026-12');
      const goals = deriveSnapshotGoalsOverview(snap);

      // Budget reflects exact Rs 25,000 net spend (neither transfer nor goal contribution counted!)
      expect(snap.thisMonthCashFlow.totalExpense.amountMinor).toBe(25_000_00n);
      expect(budget.totalSpent.amountMinor).toBe(25_000_00n);
      expect(budget.overallStatus).toBe('on_track');
      expect(budget.excludedTransferCount).toBe(1);
      expect(budget.categories[0]!.spent.amountMinor).toBe(25_000_00n);
      expect(budget.categories[0]!.overBudgetAmount.amountMinor).toBe(5_000_00n);
      expect(budget.categories[0]!.status).toBe('over_budget');

      // Goal progress = Rs 85,000 / Rs 500,000 (17%) with 2 persisted contributions
      expect(goals.goals).toHaveLength(1);
      expect(goals.goals[0]!.savedAmount.amountMinor).toBe(85_000_00n);
      expect(goals.goals[0]!.remainingAmount.amountMinor).toBe(415_000_00n);
      expect(goals.goals[0]!.progressPercent).toBe(17n);
      expect(goals.goals[0]!.contributionCount).toBe(2);
    } finally {
      cleanup();
    }
  });

  it('renders genuine empty states and allows setting monthly and category budgets from PlanningScreen', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const screen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <PlanningScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Plan your monthly spending')).toBeTruthy();
      });

      // Set monthly overall budget through inline UI editor
      await fireEvent.press(screen.getByText('Set monthly limit'));
      await fireEvent.changeText(screen.getByLabelText('Monthly overall budget limit'), '120000');
      await fireEvent.press(screen.getByText('Save limit'));

      await waitFor(() => {
        expect(screen.getByText(/of Rs 120,000/)).toBeTruthy();
      });

      // Switch to Goals tab -> genuine empty state
      await fireEvent.press(screen.getByText('Goals'));
      await waitFor(() => {
        expect(screen.getByText('Save toward a milestone')).toBeTruthy();
      });
    } finally {
      cleanup();
    }
  });

  it('renders overspending indicators and demo goals on PlanningScreen', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      runtime.seedDemoData();

      const planScreen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <PlanningScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(planScreen.getByText('December spending budget')).toBeTruthy();
        expect(planScreen.getByText('1 over budget')).toBeTruthy();
        expect(planScreen.getByText('Over by Rs 6,500')).toBeTruthy();
      });

      // Switch to Goals tab and verify demo goals
      await fireEvent.press(planScreen.getByText('Goals'));
      await waitFor(() => {
        expect(planScreen.getByText('Emergency fund')).toBeTruthy();
        expect(planScreen.getByText('Workstation upgrade')).toBeTruthy();
      });
    } finally {
      cleanup();
    }
  });

  it('records a live goal contribution through GoalDetailScreen without distorting monthly expenses', async () => {
    const { runtime, cleanup } = await createTestRuntime();
    try {
      const seeded = runtime.seedDemoData();
      const emergencyGoal = seeded.savingsGoals.find((g) => g.name === 'Emergency fund')!;

      mockRouteParams = { id: emergencyGoal.id, action: 'contribute' };
      const detailScreen = await render(
        <FinanceProvider runtimeFactory={async () => runtime}>
          <GoalDetailScreen />
        </FinanceProvider>,
      );

      await waitFor(() => {
        expect(detailScreen.getByText('Add funds to goal')).toBeTruthy();
      });

      await fireEvent.changeText(detailScreen.getByLabelText('Contribution amount'), '25000');
      await fireEvent.changeText(
        detailScreen.getByLabelText('Contribution note'),
        'Year-end bonus',
      );
      await fireEvent.press(detailScreen.getByText('Record deposit'));

      await waitFor(() => {
        expect(detailScreen.getByText('Year-end bonus')).toBeTruthy();
        expect(detailScreen.getByText('40%')).toBeTruthy(); // 200,000 / 500,000
      });

      // Confirm monthly expenses were completely untouched by the Rs 25,000 goal deposit!
      expect(runtime.getSnapshot().thisMonthCashFlow.totalExpense.amountMinor).toBe(123_530_00n);
    } finally {
      cleanup();
    }
  });
});
