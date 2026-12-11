/**
 * Exact foreign-exchange rational arithmetic and immutable FX snapshots
 * (docs/specs/data-model.md §2 & §5.5, ADR-0009, ADR-0010).
 *
 * All rates are parsed from exact decimal strings (max 12 integer + 12 fractional digits,
 * matching Postgres numeric(24,12)). Conversion uses pure bigint rational math with
 * banker's rounding (half to even) and zero intermediate precision loss.
 */
import { assertCurrencyCode, getCurrency, type CurrencyCode } from '@/core/currency/currencies';
import {
  assertWithinMoneyBounds,
  createMoney,
  CurrencyMismatchError,
  type Money,
} from '@/core/money/money';
import {
  absBigInt,
  divideBigIntHalfEven,
  pow10BigInt,
  type RoundingMode,
} from '@/core/money/rounding';
import { isValidIsoLocalDate } from '@/core/time/localDate';

export type FxRateSource =
  | 'identity'
  | 'provider_open_er_api'
  | 'provider_currency_api'
  | 'cached'
  | 'manual'
  | 'implied_transfer';

export const MAX_FX_INTEGER_DIGITS = 12;
export const MAX_FX_FRACTIONAL_DIGITS = 12;

const FX_RATE_REGEX = /^\d{1,12}(?:\.\d{1,12})?$/;

export interface FxRate {
  readonly base: CurrencyCode;
  readonly quote: CurrencyCode;
  /** Canonical normalized decimal string, e.g. "279.45" or "1". */
  readonly rate: string;
  /** Exact numerator of (mantissa / 10^scale). */
  readonly mantissa: bigint;
  /** Exact decimal scale in [0..12]. */
  readonly scale: number;
  readonly source: FxRateSource;
  readonly date: string;
}

export interface FxSnapshot {
  readonly reportingCurrency: CurrencyCode;
  readonly fxRate: string;
  readonly fxRateSource: FxRateSource;
  readonly fxRateDate: string;
  readonly reportingAmountMinor: bigint;
}

export class InvalidFxRateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFxRateError';
  }
}

export interface ParsedDecimalRate {
  readonly canonical: string;
  readonly mantissa: bigint;
  readonly scale: number;
}

/**
 * Parses and normalizes a positive decimal FX rate string matching Postgres numeric(24,12).
 */
export function parseFxRateString(raw: string): ParsedDecimalRate {
  const trimmed = raw.trim();
  if (!FX_RATE_REGEX.test(trimmed)) {
    throw new InvalidFxRateError(
      `Invalid FX rate "${raw}": must match positive decimal with <= ${MAX_FX_INTEGER_DIGITS} integer and <= ${MAX_FX_FRACTIONAL_DIGITS} fractional digits`,
    );
  }

  const [rawInt = '0', rawFrac = ''] = trimmed.split('.');
  const strippedInt = rawInt.replace(/^0+(?=\d)/, '');
  const strippedFrac = rawFrac.replace(/0+$/, '');

  const combinedDigits = `${strippedInt}${strippedFrac}`;
  const mantissa = BigInt(combinedDigits);
  if (mantissa <= 0n) {
    throw new InvalidFxRateError(`FX rate must be strictly greater than zero, received "${raw}"`);
  }

  const scale = strippedFrac.length;
  const canonical = scale > 0 ? `${strippedInt}.${strippedFrac}` : strippedInt;

  return { canonical, mantissa, scale };
}

export function createFxRate(params: {
  readonly base: CurrencyCode;
  readonly quote: CurrencyCode;
  readonly rate: string;
  readonly source: FxRateSource;
  readonly date: string;
}): FxRate {
  const base = assertCurrencyCode(params.base);
  const quote = assertCurrencyCode(params.quote);

  if (!isValidIsoLocalDate(params.date)) {
    throw new InvalidFxRateError(
      `Invalid FX rate date "${params.date}": expected valid Gregorian YYYY-MM-DD`,
    );
  }

  const parsed = parseFxRateString(params.rate);

  if (base === quote) {
    if (parsed.canonical !== '1' || params.source !== 'identity') {
      throw new InvalidFxRateError(
        `Same-currency FX rate (${base}->${quote}) must have rate "1" and source "identity" (got rate="${parsed.canonical}", source="${params.source}")`,
      );
    }
  } else if (params.source === 'identity') {
    throw new InvalidFxRateError(
      `Identity FX rate requires base === quote (got ${base}->${quote})`,
    );
  }

  return Object.freeze({
    base,
    quote,
    rate: parsed.canonical,
    mantissa: parsed.mantissa,
    scale: parsed.scale,
    source: params.source,
    date: params.date,
  });
}

export function createIdentityFxRate(currency: CurrencyCode, date: string): FxRate {
  const code = assertCurrencyCode(currency);
  return createFxRate({
    base: code,
    quote: code,
    rate: '1',
    source: 'identity',
    date,
  });
}

