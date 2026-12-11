import React from 'react';
import { StyleSheet, View, type ViewProps } from 'react-native';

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
  return (
    <View
      style={[
        { backgroundColor: colors.bg[level] },
        radius ? { borderRadius: radii[radius] } : undefined,
        padding ? { padding: spacing[padding] } : undefined,
        hairlineBorder ? styles.hairline : undefined,
        style,
      ]}
      {...rest}
    />
  );
}

const styles = StyleSheet.create({
  hairline: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
});
