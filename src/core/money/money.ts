/**
 * Money primitive (docs/specs/data-model.md §2, design-tokens.md §3.3, ADR-0010).
 * Represents all monetary values in exact bigint minor units.
 */
import { assertCurrencyCode, getCurrency, type CurrencyCode } from '@/core/currency/currencies';
import { absBigInt, pow10BigInt } from '@/core/money/rounding';

/**
 * Maximum absolute amount per line/value: 10^15 minor units (data-model.md §2 CHECK bound).
 */
export const MAX_AMOUNT_MINOR = 1_000_000_000_000_000n;

export const UNICODE_MINUS = '\u2212';

export interface Money {
  readonly amountMinor: bigint;
  readonly currency: CurrencyCode;
}

export interface SerializedMoney {
  readonly amountMinor: string;
  readonly currency: CurrencyCode;
}

export type NumberGrouping = 'intl' | 'south_asian';
export type CurrencyDisplay = 'symbol' | 'code' | 'none';

export interface FormatMoneyOptions {
  readonly grouping?: NumberGrouping;
  readonly currencyDisplay?: CurrencyDisplay;
  /**
   * When true, omits minor digits if they are all zeros (e.g. PKR 1,250.00 -> "1,250").
   * Defaults to true for PKR (design-tokens.md §3.3) and false for other currencies.
   */
  readonly hideZeroMinor?: boolean;
  /** Show leading '+' on strictly positive values. */
  readonly showPlusSign?: boolean;
  /** Use Unicode minus U+2212 (default true) vs ASCII '-'. */
  readonly useUnicodeMinus?: boolean;
}

export interface FormattedMoneyParts {
  readonly sign: '' | '+' | '-' | '\u2212';
  readonly currencyLabel: string;
  readonly majorFormatted: string;
  readonly minorFormatted: string | undefined;
  readonly formatted: string;
}

export class CurrencyMismatchError extends Error {
  readonly expected: CurrencyCode;
  readonly actual: CurrencyCode;

  constructor(expected: CurrencyCode, actual: CurrencyCode) {
    super(`Currency mismatch: cannot combine ${expected} with ${actual}`);
    this.name = 'CurrencyMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

export class MoneyBoundsError extends Error {
  readonly amountMinor: bigint;

  constructor(amountMinor: bigint) {
    super(
      `Money amount ${amountMinor.toString()} exceeds allowed bound ±${MAX_AMOUNT_MINOR.toString()} minor units`,
    );
    this.name = 'MoneyBoundsError';
    this.amountMinor = amountMinor;
  }
}

export class MoneyParseError extends Error {
  readonly input: string;

  constructor(input: string, reason: string) {
    super(`Invalid money input "${input}": ${reason}`);
    this.name = 'MoneyParseError';
    this.input = input;
  }
}

export function assertWithinMoneyBounds(amountMinor: bigint): bigint {
  if (absBigInt(amountMinor) > MAX_AMOUNT_MINOR) {
    throw new MoneyBoundsError(amountMinor);
  }
  return amountMinor;
}

export function createMoney(amountMinor: bigint, currency: CurrencyCode): Money {
  const validCurrency = assertCurrencyCode(currency);
  assertWithinMoneyBounds(amountMinor);
  return Object.freeze({ amountMinor, currency: validCurrency });
}

export function zeroMoney(currency: CurrencyCode): Money {
  return createMoney(0n, currency);
}

export function assertSameCurrency(a: Money, b: Money): CurrencyCode {
  if (a.currency !== b.currency) {
    throw new CurrencyMismatchError(a.currency, b.currency);
  }
  return a.currency;
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return createMoney(a.amountMinor + b.amountMinor, a.currency);
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return createMoney(a.amountMinor - b.amountMinor, a.currency);
}

export function negateMoney(money: Money): Money {
  return createMoney(money.amountMinor === 0n ? 0n : -money.amountMinor, money.currency);
}

export function absMoney(money: Money): Money {
  return createMoney(absBigInt(money.amountMinor), money.currency);
}

export function multiplyMoneyByInteger(money: Money, factor: bigint): Money {
  return createMoney(money.amountMinor * factor, money.currency);
}

export function sumMoney(items: readonly Money[], currency: CurrencyCode): Money {
  const validCurrency = assertCurrencyCode(currency);
  let total = 0n;
  for (const item of items) {
    if (item.currency !== validCurrency) {
      throw new CurrencyMismatchError(validCurrency, item.currency);
    }
    assertWithinMoneyBounds(item.amountMinor);
    total += item.amountMinor;
  }
  return createMoney(total, validCurrency);
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);
  if (a.amountMinor < b.amountMinor) {
    return -1;
  }
  if (a.amountMinor > b.amountMinor) {
    return 1;
  }
  return 0;
}

export function equalsMoney(a: Money, b: Money): boolean {
  return a.currency === b.currency && a.amountMinor === b.amountMinor;
}

export function isZeroMoney(money: Money): boolean {
  return money.amountMinor === 0n;
}

export function isPositiveMoney(money: Money): boolean {
  return money.amountMinor > 0n;
}

export function isNegativeMoney(money: Money): boolean {
  return money.amountMinor < 0n;
}

/**
 * Parses a human-entered decimal string directly into bigint minor units without ever touching floats.
 * Accepts optional leading '+' / '-' / Unicode minus '−', thousands commas, and at most
 * `currency.minorUnit` fractional digits. Rejects scientific notation, extra dots, or non-digits.
 */
export function parseMoneyInput(rawInput: string, currency: CurrencyCode): Money {
  const validCurrency = assertCurrencyCode(currency);
  const { minorUnit } = getCurrency(validCurrency);

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    throw new MoneyParseError(rawInput, 'input is empty');
  }

