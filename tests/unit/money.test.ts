import {
  AllocationError,
  CurrencyMismatchError,
  MAX_AMOUNT_MINOR,
  MoneyBoundsError,
  MoneyParseError,
  UNICODE_MINUS,
  absMoney,
  addMoney,
  allocateMinorUnits,
  allocateMoney,
  compareMoney,
  createMoney,
  deserializeMinorUnits,
  deserializeMoney,
  equalsMoney,
  formatMoney,
  formatMoneyParts,
  isNegativeMoney,
  isPositiveMoney,
  isZeroMoney,
  multiplyMoneyByInteger,
  negateMoney,
  parseMoneyInput,
  serializeMinorUnits,
  serializeMoney,
  splitMoneyEqually,
  subtractMoney,
  sumMoney,
  zeroMoney,
} from '@/core/money';

describe('Money primitives (M2.1)', () => {
  it('constructs, compares, and performs exact arithmetic for equal currencies', () => {
    const a = createMoney(150_25n, 'PKR');
    const b = createMoney(49_75n, 'PKR');
    const sum = addMoney(a, b);
    expect(sum.amountMinor).toBe(200_00n);
    expect(sum.currency).toBe('PKR');

    expect(subtractMoney(a, b).amountMinor).toBe(100_50n);
    expect(negateMoney(a).amountMinor).toBe(-150_25n);
    expect(absMoney(negateMoney(a)).amountMinor).toBe(150_25n);
    expect(multiplyMoneyByInteger(b, 3n).amountMinor).toBe(149_25n);
    expect(sumMoney([a, b, zeroMoney('PKR')], 'PKR').amountMinor).toBe(200_00n);

    expect(compareMoney(a, b)).toBe(1);
    expect(compareMoney(b, a)).toBe(-1);
    expect(compareMoney(a, createMoney(150_25n, 'PKR'))).toBe(0);
    expect(equalsMoney(a, createMoney(150_25n, 'PKR'))).toBe(true);
    expect(equalsMoney(a, createMoney(150_25n, 'USD'))).toBe(false);

    expect(isZeroMoney(zeroMoney('PKR'))).toBe(true);
    expect(isPositiveMoney(a)).toBe(true);
    expect(isNegativeMoney(negateMoney(a))).toBe(true);
  });

  it('prevents accidental currency mixing', () => {
    const pkr = createMoney(10_000n, 'PKR');
    const usd = createMoney(10_000n, 'USD');

    expect(() => addMoney(pkr, usd)).toThrow(CurrencyMismatchError);
    expect(() => subtractMoney(pkr, usd)).toThrow(CurrencyMismatchError);
    expect(() => compareMoney(pkr, usd)).toThrow(CurrencyMismatchError);
    expect(() => sumMoney([pkr, usd], 'PKR')).toThrow(CurrencyMismatchError);
  });

  it('enforces ±10^15 minor-unit bounds safely', () => {
    expect(createMoney(MAX_AMOUNT_MINOR, 'PKR').amountMinor).toBe(MAX_AMOUNT_MINOR);
    expect(createMoney(-MAX_AMOUNT_MINOR, 'PKR').amountMinor).toBe(-MAX_AMOUNT_MINOR);
    expect(() => createMoney(MAX_AMOUNT_MINOR + 1n, 'PKR')).toThrow(MoneyBoundsError);
    expect(() => createMoney(-MAX_AMOUNT_MINOR - 1n, 'PKR')).toThrow(MoneyBoundsError);
    expect(() => addMoney(createMoney(MAX_AMOUNT_MINOR, 'PKR'), createMoney(1n, 'PKR'))).toThrow(
      MoneyBoundsError,
    );
  });

  it('parses decimal inputs cleanly across 0, 2, and 3 minor-unit currencies', () => {
    expect(parseMoneyInput('1,234.50', 'PKR').amountMinor).toBe(123_450n);
    expect(parseMoneyInput('1234.5', 'PKR').amountMinor).toBe(123_450n);
    expect(parseMoneyInput('.05', 'USD').amountMinor).toBe(5n);
    expect(parseMoneyInput('-0.00', 'PKR').amountMinor).toBe(0n);
    expect(parseMoneyInput(`${UNICODE_MINUS}4,250.75`, 'PKR').amountMinor).toBe(-425_075n);
    expect(parseMoneyInput('+999', 'JPY').amountMinor).toBe(999n);
    expect(parseMoneyInput('12.345', 'KWD').amountMinor).toBe(12_345n);
    expect(parseMoneyInput('12.3', 'KWD').amountMinor).toBe(12_300n);
  });

  it('rejects malformed, over-precision, or float-like money inputs', () => {
    expect(() => parseMoneyInput('', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('   ', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('-', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('.', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('1.2.3', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('12.345', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('10.5', 'JPY')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('1e5', 'USD')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('12.3,4', 'USD')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('NaN', 'PKR')).toThrow(MoneyParseError);
    // Regression: reject European decimal commas, malformed grouping, and trailing dot on 0-dp JPY
    expect(() => parseMoneyInput('12,50', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput(',,100', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('1,2,3', 'PKR')).toThrow(MoneyParseError);
    expect(() => parseMoneyInput('100.', 'JPY')).toThrow(MoneyParseError);
    // Valid South-Asian and international grouping still parse cleanly
    expect(parseMoneyInput('12,34,567.50', 'PKR').amountMinor).toBe(123_456_750n);
  });

  it('formats deterministically with intl/south-asian grouping, PKR zero-minor hiding, and Unicode minus', () => {
    const pkrWhole = createMoney(12_345_6700n, 'PKR');
    expect(formatMoney(pkrWhole)).toBe('Rs 1,234,567');
    expect(formatMoney(pkrWhole, { grouping: 'south_asian' })).toBe('Rs 12,34,567');
    expect(formatMoney(pkrWhole, { hideZeroMinor: false, currencyDisplay: 'code' })).toBe(
      'PKR 1,234,567.00',
    );

    const pkrPaisa = createMoney(-642_050n, 'PKR');
    expect(formatMoney(pkrPaisa)).toBe(`${UNICODE_MINUS}Rs 6,420.50`);
    expect(formatMoney(pkrPaisa, { useUnicodeMinus: false, currencyDisplay: 'none' })).toBe(
      '-6,420.50',
    );

    const usd = createMoney(10_00n, 'USD');
    expect(formatMoney(usd, { showPlusSign: true })).toBe('+$ 10.00');

    const jpy = createMoney(1500n, 'JPY');
    const jpyParts = formatMoneyParts(jpy);
    expect(jpyParts.minorFormatted).toBeUndefined();
    expect(jpyParts.formatted).toBe('¥ 1,500');

    const kwd = createMoney(1_005n, 'KWD');
    expect(formatMoney(kwd)).toBe('KD 1.005');
  });

  it('serializes and deserializes bigint minor units safely for JSON wire format', () => {
    const large = createMoney(-999_999_999_999_999n, 'PKR');
    const wire = serializeMoney(large);
    expect(JSON.parse(JSON.stringify(wire))).toEqual({
      amountMinor: '-999999999999999',
      currency: 'PKR',
    });
    expect(deserializeMoney(wire)).toEqual(large);

    expect(serializeMinorUnits(0n)).toBe('0');
    expect(deserializeMinorUnits('0')).toBe(0n);
    expect(() => deserializeMinorUnits('01')).toThrow(MoneyParseError);
    expect(() => deserializeMinorUnits('-0')).toThrow(MoneyParseError);
    expect(() => deserializeMinorUnits('12.34')).toThrow(MoneyParseError);
    expect(() => deserializeMinorUnits('+100')).toThrow(MoneyParseError);
    expect(() => deserializeMinorUnits('1000000000000001')).toThrow(MoneyBoundsError);

    // Regression: sumMoney is order-independent near MAX_AMOUNT_MINOR
    expect(
      sumMoney(
        [createMoney(MAX_AMOUNT_MINOR, 'PKR'), createMoney(1n, 'PKR'), createMoney(-1n, 'PKR')],
        'PKR',
      ).amountMinor,
    ).toBe(MAX_AMOUNT_MINOR);
  });
});

describe('Largest-remainder allocation (M2.3)', () => {
  it('allocates exact shares with deterministic lowest-index tie-breaking', () => {
    // 100 split 3 ways -> 33.333... -> remainder 1 goes to index 0 -> [34, 33, 33]
    expect(allocateMinorUnits(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    // 101 split 3 ways -> remainders equal -> indices 0 and 1 get +1 -> [34, 34, 33]
    expect(allocateMinorUnits(101n, [1n, 1n, 1n])).toEqual([34n, 34n, 33n]);

    // Different remainders: 10 across weights [1, 2, 5] (total 8):
    // exact = [1.25, 2.50, 6.25] -> base = [1, 2, 6] (sum 9), remainders = [2, 4, 2]
    // largest remainder is index 1 (4) -> [1, 3, 6]
    expect(allocateMinorUnits(10n, [1n, 2n, 5n])).toEqual([1n, 3n, 6n]);
  });

  it('handles negative amounts symmetrically, zero amounts, and zero weights', () => {
    expect(allocateMinorUnits(-100n, [1n, 1n, 1n])).toEqual([-34n, -33n, -33n]);
    expect(allocateMinorUnits(-10n, [1n, 2n, 5n])).toEqual([-1n, -3n, -6n]);
    expect(allocateMinorUnits(0n, [1n, 2n, 3n])).toEqual([0n, 0n, 0n]);
    expect(allocateMinorUnits(5n, [0n, 1n, 1n, 0n])).toEqual([0n, 3n, 2n, 0n]);
  });

  it('allocates Money and splits equally while preserving currency', () => {
    const shares = splitMoneyEqually(createMoney(1000n, 'PKR'), 3);
    expect(shares.map((s) => s.amountMinor)).toEqual([334n, 333n, 333n]);
    expect(shares.every((s) => s.currency === 'PKR')).toBe(true);

    const weighted = allocateMoney(createMoney(100n, 'USD'), [30n, 70n]);
    expect(weighted.map((s) => s.amountMinor)).toEqual([30n, 70n]);
  });

  it('rejects invalid weight arrays and split counts', () => {
    expect(() => allocateMinorUnits(100n, [])).toThrow(AllocationError);
    expect(() => allocateMinorUnits(100n, [0n, 0n])).toThrow(AllocationError);
    expect(() => allocateMinorUnits(100n, [1n, -1n])).toThrow(AllocationError);
    expect(() => splitMoneyEqually(createMoney(100n, 'PKR'), 0)).toThrow(AllocationError);
    expect(() => splitMoneyEqually(createMoney(100n, 'PKR'), -2)).toThrow(AllocationError);
  });
});
