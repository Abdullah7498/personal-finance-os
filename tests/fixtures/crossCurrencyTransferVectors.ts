/**
 * Shared cross-currency transfer & banker's rounding test vectors (PKR reporting currency).
 * Verified identically across TypeScript (M2), SQLite (M3), and PostgreSQL (M4-A pgTAP).
 */
import type { CurrencyCode, FxRateSource } from '@/core/currency';

export interface CrossCurrencyTransferVector {
  readonly name: string;
  readonly reportingCurrency: CurrencyCode;
  readonly outCurrency: CurrencyCode;
  readonly outAmountMinor: bigint;
  readonly outFxRate: string;
  readonly outFxSource: FxRateSource;
  readonly expectedOutReportingMinor: bigint;
  readonly inCurrency: CurrencyCode;
  readonly inAmountMinor: bigint;
  readonly inFxRate: string;
  readonly inFxSource: FxRateSource;
  readonly expectedInReportingMinor: bigint;
  readonly rateDate: string;
}

export const CROSS_CURRENCY_TRANSFER_VECTORS: readonly CrossCurrencyTransferVector[] = [
  {
    name: 'PKR -> USD (reporting PKR): out-leg identity, in-leg implied_transfer',
    reportingCurrency: 'PKR',
    outCurrency: 'PKR',
    outAmountMinor: 27_950_00n,
    outFxRate: '1',
    outFxSource: 'identity',
    expectedOutReportingMinor: -27_950_00n,
    inCurrency: 'USD',
    inAmountMinor: 100_00n,
    inFxRate: '279.5',
    inFxSource: 'implied_transfer',
    expectedInReportingMinor: 27_950_00n,
    rateDate: '2026-12-11',
  },
  {
    name: 'USD -> PKR (reporting PKR): out-leg implied_transfer, in-leg identity',
    reportingCurrency: 'PKR',
    outCurrency: 'USD',
    outAmountMinor: 100_00n,
    outFxRate: '278.25',
    outFxSource: 'implied_transfer',
    expectedOutReportingMinor: -27_825_00n,
    inCurrency: 'PKR',
    inAmountMinor: 27_825_00n,
    inFxRate: '1',
    inFxSource: 'identity',
    expectedInReportingMinor: 27_825_00n,
    rateDate: '2026-12-11',
  },
  {
    name: 'USD -> EUR (reporting PKR): out-leg provider half-even (-2796397.5 -> -2796398), in-leg implied_transfer',
    reportingCurrency: 'PKR',
    outCurrency: 'USD',
    outAmountMinor: 100_05n,
    outFxRate: '279.5',
    outFxSource: 'provider_open_er_api',
    expectedOutReportingMinor: -27_963_98n,
    inCurrency: 'EUR',
    inAmountMinor: 92_00n,
    inFxRate: '303.956304347826',
    inFxSource: 'implied_transfer',
    expectedInReportingMinor: 27_963_98n,
    rateDate: '2026-12-11',
  },
];

export interface HalfEvenVector {
  readonly label: string;
  readonly amountMinor: bigint;
  readonly lineCurrency: CurrencyCode;
  readonly reportingCurrency: CurrencyCode;
  readonly fxRate: string;
  readonly expectedReportingMinor: bigint;
}

export const HALF_EVEN_PARITY_VECTORS: readonly HalfEvenVector[] = [
  {
    label: 'positive odd midpoint +2796397.5 -> +2796398 (even)',
    amountMinor: 100_05n,
    lineCurrency: 'USD',
    reportingCurrency: 'PKR',
    fxRate: '279.5',
    expectedReportingMinor: 27_963_98n,
  },
  {
    label: 'negative odd midpoint -2796397.5 -> -2796398 (even)',
    amountMinor: -100_05n,
    lineCurrency: 'USD',
    reportingCurrency: 'PKR',
    fxRate: '279.5',
    expectedReportingMinor: -27_963_98n,
  },
  {
    label: 'positive even midpoint +2795838.5 -> +2795838 (even)',
    amountMinor: 100_03n,
    lineCurrency: 'USD',
    reportingCurrency: 'PKR',
    fxRate: '279.5',
    expectedReportingMinor: 27_958_38n,
  },
  {
    label: 'negative even midpoint -2795838.5 -> -2795838 (even)',
    amountMinor: -100_03n,
    lineCurrency: 'USD',
    reportingCurrency: 'PKR',
    fxRate: '279.5',
    expectedReportingMinor: -27_958_38n,
  },
  {
    label: 'JPY (0 decimals) -> PKR (2 decimals)',
    amountMinor: 1_000n,
    lineCurrency: 'JPY',
    reportingCurrency: 'PKR',
    fxRate: '1.85',
    expectedReportingMinor: 1_850_00n,
  },
  {
    label: 'KWD (3 decimals) -> PKR (2 decimals)',
    amountMinor: 1_000n,
    lineCurrency: 'KWD',
    reportingCurrency: 'PKR',
    fxRate: '905.125',
    expectedReportingMinor: 90_512n, // 90512.5 -> 90512 (even!)
  },
];
