import {
  INITIAL_REPORTING_CURRENCY,
  InvalidCurrencyError,
  InvalidFxRateError,
  assertCurrencyCode,
  computeImpliedTransferFxRate,
  convertMoney,
  createFxRate,
  createFxSnapshot,
  createIdentityFxRate,
  getCurrency,
  listActiveCurrencies,
  parseFxRateString,
  verifyFxSnapshot,
} from '@/core/currency';
import { CurrencyMismatchError, createMoney, divideBigIntHalfEven } from '@/core/money';

describe('Currency metadata & FX rational conversion (M2.2)', () => {
  it('provides PKR as initial reporting currency and accurate ISO-4217 minor units', () => {
    expect(INITIAL_REPORTING_CURRENCY).toBe('PKR');
    expect(getCurrency('PKR').minorUnit).toBe(2);
    expect(getCurrency('JPY').minorUnit).toBe(0);
    expect(getCurrency('KWD').minorUnit).toBe(3);
    expect(assertCurrencyCode(' pkr ')).toBe('PKR');
    expect(listActiveCurrencies().length).toBeGreaterThanOrEqual(15);
    expect(() => assertCurrencyCode('XXX')).toThrow(InvalidCurrencyError);
  });

  it('implements exact banker rounding (round half to even) for positive and negative midpoints', () => {
    expect(divideBigIntHalfEven(1n, 2n)).toBe(0n); // 0.5 -> 0 (even)
    expect(divideBigIntHalfEven(3n, 2n)).toBe(2n); // 1.5 -> 2 (even)
    expect(divideBigIntHalfEven(5n, 2n)).toBe(2n); // 2.5 -> 2 (even)
    expect(divideBigIntHalfEven(7n, 2n)).toBe(4n); // 3.5 -> 4 (even)

    expect(divideBigIntHalfEven(-1n, 2n)).toBe(0n); // -0.5 -> 0 (even)
    expect(divideBigIntHalfEven(-3n, 2n)).toBe(-2n); // -1.5 -> -2 (even)
    expect(divideBigIntHalfEven(-5n, 2n)).toBe(-2n); // -2.5 -> -2 (even)
    expect(divideBigIntHalfEven(-7n, 2n)).toBe(-4n); // -3.5 -> -4 (even)

    // Non-midpoints round to nearest
    expect(divideBigIntHalfEven(51n, 100n)).toBe(1n);
    expect(divideBigIntHalfEven(49n, 100n)).toBe(0n);
    expect(divideBigIntHalfEven(-51n, 100n)).toBe(-1n);
    expect(divideBigIntHalfEven(-49n, 100n)).toBe(0n);
    expect(() => divideBigIntHalfEven(1n, 0n)).toThrow(RangeError);
  });

  it('parses, normalizes, and validates exact FX rate strings', () => {
    expect(parseFxRateString('0279.450000')).toEqual({
      canonical: '279.45',
      mantissa: 27945n,
      scale: 2,
    });
    expect(parseFxRateString('1.000000000000')).toEqual({
      canonical: '1',
      mantissa: 1n,
      scale: 0,
    });
    expect(parseFxRateString('0.003578456789')).toEqual({
      canonical: '0.003578456789',
      mantissa: 3578456789n,
      scale: 12,
    });

    expect(() => parseFxRateString('0')).toThrow(InvalidFxRateError);
    expect(() => parseFxRateString('-279.45')).toThrow(InvalidFxRateError);
    expect(() => parseFxRateString('1.1234567890123')).toThrow(InvalidFxRateError); // 13 fractional
    expect(() => parseFxRateString('1e-3')).toThrow(InvalidFxRateError);
  });

  it('enforces identity FX source rules', () => {
    const id = createIdentityFxRate('PKR', '2026-12-11');
    expect(id.rate).toBe('1');
    expect(id.source).toBe('identity');

    expect(() =>
      createFxRate({
        base: 'USD',
        quote: 'PKR',
        rate: '1',
        source: 'identity',
        date: '2026-12-11',
      }),
    ).toThrow(InvalidFxRateError);

    expect(() =>
      createFxRate({
        base: 'PKR',
        quote: 'PKR',
        rate: '1',
        source: 'manual',
        date: '2026-12-11',
      }),
    ).toThrow(InvalidFxRateError);

    // Regression: same-currency FX rate must NEVER accept rate != 1
    expect(() =>
      createFxRate({
        base: 'PKR',
        quote: 'PKR',
        rate: '2.5',
        source: 'manual',
        date: '2026-12-11',
      }),
    ).toThrow(InvalidFxRateError);

    // Regression: reject impossible Gregorian calendar dates, accept valid leap day
    expect(() => createIdentityFxRate('PKR', '2026-02-30')).toThrow(InvalidFxRateError);
    expect(() => createIdentityFxRate('PKR', '2025-02-29')).toThrow(InvalidFxRateError);
    expect(createIdentityFxRate('PKR', '2024-02-29').date).toBe('2024-02-29');
  });

  it('converts across currencies with different minor units without intermediate precision loss', () => {
    // USD ($10.00 = 1000 minor) -> PKR @ 279.455 -> 2794.55 PKR = 279455 minor
    const usdToPkr = createFxRate({
      base: 'USD',
      quote: 'PKR',
      rate: '279.455',
      source: 'provider_open_er_api',
      date: '2026-12-11',
    });
    expect(convertMoney(createMoney(10_00n, 'USD'), usdToPkr).amountMinor).toBe(279_455n);

    // Banker's rounding tie on conversion: $0.01 (1 minor) @ 2.5 -> 2.5 -> 2 (even)
    const tieRate = createFxRate({
      base: 'USD',
      quote: 'PKR',
      rate: '2.5',
      source: 'manual',
      date: '2026-12-11',
    });
    expect(convertMoney(createMoney(1n, 'USD'), tieRate).amountMinor).toBe(2n);
    // $0.03 (3 minor) @ 2.5 -> 7.5 -> 8 (even)
    expect(convertMoney(createMoney(3n, 'USD'), tieRate).amountMinor).toBe(8n);

    // JPY (0 dp) -> KWD (3 dp): 1000 JPY @ 0.00205 -> 2.050 KWD = 2050 minor
    const jpyToKwd = createFxRate({
      base: 'JPY',
      quote: 'KWD',
      rate: '0.00205',
      source: 'manual',
      date: '2026-12-11',
    });
    expect(convertMoney(createMoney(1000n, 'JPY'), jpyToKwd)).toEqual(createMoney(2050n, 'KWD'));

    // KWD (3 dp) -> JPY (0 dp): 1.000 KWD (1000 minor) @ 487.5 -> 487.5 -> 488 JPY (even)
    const kwdToJpy = createFxRate({
      base: 'KWD',
      quote: 'JPY',
      rate: '487.5',
      source: 'manual',
      date: '2026-12-11',
    });
    expect(convertMoney(createMoney(1000n, 'KWD'), kwdToJpy)).toEqual(createMoney(488n, 'JPY'));

    // Currency mismatch rejected
    expect(() => convertMoney(createMoney(100n, 'EUR'), usdToPkr)).toThrow(CurrencyMismatchError);
  });

  it('creates and verifies immutable FX snapshots without silently modifying historical values', () => {
    const original = createMoney(-50_00n, 'USD');
    const rate = createFxRate({
      base: 'USD',
      quote: 'PKR',
      rate: '278.50',
      source: 'provider_open_er_api',
      date: '2026-12-10',
    });

    const snapshot = createFxSnapshot(original, rate);
    expect(snapshot.reportingAmountMinor).toBe(-1_392_500n);
    expect(verifyFxSnapshot(original, snapshot)).toBe(true);

    // Tampered reportingAmountMinor is caught immediately (PF208 parity)
    expect(verifyFxSnapshot(original, { ...snapshot, reportingAmountMinor: -1_392_501n })).toBe(
      false,
    );
  });

  it('computes exact implied transfer FX rates for cross-currency transfers', () => {
    // Out: -100.00 USD, In: +27,950.00 PKR -> implied rate = 279.5
    const implied = computeImpliedTransferFxRate(
      createMoney(-100_00n, 'USD'),
      createMoney(27_950_00n, 'PKR'),
      '2026-12-11',
    );
    expect(implied.source).toBe('implied_transfer');
    expect(implied.base).toBe('USD');
    expect(implied.quote).toBe('PKR');
    expect(implied.rate).toBe('279.5');

    // Same currency transfer -> identity rate
    const same = computeImpliedTransferFxRate(
      createMoney(-5000n, 'PKR'),
      createMoney(5000n, 'PKR'),
      '2026-12-11',
    );
    expect(same.source).toBe('identity');
    expect(same.rate).toBe('1');
  });
});
