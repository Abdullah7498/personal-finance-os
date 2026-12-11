import * as fc from 'fast-check';

import {
  convertMoney,
  createFxRate,
  createFxSnapshot,
  createIdentityFxRate,
  verifyFxSnapshot,
} from '@/core/currency';
import { compareHlc, createHlc, receiveHlc, serializeHlc, tickHlc } from '@/core/hlc';
import {
  PFOS_NAMESPACE,
  createMonotonicUuidv7Generator,
  extractUuidV7TimestampMs,
  isUuidV5,
  isUuidV7,
  uuidv5,
  uuidv7,
  type Uuid,
} from '@/core/ids';
import {
  absBigInt,
  addMoney,
  allocateMinorUnits,
  createMoney,
  deserializeMoney,
  divideBigIntHalfEven,
  formatMoney,
  negateMoney,
  parseMoneyInput,
  serializeMoney,
} from '@/core/money';
import {
  buildCategorizedTransaction,
  buildTransferTransaction,
  deriveAccountBalances,
  deriveCashFlowSummary,
  type AccountRef,
  type CategoryRef,
  type TransactionValidationContext,
} from '@/domain/transactions';

const safeAmountArb = fc.bigInt({ min: -100_000_000_000n, max: 100_000_000_000n });
const nonZeroPosAmountArb = fc.bigInt({ min: 1n, max: 10_000_000_000n });

