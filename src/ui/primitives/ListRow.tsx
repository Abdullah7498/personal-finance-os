import React, { type ReactNode } from 'react';
import { Pressable, StyleSheet, View, type PressableProps } from 'react-native';

import { Divider } from '@/ui/primitives/Divider';
import { Text } from '@/ui/primitives/Text';
import { useThemedStyles } from '@/ui/theme';
import { colors, layout, radii, spacing } from '@/ui/tokens';

export interface ListRowProps extends Omit<PressableProps, 'children' | 'style'> {
  title: string;
  subtitle?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  showDivider?: boolean;
}

export function ListRow({
  title,
  subtitle,
  leading,
  trailing,
  showDivider = false,
  onPress,
  ...rest
}: ListRowProps) {
  const styles = useThemedStyles(createStyles);
  const content = (
    <View style={styles.row}>
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.middle}>
        <Text variant="body" numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="subhead" tone="secondary" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
    </View>
  );

  return (
    <View>
      {onPress ? (
        <Pressable
          accessibilityRole="button"
          onPress={onPress}
          style={({ pressed }) => [pressed ? styles.pressed : undefined]}
          {...rest}
        >
          {content}
        </Pressable>
      ) : (
        content
      )}
      {showDivider ? <Divider insetLeft={leading ? 68 : spacing[4]} /> : null}
    </View>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  row: {
    minHeight: layout.minTouchTarget + 8,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  leading: {
    width: 40,
    height: 40,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  middle: {
    flex: 1,
    gap: 2,
  },
  trailing: {
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  pressed: {
    backgroundColor: colors.bg.surface2,
  },
  });
}
