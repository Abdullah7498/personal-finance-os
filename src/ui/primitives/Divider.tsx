import React from 'react';
import { StyleSheet, View } from 'react-native';

import { colors, spacing } from '@/ui/tokens';

export interface DividerProps {
  insetLeft?: number;
}

export function Divider({ insetLeft = spacing[4] }: DividerProps) {
  return <View style={[styles.line, insetLeft > 0 ? { marginLeft: insetLeft } : undefined]} />;
}

const styles = StyleSheet.create({
  line: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border.hairline,
  },
});
