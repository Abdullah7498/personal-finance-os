/**
 * ISO-4217 currency metadata (docs/specs/data-model.md §5.3, ADR-0010).
 * Pure TypeScript — zero floating-point arithmetic, zero runtime dependencies.
 */

export interface CurrencyDefinition {
  readonly code: CurrencyCode;
  readonly numericCode: number;
  readonly minorUnit: 0 | 2 | 3;
  readonly symbol: string;
  readonly name: string;
  readonly isActive: boolean;
}

export const CURRENCIES = {
  PKR: {
    code: 'PKR',
    numericCode: 586,
    minorUnit: 2,
    symbol: 'Rs',
    name: 'Pakistani Rupee',
    isActive: true,
  },
  USD: {
    code: 'USD',
    numericCode: 840,
    minorUnit: 2,
    symbol: '$',
    name: 'US Dollar',
    isActive: true,
  },
  EUR: {
    code: 'EUR',
    numericCode: 978,
    minorUnit: 2,
    symbol: '€',
    name: 'Euro',
    isActive: true,
  },
  GBP: {
    code: 'GBP',
    numericCode: 826,
    minorUnit: 2,
    symbol: '£',
    name: 'British Pound',
    isActive: true,
  },
  AED: {
    code: 'AED',
    numericCode: 784,
    minorUnit: 2,
    symbol: 'AED',
    name: 'UAE Dirham',
    isActive: true,
  },
  SAR: {
    code: 'SAR',
    numericCode: 682,
    minorUnit: 2,
    symbol: 'SAR',
    name: 'Saudi Riyal',
    isActive: true,
  },
  CAD: {
    code: 'CAD',
    numericCode: 124,
    minorUnit: 2,
    symbol: 'CA$',
    name: 'Canadian Dollar',
    isActive: true,
  },
  AUD: {
    code: 'AUD',
    numericCode: 36,
    minorUnit: 2,
    symbol: 'A$',
    name: 'Australian Dollar',
    isActive: true,
  },
  CHF: {
    code: 'CHF',
    numericCode: 756,
    minorUnit: 2,
    symbol: 'CHF',
    name: 'Swiss Franc',
    isActive: true,
  },
  CNY: {
    code: 'CNY',
    numericCode: 156,
    minorUnit: 2,
    symbol: '¥',
    name: 'Chinese Yuan',
    isActive: true,
  },
  INR: {
    code: 'INR',
    numericCode: 356,
    minorUnit: 2,
    symbol: '₹',
    name: 'Indian Rupee',
    isActive: true,
  },
  TRY: {
    code: 'TRY',
    numericCode: 949,
    minorUnit: 2,
    symbol: '₺',
    name: 'Turkish Lira',
    isActive: true,
  },
  MYR: {
    code: 'MYR',
    numericCode: 458,
    minorUnit: 2,
    symbol: 'RM',
    name: 'Malaysian Ringgit',
    isActive: true,
  },
  SGD: {
    code: 'SGD',
    numericCode: 702,
    minorUnit: 2,
    symbol: 'S$',
    name: 'Singapore Dollar',
    isActive: true,
  },
  QAR: {
    code: 'QAR',
    numericCode: 634,
    minorUnit: 2,
    symbol: 'QAR',
    name: 'Qatari Riyal',
    isActive: true,
  },
  JPY: {
    code: 'JPY',
    numericCode: 392,
    minorUnit: 0,
    symbol: '¥',
    name: 'Japanese Yen',
    isActive: true,
  },
  KRW: {
    code: 'KRW',
    numericCode: 410,
    minorUnit: 0,
    symbol: '₩',
    name: 'South Korean Won',
    isActive: true,
  },
  KWD: {
    code: 'KWD',
    numericCode: 414,
    minorUnit: 3,
    symbol: 'KD',
    name: 'Kuwaiti Dinar',
    isActive: true,
  },
  BHD: {
    code: 'BHD',
    numericCode: 48,
    minorUnit: 3,
    symbol: 'BD',
    name: 'Bahraini Dinar',
    isActive: true,
  },
  OMR: {
    code: 'OMR',
    numericCode: 512,
    minorUnit: 3,
    symbol: 'OMR',
    name: 'Omani Rial',
    isActive: true,
  },
} as const;

export type CurrencyCode = keyof typeof CURRENCIES;

export const INITIAL_REPORTING_CURRENCY: CurrencyCode = 'PKR';

export class InvalidCurrencyError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Unsupported or invalid ISO-4217 currency code: "${code}"`);
    this.name = 'InvalidCurrencyError';
    this.code = code;
  }
}

export function isCurrencyCode(value: string): value is CurrencyCode {
  return Object.prototype.hasOwnProperty.call(CURRENCIES, value);
}

export function assertCurrencyCode(value: string): CurrencyCode {
  const upper = value.trim().toUpperCase();
  if (!isCurrencyCode(upper)) {
    throw new InvalidCurrencyError(value);
  }
  return upper;
}

export function getCurrency(code: CurrencyCode): CurrencyDefinition {
  if (!isCurrencyCode(code)) {
    throw new InvalidCurrencyError(code);
  }
  return CURRENCIES[code];
}

export function listActiveCurrencies(): readonly CurrencyDefinition[] {
  return (Object.values(CURRENCIES) as CurrencyDefinition[]).filter((c) => c.isActive);
}