  let body = trimmed;
  let negative = false;
  const firstChar = body[0];
  if (firstChar === '-' || firstChar === UNICODE_MINUS) {
    negative = true;
    body = body.slice(1).trim();
  } else if (firstChar === '+') {
    body = body.slice(1).trim();
  }

  if (body.length === 0) {
    throw new MoneyParseError(rawInput, 'missing digits');
  }

  // Strip valid thousands commas from integer portion only (never after decimal point).
  const dotParts = body.split('.');
  if (dotParts.length > 2) {
    throw new MoneyParseError(rawInput, 'multiple decimal points');
  }

  const rawMajor = dotParts[0] ?? '';
  const rawMinor = dotParts[1];

  if (rawMinor !== undefined && rawMinor.includes(',')) {
    throw new MoneyParseError(rawInput, 'commas are not allowed in fractional part');
  }

  if (rawMajor.includes(',')) {
    const validIntlGroup = /^\d{1,3}(,\d{3})+$/.test(rawMajor);
    const validSouthAsianGroup = /^\d{1,2}(,\d{2})*,\d{3}$/.test(rawMajor);
    if (!validIntlGroup && !validSouthAsianGroup) {
      throw new MoneyParseError(
        rawInput,
        'malformed comma grouping (use dot for decimals and valid thousands grouping)',
      );
    }
  }

  const cleanMajor = rawMajor.replace(/,/g, '');
  if (!/^\d*$/.test(cleanMajor)) {
    throw new MoneyParseError(rawInput, 'non-digit characters in integer part');
  }

  if (rawMinor !== undefined && !/^\d*$/.test(rawMinor)) {
    throw new MoneyParseError(rawInput, 'non-digit characters in fractional part');
  }

  if (cleanMajor.length === 0 && (!rawMinor || rawMinor.length === 0)) {
    throw new MoneyParseError(rawInput, 'no digits found');
  }

  const minorDigits = rawMinor ?? '';
  if (minorUnit === 0 && rawMinor !== undefined) {
    throw new MoneyParseError(
      rawInput,
      `${validCurrency} has 0 minor digits and cannot accept a decimal point`,
    );
  }

  if (minorDigits.length > minorUnit) {
    throw new MoneyParseError(
      rawInput,
      `${validCurrency} allows at most ${minorUnit} fractional digits`,
    );
  }

  const majorValue = cleanMajor.length > 0 ? BigInt(cleanMajor) : 0n;
  const paddedMinor = minorDigits.padEnd(minorUnit, '0');
  const minorValue = paddedMinor.length > 0 ? BigInt(paddedMinor) : 0n;
  const magnitude = majorValue * pow10BigInt(minorUnit) + minorValue;
  const signed = negative && magnitude !== 0n ? -magnitude : magnitude;