/**
 * Converts a Money value from `fxRate.base` into `fxRate.quote` using single-step exact
 * bigint rational arithmetic and banker's rounding (half to even):
 *
 *   quoteMinor = round_half_even(amountMinor * mantissa * 10^(e_quote - e_base) / 10^scale)
 *
 * Negative exponents are moved to the denominator so there is ZERO intermediate precision loss.
 */
export function convertMoney(
  money: Money,
  fxRate: FxRate,
  roundingMode: RoundingMode = 'half_even',
): Money {
  if (money.currency !== fxRate.base) {
    throw new CurrencyMismatchError(fxRate.base, money.currency);
  }

  if (roundingMode !== 'half_even') {
    throw new InvalidFxRateError(`Unsupported rounding mode: ${String(roundingMode)}`);
  }

  if (fxRate.base === fxRate.quote && fxRate.rate === '1') {
    return money;
  }

  const baseMinorUnit = getCurrency(fxRate.base).minorUnit;
  const quoteMinorUnit = getCurrency(fxRate.quote).minorUnit;
  const exponentDelta = quoteMinorUnit - baseMinorUnit - fxRate.scale;

  let numerator = money.amountMinor * fxRate.mantissa;
  let denominator = 1n;

  if (exponentDelta >= 0) {
    numerator *= pow10BigInt(exponentDelta);
  } else {
    denominator = pow10BigInt(-exponentDelta);
  }

  const convertedMinor = divideBigIntHalfEven(numerator, denominator);
  return createMoney(convertedMinor, fxRate.quote);
}

/**
 * Creates an immutable FX snapshot for a transaction line at creation time.
 * Never mutates the original Money value.
 */
export function createFxSnapshot(money: Money, fxRate: FxRate): FxSnapshot {
  const converted = convertMoney(money, fxRate, 'half_even');
  return Object.freeze({
    reportingCurrency: fxRate.quote,
    fxRate: fxRate.rate,
    fxRateSource: fxRate.source,
    fxRateDate: fxRate.date,
    reportingAmountMinor: converted.amountMinor,
  });
}

/**
 * Verifies a stored historical line snapshot matches exact half-even conversion
 * without silently recalculating or mutating the line (mirrors server PF208 check).
 */
export function verifyFxSnapshot(money: Money, snapshot: FxSnapshot): boolean {
  try {
    const rate = createFxRate({
      base: money.currency,
      quote: snapshot.reportingCurrency,
      rate: snapshot.fxRate,
      source: snapshot.fxRateSource,
      date: snapshot.fxRateDate,
    });
    const expected = convertMoney(money, rate, 'half_even');
    return expected.amountMinor === snapshot.reportingAmountMinor;
  } catch {
    return false;
  }
}

/**
 * Derives the exact implied exchange rate (1 unit of outMoney.currency = R units of inMoney.currency)
 * for a cross-currency transfer, rounded to 12 fractional digits using banker's rounding.
 *
 * outMoney is expected to be negative (outflow) and inMoney positive (inflow), or both non-zero.
 */
export function computeImpliedTransferFxRate(
  outMoney: Money,
  inMoney: Money,
  date: string,
): FxRate {
  if (outMoney.amountMinor === 0n || inMoney.amountMinor === 0n) {
    throw new InvalidFxRateError('Transfer legs must be non-zero to compute an implied FX rate.');
  }
  if (outMoney.currency === inMoney.currency) {
    return createIdentityFxRate(outMoney.currency, date);
  }

  const outAbs = absBigInt(outMoney.amountMinor);
  const inAbs = absBigInt(inMoney.amountMinor);
  assertWithinMoneyBounds(outAbs);
  assertWithinMoneyBounds(inAbs);

  const outMinorUnit = getCurrency(outMoney.currency).minorUnit;
  const inMinorUnit = getCurrency(inMoney.currency).minorUnit;

  // Rate R = (inAbs / 10^inMinorUnit) / (outAbs / 10^outMinorUnit)
  // Scaled by 10^12: scaledR = round_half_even(inAbs * 10^(12 + outMinorUnit) / (outAbs * 10^inMinorUnit))
  const power = MAX_FX_FRACTIONAL_DIGITS + outMinorUnit - inMinorUnit;
  const numerator = power >= 0 ? inAbs * pow10BigInt(power) : inAbs;
  const denominator = power >= 0 ? outAbs : outAbs * pow10BigInt(-power);

  const scaled = divideBigIntHalfEven(numerator, denominator);
  if (scaled <= 0n) {
    throw new InvalidFxRateError(
      'Implied transfer FX rate underflowed below 10^-12 representable precision.',
    );
  }

  const scaleFactor = pow10BigInt(MAX_FX_FRACTIONAL_DIGITS);
  const intPart = scaled / scaleFactor;
  const fracPart = scaled % scaleFactor;
  const rateStr =
    fracPart === 0n
      ? intPart.toString()
      : `${intPart.toString()}.${fracPart.toString().padStart(MAX_FX_FRACTIONAL_DIGITS, '0')}`;

  return createFxRate({
    base: outMoney.currency,
    quote: inMoney.currency,
    rate: rateStr,
    source: 'implied_transfer',
    date,
  });
}
