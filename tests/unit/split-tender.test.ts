import * as fc from 'fast-check';

import { createIdentityFxRate } from '@/core/currency';
import { uuidv5, type Uuid } from '@/core/ids';
import { deriveMonthlyBudgetSummary } from '@/domain/planning';
import {
  buildCategorizedTransaction,
  buildTransferTransaction,
  computeEvenSplitLegAmounts,
  computeFillRemainingForLeg,
  deriveAccountBalances,
  deriveCashFlowSummary,
  deriveCreditCardSummary,
  derivePeriodAnalytics,
  evaluateSplitTenderLegs,
  summarizeTransactionLegs,
  TransactionInvariantError,
  type AccountRef,
  type CategoryRef,
  type TransactionValidationContext,
} from '@/domain/transactions';
import { createMoney } from '@/core/money';

const NS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8' as Uuid;
const uid = (label: string): Uuid => uuidv5(NS, label);

const LEDGER_ID = uid('ledger:split-unit');
const CASH_ID = uid('acc:cash');
const BANK_ID = uid('acc:meezan');
const CARD_ID = uid('acc:hbl-visa');
const WALLET_ID = uid('acc:jazzcash');
const DINING_CAT_ID = uid('cat:dining');
const SALARY_CAT_ID = uid('cat:salary');

const accounts: readonly AccountRef[] = [
  { id: CASH_ID, ledgerId: LEDGER_ID, kind: 'cash', currency: 'PKR' },
  { id: BANK_ID, ledgerId: LEDGER_ID, kind: 'bank', currency: 'PKR' },
  { id: CARD_ID, ledgerId: LEDGER_ID, kind: 'credit_card', currency: 'PKR' },
  { id: WALLET_ID, ledgerId: LEDGER_ID, kind: 'mobile_wallet', currency: 'PKR' },
];

const categories: readonly CategoryRef[] = [
  { id: DINING_CAT_ID, ledgerId: LEDGER_ID, kind: 'expense' },
  { id: SALARY_CAT_ID, ledgerId: LEDGER_ID, kind: 'income' },
];

const ctx: TransactionValidationContext = {
  accountsById: new Map(accounts.map((a) => [a.id, a])),
  categoriesById: new Map(categories.map((c) => [c.id, c])),
};

const PKR_IDENTITY = createIdentityFxRate('PKR', '2026-12-12');

