/**
 * Largest-remainder allocation (Hamilton method) for exact money splitting (ADR-0010).
 *
 * Guarantees:
 *  1. Conservation: sum(allocated) === original amount (zero lost or created minor units).
 *  2. Deterministic tie-breaking: larger exact remainder first; ties broken by lowest index.
 *  3. Sign symmetry: allocate(-x, weights) === allocate(x, weights).map(negate).
 *  4. Zero weights always receive 0n.
 */
import { assertWithinMoneyBounds, createMoney, type Money } from '@/core/money/money';
import { absBigInt } from '@/core/money/rounding';

export class AllocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AllocationError';
  }
}

/**
 * Allocates an exact bigint minor-unit amount across non-negative bigint weights.
 */
export function allocateMinorUnits(
  amountMinor: bigint,
  weights: readonly bigint[],
): readonly bigint[] {
  assertWithinMoneyBounds(amountMinor);

  if (weights.length === 0) {
    throw new AllocationError('Weights array must contain at least one entry.');
  }

  let totalWeight = 0n;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    if (w < 0n) {
      throw new AllocationError(`Allocation weight at index ${i} cannot be negative.`);
    }
    totalWeight += w;
  }

  if (totalWeight === 0n) {
    throw new AllocationError('Total allocation weight must be strictly positive.');
  }

  if (amountMinor === 0n) {
    return weights.map(() => 0n);
  }

  const isNegative = amountMinor < 0n;
  const magnitude = absBigInt(amountMinor);

  const shares: bigint[] = new Array<bigint>(weights.length);
  const remainders: { readonly index: number; readonly remainder: bigint }[] = [];
  let allocatedSum = 0n;

  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    const product = magnitude * w;
    const baseShare = product / totalWeight;
    const remainder = product % totalWeight;
    shares[i] = baseShare;
    allocatedSum += baseShare;
    remainders.push({ index: i, remainder });
  }

  const leftover = magnitude - allocatedSum;

  // Sort strictly by descending remainder, then ascending original index for deterministic tie-breaking.
  remainders.sort((a, b) => {
    if (a.remainder > b.remainder) {
      return -1;
    }
    if (a.remainder < b.remainder) {
      return 1;
    }
    return a.index - b.index;
  });

  // Leftover is guaranteed to be < weights.length (since each remainder < totalWeight).
  let remaining = leftover;
  for (let k = 0; k < remainders.length && remaining > 0n; k += 1) {
    const entry = remainders[k]!;
    // Zero-weight entries always have remainder === 0n and never steal units before positive weights.
    if (weights[entry.index]! === 0n) {
      continue;
    }
    shares[entry.index] = shares[entry.index]! + 1n;
    remaining -= 1n;
  }

  if (isNegative) {
    return shares.map((s) => (s === 0n ? 0n : -s));
  }
  return shares;
}

/**
 * Allocates a Money value across non-negative bigint weights, preserving currency and exact total.
 */
export function allocateMoney(money: Money, weights: readonly bigint[]): readonly Money[] {
  const allocated = allocateMinorUnits(money.amountMinor, weights);
  return allocated.map((minor) => createMoney(minor, money.currency));
}

/**
 * Splits a Money value equally into `parts` portions using deterministic largest-remainder allocation.
 */
export function splitMoneyEqually(money: Money, parts: number): readonly Money[] {
  if (!Number.isInteger(parts) || parts < 1) {
    throw new AllocationError(`Split count must be a positive integer, received: ${parts}`);
  }
  const weights: bigint[] = new Array<bigint>(parts).fill(1n);
  return allocateMoney(money, weights);
}
