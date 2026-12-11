import React from 'react';
import { Text as RNText, type TextProps as RNTextProps } from 'react-native';

import { colors, typography, type TypographyRole } from '@/ui/tokens';

export type TextTone =
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'disabled'
  | 'accent'
  | 'onAccent'
  | 'income'
  | 'expense'
  | 'transfer'
  | 'warning'
  | 'danger';

const TONE_COLOR: Record<TextTone, string> = {
  primary: colors.text.primary,
  secondary: colors.text.secondary,
  tertiary: colors.text.tertiary,
  disabled: colors.text.disabled,
  accent: colors.accent.primary,
  onAccent: colors.text.onAccent,
  income: colors.semantic.income,
  expense: colors.semantic.expense,
  transfer: colors.semantic.transfer,
  warning: colors.semantic.warning,
  danger: colors.semantic.danger,
};

export interface TextProps extends RNTextProps {
  variant?: TypographyRole;
  tone?: TextTone;
  align?: 'left' | 'center' | 'right';
}

export function Text({
  variant = 'body',
  tone = 'primary',
  align,
  style,
  maxFontSizeMultiplier = 1.4,
  ...rest
}: TextProps) {
  return (
    <RNText
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      style={[
        typography[variant],
        { color: TONE_COLOR[tone] },
        align ? { textAlign: align } : undefined,
        style,
      ]}
      {...rest}
    />
  );
}