describe('M6 Stage 8 — Split-Tender Domain Logic', () => {
  describe('evaluateSplitTenderLegs & pure bigint helpers', () => {
    it('evaluates balanced, under-allocated, over-allocated, and duplicate-account states exactly', () => {
      const balanced = evaluateSplitTenderLegs(1_000_000n, [
        { accountId: CASH_ID, amountMinor: 250_000n },
        { accountId: BANK_ID, amountMinor: 450_000n },
        { accountId: CARD_ID, amountMinor: 300_000n },
      ]);
      expect(balanced.isValid).toBe(true);
      expect(balanced.isBalanced).toBe(true);
      expect(balanced.remainingMinor).toBe(0n);
      expect(balanced.overAllocatedMinor).toBe(0n);
      expect(balanced.allocatedMinor).toBe(1_000_000n);

      const under = evaluateSplitTenderLegs(1_000_000n, [
        { accountId: CASH_ID, amountMinor: 400_000n },
        { accountId: BANK_ID, amountMinor: 350_000n },
      ]);
      expect(under.isValid).toBe(false);
      expect(under.remainingMinor).toBe(250_000n);
      expect(under.overAllocatedMinor).toBe(0n);

      const over = evaluateSplitTenderLegs(500_000n, [
        { accountId: CASH_ID, amountMinor: 300_000n },
        { accountId: BANK_ID, amountMinor: 350_000n },
      ]);
      expect(over.isValid).toBe(false);
      expect(over.remainingMinor).toBe(-150_000n);
      expect(over.overAllocatedMinor).toBe(150_000n);

      const dup = evaluateSplitTenderLegs(500_000n, [
        { accountId: CASH_ID, amountMinor: 250_000n },
        { accountId: CASH_ID, amountMinor: 250_000n },
      ]);
      expect(dup.isValid).toBe(false);
      expect(dup.hasDuplicateAccount).toBe(true);
    });

    it('splits evenly with exact largest-remainder conservation and computes exact leg remainder', () => {
      const portions = computeEvenSplitLegAmounts(10_000n, 3);
      expect(portions).toEqual([3334n, 3333n, 3333n]);
      expect(portions.reduce((a, b) => a + b, 0n)).toBe(10_000n);

      const rest = computeFillRemainingForLeg(
        1_250_000n,
        [
          { accountId: CASH_ID, amountMinor: 250_000n },
          { accountId: BANK_ID, amountMinor: 500_000n },
          { accountId: CARD_ID, amountMinor: null },
        ],
        2,
      );
      expect(rest).toBe(500_000n);
    });
  });

  describe('multi-account expense, credit card liability, single-counted budgets & analytics', () => {
    it('posts 3-leg split expense across cash + bank + credit card with single-counted budget & analytics', () => {
      const splitExpense = buildCategorizedTransaction(
        {
          id: uid('tx:split-dinner'),
          ledgerId: LEDGER_ID,
          type: 'expense',
          occurredAt: '2026-12-12T10:00:00.000Z',
          localDate: '2026-12-12',
          timezone: 'Asia/Karachi',
          accountId: CASH_ID,
          fxRate: PKR_IDENTITY,
          description: 'Team dinner',
          lines: [
            {
              id: uid('line:1'),
              accountId: CASH_ID,
              categoryId: DINING_CAT_ID,
              amountMinor: -250_000n,
            },
            {
              id: uid('line:2'),
              accountId: BANK_ID,
              categoryId: DINING_CAT_ID,
              amountMinor: -450_000n,
            },
            {
              id: uid('line:3'),
              accountId: CARD_ID,
              categoryId: DINING_CAT_ID,
              amountMinor: -300_000n,
            },
          ],
        },
        ctx,
      );

      expect(splitExpense.lines).toHaveLength(3);
      expect(splitExpense.lines.every((l) => l.role === 'split')).toBe(true);

      const legSummary = summarizeTransactionLegs(splitExpense.lines);
      expect(legSummary.isMultiAccount).toBe(true);
      expect(legSummary.distinctAccountIds).toEqual([CASH_ID, BANK_ID, CARD_ID]);
      expect(legSummary.totalNativeMinor).toBe(-1_000_000n);

      // Account balances & credit card liability
      const balances = deriveAccountBalances(accounts, [splitExpense]);
      expect(balances.get(CASH_ID)!.totalBalance.amountMinor).toBe(-250_000n);
      expect(balances.get(BANK_ID)!.totalBalance.amountMinor).toBe(-450_000n);
      expect(balances.get(CARD_ID)!.totalBalance.amountMinor).toBe(-300_000n);

      const cardSummary = deriveCreditCardSummary(balances.get(CARD_ID)!.totalBalance, 15_000_000n);
      expect(cardSummary.amountOwed.amountMinor).toBe(300_000n);
      expect(cardSummary.availableCredit?.amountMinor).toBe(14_700_000n);

      // Cash flow & budgets count the expense ONCE (never 3x!)
      const cashFlow = deriveCashFlowSummary([splitExpense], 'PKR');
      expect(cashFlow.totalExpense.amountMinor).toBe(1_000_000n);
      expect(cashFlow.expenseByCategory.get(DINING_CAT_ID)!.amountMinor).toBe(1_000_000n);

      const budgetSummary = deriveMonthlyBudgetSummary({
        monthKey: '2026-12',
        reportingCurrency: 'PKR',
        overallLimitMinor: 5_000_000n,
        items: [
          {
            id: uid('bi:dining'),
            categoryId: DINING_CAT_ID,
            amountMinor: 2_000_000n,
          },
        ],
        transactions: [splitExpense],
      });
      expect(budgetSummary.totalSpent.amountMinor).toBe(1_000_000n);
      expect(budgetSummary.categories[0]!.spent.amountMinor).toBe(1_000_000n);
      expect(budgetSummary.categories[0]!.remaining.amountMinor).toBe(1_000_000n);

      // Analytics counts 1 transaction, not 3
      const analytics = derivePeriodAnalytics({
        period: { kind: 'month', monthKey: '2026-12' },
        currentMonthKey: '2026-12',
        reportingCurrency: 'PKR',
        transactions: [splitExpense],
        accounts: accounts.map((a) => ({
          accountId: a.id,
          kind: a.kind,
          currency: a.currency,
          includeInNetWorth: true,
          archived: false,
          nativeBalance: balances.get(a.id)!.totalBalance,
          reportingBalance: balances.get(a.id)!.totalBalance,
        })),
      });
      expect(analytics.activeCashFlowTxCount).toBe(1);
      expect(analytics.cashFlow.totalExpense.amountMinor).toBe(1_000_000n);
      expect(analytics.expenseCategories[0]!.transactionCount).toBe(1);
    });

    it('supports multi-account split income and keeps refunds single-account & transfers excluded', () => {
      const splitIncome = buildCategorizedTransaction(
        {
          id: uid('tx:split-salary'),
          ledgerId: LEDGER_ID,
          type: 'income',
          occurredAt: '2026-12-12T11:00:00.000Z',
          localDate: '2026-12-12',
          timezone: 'Asia/Karachi',
          accountId: BANK_ID,
          fxRate: PKR_IDENTITY,
          description: 'Split payout',
          lines: [
            {
              id: uid('line:inc1'),
              accountId: BANK_ID,
              categoryId: SALARY_CAT_ID,
              amountMinor: 8_000_000n,
            },
            {
              id: uid('line:inc2'),
              accountId: WALLET_ID,
              categoryId: SALARY_CAT_ID,
              amountMinor: 2_000_000n,
            },
          ],
        },
        ctx,
      );

      const transfer = buildTransferTransaction(
        {
          id: uid('tx:transfer'),
          ledgerId: LEDGER_ID,
          occurredAt: '2026-12-12T12:00:00.000Z',
          localDate: '2026-12-12',
          timezone: 'Asia/Karachi',
          outLineId: uid('line:t-out'),
          inLineId: uid('line:t-in'),
          fromAccountId: BANK_ID,
          toAccountId: CASH_ID,
          outAmount: createMoney(1_000_000n, 'PKR'),
          inAmount: createMoney(1_000_000n, 'PKR'),
          outFxRate: PKR_IDENTITY,
          inFxRate: PKR_IDENTITY,
        },
        ctx,
      );

      const flow = deriveCashFlowSummary([splitIncome, transfer], 'PKR');
      expect(flow.totalIncome.amountMinor).toBe(10_000_000n);
      expect(flow.totalExpense.amountMinor).toBe(0n);
      expect(flow.excludedTransferCount).toBe(1);

      // Refund still enforces single-account invariant
      expect(() =>
        buildCategorizedTransaction(
          {
            id: uid('tx:mixed-refund'),
            ledgerId: LEDGER_ID,
            type: 'refund',
            occurredAt: '2026-12-12T13:00:00.000Z',
            localDate: '2026-12-12',
            timezone: 'Asia/Karachi',
            accountId: CASH_ID,
            fxRate: PKR_IDENTITY,
            lines: [
              {
                id: uid('line:r1'),
                accountId: CASH_ID,
                categoryId: DINING_CAT_ID,
                amountMinor: 10_000n,
              },
              {
                id: uid('line:r2'),
                accountId: BANK_ID,
                categoryId: DINING_CAT_ID,
                amountMinor: 10_000n,
              },
            ],
          },
          ctx,
        ),
      ).toThrow(TransactionInvariantError);
    });

    it('property: arbitrary 2-4 leg split expenses conserve exact total across balances and cash flow', () => {
      fc.assert(
        fc.property(
          fc.array(fc.bigInt({ min: 1n, max: 5_000_000n }), { minLength: 2, maxLength: 4 }),
          (legAmounts) => {
            const total = legAmounts.reduce((a, b) => a + b, 0n);
            const accSlice = accounts.slice(0, legAmounts.length);
            const tx = buildCategorizedTransaction(
              {
                id: uid(`tx:prop:${total.toString()}:${legAmounts.length}`),
                ledgerId: LEDGER_ID,
                type: 'expense',
                occurredAt: '2026-12-12T10:00:00.000Z',
                localDate: '2026-12-12',
                timezone: 'Asia/Karachi',
                accountId: accSlice[0]!.id,
                fxRate: PKR_IDENTITY,
                lines: legAmounts.map((amt, i) => ({
                  id: uid(`line:prop:${i}:${amt.toString()}`),
                  accountId: accSlice[i]!.id,
                  categoryId: DINING_CAT_ID,
                  amountMinor: -amt,
                })),
              },
              ctx,
            );

            const balances = deriveAccountBalances(accounts, [tx]);
            let netDelta = 0n;
            for (const bal of balances.values()) {
              netDelta += bal.totalBalance.amountMinor;
            }
            const flow = deriveCashFlowSummary([tx], 'PKR');
            expect(-netDelta).toBe(total);
            expect(flow.totalExpense.amountMinor).toBe(total);
          },
        ),
        { numRuns: 40 },
      );
    });
  });
});
