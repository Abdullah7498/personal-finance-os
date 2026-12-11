/**
 * Exact bigint integer arithmetic and banker's rounding (half-to-even).
 * Zero floating-point operations (ADR-0010).
 */

export type RoundingMode = 'half_even';

export function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function signBigInt(value: bigint): -1n | 0n | 1n {
  if (value > 0n) {
    return 1n;
  }
  if (value < 0n) {
    return -1n;
  }
  return 0n;
}

export function pow10BigInt(exponent: number): bigint {
  if (!Number.isInteger(exponent) || exponent < 0) {
    throw new RangeError(`Exponent must be a non-negative integer, received: ${exponent}`);
  }
  return 10n ** BigInt(exponent);
}

/**
 * Computes exact quotient of numerator / denominator using banker's rounding (round half to even).
 * Works identically for positive, negative, and zero numerators with any non-zero denominator.
 *
 * Halfway ties (2 * |remainder| === |denominator|) round toward the nearest even integer:
 *  - 0.5 -> 0, 1.5 -> 2, 2.5 -> 2, 3.5 -> 4
 *  - -0.5 -> 0, -1.5 -> -2, -2.5 -> -2, -3.5 -> -4
 */
export function divideBigIntHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new RangeError('Division by zero in exact rational arithmetic.');
  }

  // Normalize sign so denominator is strictly positive.
  const normNum = denominator < 0n ? -numerator : numerator;
  const normDen = denominator < 0n ? -denominator : denominator;

  const quotient = normNum / normDen; // truncates toward zero
  const remainder = normNum % normDen; // same sign as normNum

  if (remainder === 0n) {
    return quotient;
  }

  const twiceAbsRem = absBigInt(remainder) * 2n;

  if (twiceAbsRem < normDen) {
    return quotient;
  }

  const step = normNum > 0n ? 1n : -1n;

  if (twiceAbsRem > normDen) {
    return quotient + step;
  }

  // Exact midpoint (twiceAbsRem === normDen): round away from zero only if quotient is odd.
  const isOdd = quotient % 2n !== 0n;
  return isOdd ? quotient + step : quotient;
}