  return createMoney(signed, validCurrency);
}

function groupDigits(digits: string, grouping: NumberGrouping): string {
  if (digits.length <= 3) {
    return digits;
  }
  if (grouping === 'intl') {
    const chunks: string[] = [];
    for (let end = digits.length; end > 0; end -= 3) {
      const start = end - 3 > 0 ? end - 3 : 0;
      chunks.unshift(digits.slice(start, end));
    }
    return chunks.join(',');
  }

  // South-Asian grouping: last 3 digits, then groups of 2 (e.g. 12,34,567).
  const lastThree = digits.slice(-3);
  const rest = digits.slice(0, -3);
  const chunks: string[] = [];
  for (let end = rest.length; end > 0; end -= 2) {
    const start = end - 2 > 0 ? end - 2 : 0;
    chunks.unshift(rest.slice(start, end));
  }
  chunks.push(lastThree);
  return chunks.join(',');
}

/**
 * Formats Money deterministically into structured parts (compatible with MoneyText primitive)
 * and a single display string without ever using floating-point or locale-dependent Intl behavior.
 */
export function formatMoneyParts(
  money: Money,
  options: FormatMoneyOptions = {},
): FormattedMoneyParts {
  const def = getCurrency(money.currency);
  const grouping = options.grouping ?? 'intl';
  const currencyDisplay = options.currencyDisplay ?? 'symbol';
  const hideZeroMinor = options.hideZeroMinor ?? money.currency === 'PKR';
  const useUnicodeMinus = options.useUnicodeMinus ?? true;

  const sign: FormattedMoneyParts['sign'] =
    money.amountMinor < 0n
      ? useUnicodeMinus
        ? UNICODE_MINUS
        : '-'
      : money.amountMinor > 0n && options.showPlusSign
        ? '+'
        : '';

  const magnitude = absBigInt(money.amountMinor);
  const scale = pow10BigInt(def.minorUnit);
  const majorPart = magnitude / scale;
  const minorPart = magnitude % scale;

  const majorFormatted = groupDigits(majorPart.toString(), grouping);
  const rawMinor =
    def.minorUnit > 0 ? minorPart.toString().padStart(def.minorUnit, '0') : undefined;
  const minorFormatted =
    rawMinor !== undefined && !(hideZeroMinor && minorPart === 0n) ? rawMinor : undefined;

  const currencyLabel =
    currencyDisplay === 'symbol' ? def.symbol : currencyDisplay === 'code' ? def.code : '';

  const numberPart =
    minorFormatted !== undefined ? `${majorFormatted}.${minorFormatted}` : majorFormatted;
  const formatted =
    currencyLabel.length > 0 ? `${sign}${currencyLabel} ${numberPart}` : `${sign}${numberPart}`;

  return {
    sign,
    currencyLabel,
    majorFormatted,
    minorFormatted,
    formatted,
  };
}

export function formatMoney(money: Money, options: FormatMoneyOptions = {}): string {
  return formatMoneyParts(money, options).formatted;
}

/**
 * Explicit JSON-safe serialization for sync wire payloads and backups (sync-protocol.md §7.1).
 * BigInt values are serialized as canonical base-10 integer strings (never JSON numbers).
 */
export function serializeMinorUnits(amountMinor: bigint): string {
  assertWithinMoneyBounds(amountMinor);
  return amountMinor.toString();
}

export function deserializeMinorUnits(raw: string): bigint {
  if (typeof raw !== 'string' || !/^(0|-?[1-9]\d*)$/.test(raw)) {
    throw new MoneyParseError(String(raw), 'expected canonical integer string for minor units');
  }
  const value = BigInt(raw);
  return assertWithinMoneyBounds(value);
}

export function serializeMoney(money: Money): SerializedMoney {
  return {
    amountMinor: serializeMinorUnits(money.amountMinor),
    currency: money.currency,
  };
}

export function deserializeMoney(wire: SerializedMoney): Money {
  return createMoney(deserializeMinorUnits(wire.amountMinor), wire.currency);
}
