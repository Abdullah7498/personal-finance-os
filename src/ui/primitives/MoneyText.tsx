import React from 'react';
import { Text as RNText, type TextProps as RNTextProps } from 'react-native';

import { colors, typography } from '@/ui/tokens';

export type MoneySignKind = 'neutral' | 'income' | 'expense' | 'transfer';
export type MoneyRole = 'balanceHero' | 'balanceSection' | 'amountRow' | 'subhead';

/**
 * Pure presentation primitive for pre-formatted monetary strings (ADR-0010, design-tokens.md §3.3).
 * Accepts ONLY formatted strings (never floats) and enforces tabular lining figures,
 * calm neutral expense ink, true Unicode minus (U+2212), muted minor suffix, and privacy masking.
 */
export interface MoneyTextProps extends Omit<RNTextProps, 'children'> {
  currencyLabel: string;
  majorFormatted: string;
  minorFormatted?: string;
  kind?: MoneySignKind;
  variant?: MoneyRole;
  privacyHidden?: boolean;
  inverse?: boolean;
  align?: 'left' | 'center' | 'right';
}

const UNICODE_MINUS = '\u2212';

function resolveColor(kind: MoneySignKind): string {
  switch (kind) {
    case 'income':
      return colors.semantic.income;
    case 'transfer':
      return colors.semantic.transfer;
    case 'expense':
      return colors.semantic.expense;
    case 'neutral':
    default:
      return colors.text.primary;
  }
}

function resolvePrefix(kind: MoneySignKind): string {
  if (kind === 'income') {
    return '+';
  }
  if (kind === 'expense') {
    return UNICODE_MINUS;
  }
  return '';
}

export function MoneyText({
  currencyLabel,
  majorFormatted,
  minorFormatted,
  kind = 'neutral',
  variant = 'amountRow',
  privacyHidden = false,
  inverse = false,
  align,
  style,
  accessibilityLabel,
  ...rest
}: MoneyTextProps) {
  const mainColor = inverse ? colors.text.onAccent : resolveColor(kind);
  const prefix = resolvePrefix(kind);
  const roleStyle = typography[variant];
  const isHero = variant === 'balanceHero';

  if (privacyHidden) {
    return (
      <RNText
        accessibilityLabel={accessibilityLabel ?? 'Amount hidden'}
        maxFontSizeMultiplier={1.3}
        style={[
          roleStyle,
          { color: mainColor, flexShrink: 1 },
          align ? { textAlign: align } : undefined,
          style,
        ]}
        {...rest}
      >
        {'\u2022\u2022\u2022\u2022\u2022\u2022'}
      </RNText>
    );
  }

  return (
    <RNText
      accessibilityLabel={
        accessibilityLabel ??
        `${prefix}${currencyLabel} ${majorFormatted}${minorFormatted ? `.${minorFormatted}` : ''}`
      }
      maxFontSizeMultiplier={1.3}
      style={[
        roleStyle,
        { color: mainColor, flexShrink: 1 },
        align ? { textAlign: align } : undefined,
        style,
      ]}
      {...rest}
    >
      {prefix}
      <RNText
        style={
          isHero
            ? {
                color: inverse ? colors.text.onAccent : colors.text.secondary,
                fontSize: Math.round(roleStyle.fontSize * 0.65),
              }
            : undefined
        }
      >
        {currencyLabel}{' '}
      </RNText>
      {majorFormatted}
      {minorFormatted ? (
        <RNText style={{ color: inverse ? colors.text.onAccent : colors.text.tertiary }}>
          .{minorFormatted}
        </RNText>
      ) : null}
    </RNText>
  );
}
