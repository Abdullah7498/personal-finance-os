import React from 'react';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '@/ui/theme';
import { colors, spacing } from '@/ui/tokens';

export interface DividerProps {
  insetLeft?: number;
}

export function Divider({ insetLeft = spacing[4] }: DividerProps) {
  const { resolvedTheme } = useTheme();
  void resolvedTheme;
  return (
    <View
      style={[
        { height: StyleSheet.hairlineWidth, backgroundColor: colors.border.hairline },
        insetLeft > 0 ? { marginLeft: insetLeft } : undefined,
      ]}
    />
  );
}