describe('Property-based financial core invariants (fast-check)', () => {
  it('money addition is commutative, associative, invertible, and lossless across JSON serialization', () => {
    fc.assert(
      fc.property(safeAmountArb, safeAmountArb, safeAmountArb, (a, b, c) => {
        const ma = createMoney(a, 'PKR');
        const mb = createMoney(b, 'PKR');
        const mc = createMoney(c, 'PKR');

        expect(addMoney(ma, mb)).toEqual(addMoney(mb, ma));
        expect(addMoney(addMoney(ma, mb), mc)).toEqual(addMoney(ma, addMoney(mb, mc)));
        expect(addMoney(ma, negateMoney(ma)).amountMinor).toBe(0n);
        expect(deserializeMoney(serializeMoney(ma))).toEqual(ma);

        const formatted = formatMoney(ma, {
          currencyDisplay: 'none',
          hideZeroMinor: false,
        });
        expect(parseMoneyInput(formatted, 'PKR')).toEqual(ma);
      }),
      { numRuns: 200 },
    );
  });

  it('largest-remainder allocation ALWAYS conserves the exact amount and preserves sign symmetry', () => {
    const weightsArb = fc
      .array(fc.bigInt({ min: 0n, max: 10_000n }), { minLength: 1, maxLength: 20 })
      .filter((ws) => ws.some((w) => w > 0n));

    fc.assert(
      fc.property(safeAmountArb, weightsArb, (amount, weights) => {
        const shares = allocateMinorUnits(amount, weights);
        expect(shares).toHaveLength(weights.length);

        const sum = shares.reduce((acc, s) => acc + s, 0n);
        expect(sum).toBe(amount);

        // Zero weights always get 0n, non-zero shares match sign of amount
        shares.forEach((share, idx) => {
          if (weights[idx] === 0n) {
            expect(share).toBe(0n);
          }
          if (amount > 0n) {
            expect(share).toBeGreaterThanOrEqual(0n);
          } else if (amount < 0n) {
            expect(share).toBeLessThanOrEqual(0n);
          }
        });

        // Sign symmetry: allocate(-x, w) === -allocate(x, w)
        const negShares = allocateMinorUnits(-amount, weights);
        expect(negShares).toEqual(shares.map((s) => (s === 0n ? 0n : -s)));

        // Every share stays within strictly < 1 minor unit of its exact rational proportion
        const totalWeight = weights.reduce((acc, w) => acc + w, 0n);
        shares.forEach((share, idx) => {
          const exactDiff = absBigInt(share * totalWeight - amount * weights[idx]!);
          expect(exactDiff).toBeLessThan(totalWeight);
        });
      }),
      { numRuns: 250 },
    );
  });

  it('banker rounding is symmetric, exact on multiples, and always rounds midpoints to even', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 100_000n }),
        (n, d) => {
          // Symmetry
          expect(divideBigIntHalfEven(-n, d)).toBe(-divideBigIntHalfEven(n, d));
          // Exact multiple
          expect(divideBigIntHalfEven(n * d, d)).toBe(n);
          // Midpoint (2k + 1) * d / (2 * d) = k + 0.5 -> always even
          const mid = divideBigIntHalfEven((2n * n + 1n) * d, 2n * d);
          expect(mid % 2n).toBe(0n);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('FX conversion preserves zero, sign, and verifies cleanly against immutable snapshots', () => {
    const rateStrArb = fc
      .tuple(fc.integer({ min: 1, max: 5000 }), fc.integer({ min: 0, max: 999_999 }))
      .map(([intPart, fracPart]) => `${intPart}.${String(fracPart).padStart(6, '0')}`);

    fc.assert(
      fc.property(
        fc.bigInt({ min: -10_000_000n, max: 10_000_000n }),
        rateStrArb,
        (minor, rateStr) => {
          const money = createMoney(minor, 'USD');
          const fx = createFxRate({
            base: 'USD',
            quote: 'PKR',
            rate: rateStr,
            source: 'provider_open_er_api',
            date: '2026-12-11',
          });

          const converted = convertMoney(money, fx, 'half_even');
          if (minor === 0n) {
            expect(converted.amountMinor).toBe(0n);
          } else if (minor > 0n) {
            expect(converted.amountMinor).toBeGreaterThanOrEqual(0n);
          } else {
            expect(converted.amountMinor).toBeLessThanOrEqual(0n);
          }

          const snap = createFxSnapshot(money, fx);
          expect(verifyFxSnapshot(money, snap)).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('UUIDv5 is deterministic for arbitrary UTF-8 strings and UUIDv7 embeds monotonic timestamps', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 100 }), (name) => {
        const a = uuidv5(PFOS_NAMESPACE, name);
        const b = uuidv5(PFOS_NAMESPACE, name);
        expect(a).toBe(b);
        expect(isUuidV5(a)).toBe(true);
      }),
      { numRuns: 150 },
    );

    const nextV7 = createMonotonicUuidv7Generator();
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1_700_000_000_000, max: 1_700_000_001_000 }), {
          minLength: 2,
          maxLength: 20,
        }),
        (timestamps) => {
          const gen = createMonotonicUuidv7Generator();
          const generated = timestamps.map((t) => gen(t));
          for (let i = 1; i < generated.length; i += 1) {
            expect(generated[i]! > generated[i - 1]!).toBe(true);
            expect(isUuidV7(generated[i]!)).toBe(true);
          }
          const single = uuidv7({ nowMs: timestamps[0]! });
          expect(extractUuidV7TimestampMs(single)).toBe(timestamps[0]!);
          expect(isUuidV7(nextV7(timestamps[0]!))).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('HLC stays strictly monotonic even under arbitrary backward clock jumps and multi-node merges', () => {
    const nodeA = '1111111111111111';
    const nodeB = '2222222222222222';

    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -60_000, max: 60_000 }), { minLength: 2, maxLength: 30 }),
        (deltas) => {
          let physical = 1_765_000_000_000;
          let hlcA = createHlc(physical, 0, nodeA);
          let hlcB = createHlc(physical, 0, nodeB);

          for (const delta of deltas) {
            physical = Math.max(1_764_000_000_000, physical + delta);
            const nextA = tickHlc(hlcA, physical, nodeA);
            expect(compareHlc(nextA, hlcA)).toBe(1);
            expect(serializeHlc(nextA) > serializeHlc(hlcA)).toBe(true);
            hlcA = nextA;

            // Node B receives Node A's HLC (within 5 min skew tolerance)
            if (hlcA.wallMs - physical <= 300_000) {
              const nextB = receiveHlc(hlcB, hlcA, physical, nodeB);
              expect(compareHlc(nextB, hlcB)).toBe(1);
              expect(compareHlc(nextB, hlcA)).toBe(1);
              hlcB = nextB;
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it('arbitrary transfers NEVER alter income or expenses and ALWAYS conserve total same-currency balance', () => {
    const ledgerId = uuidv7();
    const accA: AccountRef = { id: uuidv7(), ledgerId, kind: 'bank', currency: 'PKR' };
    const accB: AccountRef = { id: uuidv7(), ledgerId, kind: 'cash', currency: 'PKR' };
    const incomeCat: CategoryRef = { id: uuidv7(), ledgerId, kind: 'income' };
    const expenseCat: CategoryRef = { id: uuidv7(), ledgerId, kind: 'expense' };
    const context: TransactionValidationContext = {
      accountsById: new Map<Uuid, AccountRef>([
        [accA.id, accA],
        [accB.id, accB],
      ]),
      categoriesById: new Map<Uuid, CategoryRef>([
        [incomeCat.id, incomeCat],
        [expenseCat.id, expenseCat],
      ]),
    };
    const pkrFx = createIdentityFxRate('PKR', '2026-12-11');

    fc.assert(
      fc.property(
        nonZeroPosAmountArb,
        nonZeroPosAmountArb,
        fc.array(fc.tuple(fc.boolean(), nonZeroPosAmountArb), { minLength: 1, maxLength: 10 }),
        (incMinor, expMinor, transfersSpec) => {
          const baseTxs = [
            buildCategorizedTransaction(
              {
                id: uuidv7(),
                ledgerId,
                type: 'income',
                occurredAt: '2026-12-11T08:00:00.000Z',
                localDate: '2026-12-11',
                timezone: 'Asia/Karachi',
                accountId: accA.id,
                fxRate: pkrFx,
                lines: [{ id: uuidv7(), categoryId: incomeCat.id, amountMinor: incMinor }],
              },
              context,
            ),
            buildCategorizedTransaction(
              {
                id: uuidv7(),
                ledgerId,
                type: 'expense',
                occurredAt: '2026-12-11T09:00:00.000Z',
                localDate: '2026-12-11',
                timezone: 'Asia/Karachi',
                accountId: accA.id,
                fxRate: pkrFx,
                lines: [{ id: uuidv7(), categoryId: expenseCat.id, amountMinor: -expMinor }],
              },
              context,
            ),
          ];

          const transferTxs = transfersSpec.map(([aToB, amt]) =>
            buildTransferTransaction(
              {
                id: uuidv7(),
                ledgerId,
                occurredAt: '2026-12-11T10:00:00.000Z',
                localDate: '2026-12-11',
                timezone: 'Asia/Karachi',
                outLineId: uuidv7(),
                inLineId: uuidv7(),
                fromAccountId: aToB ? accA.id : accB.id,
                toAccountId: aToB ? accB.id : accA.id,
                outAmount: createMoney(amt, 'PKR'),
                inAmount: createMoney(amt, 'PKR'),
                outFxRate: pkrFx,
                inFxRate: pkrFx,
              },
              context,
            ),
          );

          const baseSummary = deriveCashFlowSummary(baseTxs, 'PKR');
          const withTransfersSummary = deriveCashFlowSummary([...baseTxs, ...transferTxs], 'PKR');

          // Invariant: transfers NEVER change income, expense, or net cash flow!
          expect(withTransfersSummary.totalIncome).toEqual(baseSummary.totalIncome);
          expect(withTransfersSummary.totalExpense).toEqual(baseSummary.totalExpense);
          expect(withTransfersSummary.netCashFlow).toEqual(baseSummary.netCashFlow);
          expect(withTransfersSummary.excludedTransferCount).toBe(transferTxs.length);

          // Invariant: sum of balances across accA + accB is conserved across all transfers!
          const balBase = deriveAccountBalances([accA, accB], baseTxs);
          const balAfter = deriveAccountBalances([accA, accB], [...baseTxs, ...transferTxs]);
          const sumBase =
            (balBase.get(accA.id)?.totalBalance.amountMinor ?? 0n) +
            (balBase.get(accB.id)?.totalBalance.amountMinor ?? 0n);
          const sumAfter =
            (balAfter.get(accA.id)?.totalBalance.amountMinor ?? 0n) +
            (balAfter.get(accB.id)?.totalBalance.amountMinor ?? 0n);
          expect(sumAfter).toBe(sumBase);
        },
      ),
      { numRuns: 100 },
    );
  });
});
