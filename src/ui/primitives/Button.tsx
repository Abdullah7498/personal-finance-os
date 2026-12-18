import * as Haptics from 'expo-haptics';
import React from 'react';
import {
  Pressable,
  StyleSheet,
  type GestureResponderEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { Text, type TextTone } from '@/ui/primitives/Text';
import { useThemedStyles } from '@/ui/theme';
import { colors, layout, radii, spacing } from '@/ui/tokens';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  label: string;
  variant?: ButtonVariant;
  haptic?: boolean;
  fullWidth?: boolean;
  style?: StyleProp<ViewStyle>;
}

const LABEL_TONE: Record<ButtonVariant, TextTone> = {
  primary: 'onAccent',
  secondary: 'primary',
  ghost: 'primary',
  danger: 'danger',
};

export function Button({
  label,
  variant = 'primary',
  haptic = true,
  fullWidth = false,
  disabled = false,
  onPress,
  style,
  ...rest
}: ButtonProps) {
  const styles = useThemedStyles(createStyles);
  const pressedStyles = useThemedStyles(createPressedStyles);
  const handlePress = (event: GestureResponderEvent) => {
    if (haptic && !disabled) {
      void Haptics.selectionAsync();
    }
    onPress?.(event);
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.base,
        styles[variant],
        fullWidth ? styles.fullWidth : undefined,
        pressed && !disabled ? pressedStyles[variant] : undefined,
        disabled ? styles.disabled : undefined,
        style,
      ]}
      {...rest}
    >
      <Text variant="bodyMedium" tone={disabled ? 'disabled' : LABEL_TONE[variant]}>
        {label}
      </Text>
    </Pressable>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
    base: {
      minHeight: layout.minTouchTarget,
      minWidth: layout.minTouchTarget,
      paddingHorizontal: spacing[5],
      paddingVertical: spacing[3],
      borderRadius: radii.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fullWidth: {
      width: '100%',
    },
    primary: {
      backgroundColor: colors.accent.action,
    },
    secondary: {
      backgroundColor: colors.bg.surface2,
    },
    ghost: {
      backgroundColor: 'transparent',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border.hairline,
    },
    danger: {
      backgroundColor: colors.semantic.dangerSubtle,
    },
    disabled: {
      opacity: 0.5,
    },
  });
}

function createPressedStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
    primary: {
      backgroundColor: colors.accent.actionPressed,
    },
    secondary: {
      backgroundColor: colors.bg.surface3,
    },
    ghost: {
      backgroundColor: colors.bg.surface2,
    },
    danger: {
      opacity: 0.8,
    },
  });
}
