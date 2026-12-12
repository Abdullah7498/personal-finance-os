/**
 * Presentation formatters & icon/color resolvers for M6 mobile screens.
 * Strictly respects ADR-0010 (zero float math) and design-tokens.md copy rules
 * (sentence case, true Unicode minus, no middle-dot chains, no ALL-CAPS eyebrows).
 */
import {
  ArrowLeftRight,
  Banknote,
  BookOpen,
  Briefcase,
  Building2,
  Car,
  Circle,
  CreditCard,
  Heart,
  Home,
  Landmark,
  Laptop,
  PiggyBank,
  PlusCircle,
  RotateCcw,
  ShoppingBag,
  ShoppingCart,
  Smartphone,
  TrendingUp,
  Utensils,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react-native';

import { getCurrency, type CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import { absBigInt, createMoney, formatMoneyParts, type Money } from '@/core/money';
import type { AccountRecord, CategoryRecord, StoredTransaction } from '@/data/repositories';
import { formatUtcDateToIso, shiftIsoDate } from '@/data/localRuntime';
import {
  summarizeTransactionLegs,
  type AccountKind,
  type TransactionType,
} from '@/domain/transactions';
import type { MoneySignKind } from '@/ui/primitives';
import { colors } from '@/ui/tokens';

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MONTH_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function resolveChartColor(tokenKey: string | null | undefined): string {
  switch (tokenKey) {
    case 'chart.emerald':
      return colors.chart.emerald;
    case 'chart.teal':
      return colors.chart.teal;
    case 'chart.azure':
      return colors.chart.azure;
    case 'chart.iris':
      return colors.chart.iris;
    case 'chart.orchid':
      return colors.chart.orchid;
    case 'chart.rose':
      return colors.chart.rose;
    case 'chart.amber':
      return colors.chart.amber;
    case 'chart.sand':
      return colors.chart.sand;
    case 'chart.other':
    default:
      return colors.chart.other;
  }
}

export function resolveCategoryIcon(iconKey: string | null | undefined): LucideIcon {
  switch (iconKey) {
    case 'briefcase':
      return Briefcase;
    case 'laptop':
      return Laptop;
    case 'plus-circle':
      return PlusCircle;
    case 'shopping-cart':
      return ShoppingCart;
    case 'utensils':
      return Utensils;
    case 'car':
      return Car;
    case 'zap':
      return Zap;
    case 'home':
      return Home;
    case 'heart':
      return Heart;
    case 'shopping-bag':
      return ShoppingBag;
    case 'book-open':
      return BookOpen;
    case 'circle':
    default:
      return Circle;
  }
}

export function resolveAccountIcon(kind: AccountKind): LucideIcon {
  switch (kind) {
    case 'bank':
      return Landmark;
    case 'mobile_wallet':
      return Smartphone;
    case 'cash':
      return Banknote;
    case 'savings':
      return PiggyBank;
    case 'credit_card':
      return CreditCard;
    case 'investment':
      return TrendingUp;
    case 'loan':
      return Building2;
    case 'other':
    default:
      return Wallet;
  }
}

export function formatAccountKindLabel(kind: AccountKind): string {
  switch (kind) {
    case 'bank':
      return 'Bank';
    case 'mobile_wallet':
      return 'Mobile wallet';
    case 'cash':
      return 'Cash';
    case 'savings':
      return 'Savings';
    case 'credit_card':
      return 'Credit card';
    case 'investment':
      return 'Investment';
    case 'loan':
      return 'Loan';
    case 'other':
    default:
      return 'Other';
  }
}

export function formatTransactionTypeLabel(type: TransactionType): string {
  switch (type) {
    case 'expense':
      return 'Expense';
    case 'income':
      return 'Income';
    case 'transfer':
      return 'Transfer';
    case 'refund':
      return 'Refund';
    case 'opening_balance':
      return 'Opening balance';
    case 'adjustment':
      return 'Adjustment';
  }
}

export function formatMonthHeading(monthKey: string): string {
  const parts = monthKey.split('-');
  const monthIdx = parseInt(parts[1] ?? '1', 10) - 1;
  return MONTH_LONG[monthIdx] ?? monthKey;
}

export function formatMonthYearLabel(monthKey: string): string {
  const parts = monthKey.split('-');
  const year = parts[0] ?? '';
  const monthIdx = parseInt(parts[1] ?? '1', 10) - 1;
  const monthName = MONTH_LONG[monthIdx];
  return monthName && year ? `${monthName} ${year}` : monthKey;
}

export function formatMonthShortLabel(monthKey: string): string {
  const parts = monthKey.split('-');
  const monthIdx = parseInt(parts[1] ?? '1', 10) - 1;
  return MONTH_SHORT[monthIdx] ?? monthKey;
}

export function formatSectionDateLabel(isoDate: string, nowMs = Date.now()): string {
  const today = formatUtcDateToIso(nowMs);
  if (isoDate === today) {
    return 'Today';
  }
  if (isoDate === shiftIsoDate(today, -1)) {
    return 'Yesterday';
  }
  const parts = isoDate.split('-');
  const year = parseInt(parts[0] ?? '2026', 10);
  const monthIdx = parseInt(parts[1] ?? '1', 10) - 1;
  const day = parseInt(parts[2] ?? '1', 10);
  const currentYear = parseInt(today.slice(0, 4), 10);
  const monthName = MONTH_SHORT[monthIdx] ?? parts[1] ?? '';
  return year === currentYear ? `${monthName} ${day}` : `${monthName} ${day}, ${year}`;
}

export interface FormattedTxPresentation {
  readonly title: string;
  readonly subtitle: string;
  readonly multiAccountBadge: string | null;
  readonly splitLegCount: number;
  readonly currencyLabel: string;
  readonly majorFormatted: string;
  readonly minorFormatted: string | undefined;
  readonly secondaryAmountLabel: string | null;
  readonly signKind: MoneySignKind;
  readonly icon: LucideIcon;
  readonly iconColor: string;
  readonly isVoid: boolean;
}

export function formatMoneyForDisplay(money: Money) {
  const parts = formatMoneyParts(createMoney(absBigInt(money.amountMinor), money.currency));
  return {
    currencyLabel: parts.currencyLabel,
    majorFormatted: parts.majorFormatted,
    minorFormatted: parts.minorFormatted,
    isNegative: money.amountMinor < 0n,
    isPositive: money.amountMinor > 0n,
  };
}

export function formatTransactionPresentation(
  stored: StoredTransaction,
  accountsById: ReadonlyMap<Uuid, AccountRecord>,
  categoriesById: ReadonlyMap<Uuid, CategoryRecord>,
): FormattedTxPresentation {
  const tx = stored.aggregate;
  const isVoid = tx.status === 'void';

  if (tx.type === 'transfer' && tx.lines.length === 2) {
    const outLine = tx.lines.find((l) => l.role === 'transfer_out') ?? tx.lines[0]!;
    const inLine = tx.lines.find((l) => l.role === 'transfer_in') ?? tx.lines[1]!;
    const fromAcc = accountsById.get(outLine.accountId);
    const toAcc = accountsById.get(inLine.accountId);
    const outParts = formatMoneyParts(
      createMoney(absBigInt(outLine.amountMinor), outLine.currency),
    );
    const isCrossCurrency = outLine.currency !== inLine.currency;
    const inParts = isCrossCurrency
      ? formatMoneyParts(createMoney(absBigInt(inLine.amountMinor), inLine.currency))
      : null;

    const routeLabel = `${fromAcc?.name ?? 'Account'} to ${toAcc?.name ?? 'Account'}`;
    return {
      title: tx.description ?? routeLabel,
      subtitle: tx.description ? routeLabel : 'Transfer',
      multiAccountBadge: null,
      splitLegCount: 2,
      currencyLabel: outParts.currencyLabel,
      majorFormatted: outParts.majorFormatted,
      minorFormatted: outParts.minorFormatted,
      secondaryAmountLabel: inParts ? `Received ${inParts.formatted}` : null,
      signKind: 'transfer',
      icon: ArrowLeftRight,
      iconColor: colors.semantic.transfer,
      isVoid,
    };
  }

  const primaryLine = tx.lines[0]!;
  const legSummary = summarizeTransactionLegs(tx.lines);
  const account = accountsById.get(primaryLine.accountId);
  const category = primaryLine.categoryId ? categoriesById.get(primaryLine.categoryId) : null;

  const displayMinor = legSummary.allSameCurrency
    ? legSummary.totalNativeMinor
    : legSummary.totalReportingMinor;
  const displayCurrency = legSummary.allSameCurrency
    ? primaryLine.currency
    : primaryLine.reportingCurrency;
  const parts = formatMoneyParts(createMoney(absBigInt(displayMinor), displayCurrency));

  let secondaryAmountLabel: string | null = null;
  if (!legSummary.allSameCurrency) {
    secondaryAmountLabel = `${legSummary.distinctAccountIds.length} currencies`;
  } else if (primaryLine.currency !== primaryLine.reportingCurrency) {
    const repParts = formatMoneyParts(
      createMoney(absBigInt(legSummary.totalReportingMinor), primaryLine.reportingCurrency),
    );
    secondaryAmountLabel = repParts.formatted;
  }

  let signKind: MoneySignKind = 'neutral';
  let icon: LucideIcon = category ? resolveCategoryIcon(category.icon) : Wallet;
  let iconColor = category ? resolveChartColor(category.color) : colors.text.secondary;

  if (tx.type === 'income') {
    signKind = 'income';
  } else if (tx.type === 'expense') {
    signKind = 'expense';
  } else if (tx.type === 'refund') {
    signKind = 'income';
    icon = RotateCcw;
    iconColor = colors.accent.primary;
  } else if (tx.type === 'opening_balance') {
    signKind = displayMinor >= 0n ? 'neutral' : 'expense';
    icon = account ? resolveAccountIcon(account.kind) : Wallet;
    iconColor = colors.text.secondary;
  } else {
    signKind = displayMinor < 0n ? 'expense' : 'income';
  }

  const fallbackTitle =
    category?.name ??
    (tx.type === 'opening_balance' ? 'Opening balance' : formatTransactionTypeLabel(tx.type));

  let multiAccountBadge: string | null = null;
  if (legSummary.isMultiAccount) {
    const firstAccName = accountsById.get(legSummary.distinctAccountIds[0]!)?.name ?? 'Account';
    const extraCount = legSummary.distinctAccountIds.length - 1;
    multiAccountBadge = `${firstAccName} + ${extraCount} more`;
  }

  const subtitleParts: string[] = [];
  if (tx.description && category) {
    subtitleParts.push(category.name);
  }
  if (!legSummary.isMultiAccount) {
    if (account) {
      subtitleParts.push(account.name);
    }
    if (tx.lines.length > 1) {
      subtitleParts.push(`${tx.lines.length} splits`);
    }
  }
  if (isVoid) {
    subtitleParts.push('Void');
  }

  return {
    title: tx.description ?? fallbackTitle,
    subtitle: subtitleParts.join('  '),
    multiAccountBadge,
    splitLegCount: tx.lines.length,
    currencyLabel: parts.currencyLabel,
    majorFormatted: parts.majorFormatted,
    minorFormatted: parts.minorFormatted,
    secondaryAmountLabel,
    signKind,
    icon,
    iconColor,
    isVoid,
  };
}

export function formatCurrencyHint(currency: CurrencyCode): string {
  const def = getCurrency(currency);
  return `${def.code} (${def.symbol})`;
}
