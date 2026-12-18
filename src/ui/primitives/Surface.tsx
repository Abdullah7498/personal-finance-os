import React from 'react';
import { StyleSheet, View, type ViewProps } from 'react-native';

import { useTheme } from '@/ui/theme';
import { colors, radii, spacing } from '@/ui/tokens';

export type SurfaceLevel = keyof typeof colors.bg;
export type RadiusKey = keyof typeof radii;
export type SpacingKey = keyof typeof spacing;

export interface SurfaceProps extends ViewProps {
  level?: SurfaceLevel;
  radius?: RadiusKey;
  padding?: SpacingKey;
  hairlineBorder?: boolean;
}

export function Surface({
  level = 'surface1',
  radius,
  padding,
  hairlineBorder = false,
  style,
  ...rest
}: SurfaceProps) {
  const { resolvedTheme } = useTheme();
  void resolvedTheme;
  return (
    <View
      style={[
        { backgroundColor: colors.bg[level] },
        radius ? { borderRadius: radii[radius] } : undefined,
        padding ? { padding: spacing[padding] } : undefined,
        hairlineBorder
          ? {
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.border.hairline,
            }
          : undefined,
        style,
      ]}
      {...rest}
    />
  );
}
