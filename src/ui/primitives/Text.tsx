import React from 'react';
import { Text as RNText, type TextProps as RNTextProps } from 'react-native';

import { useTheme } from '@/ui/theme';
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

function toneColor(tone: TextTone): string {
  switch (tone) {
    case 'primary': return colors.text.primary;
    case 'secondary': return colors.text.secondary;
    case 'tertiary': return colors.text.tertiary;
    case 'disabled': return colors.text.disabled;
    case 'accent': return colors.accent.primary;
    case 'onAccent': return colors.text.onAccent;
    case 'income': return colors.semantic.income;
    case 'expense': return colors.semantic.expense;
    case 'transfer': return colors.semantic.transfer;
    case 'warning': return colors.semantic.warning;
    case 'danger': return colors.semantic.danger;
  }
}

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
  const { resolvedTheme } = useTheme();
  void resolvedTheme;
  return (
    <RNText
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      style={[
        typography[variant],
        { color: toneColor(tone), flexShrink: 1 },
        align ? { textAlign: align } : undefined,
        style,
      ]}
      {...rest}
    />
  );
}
