import { useThemedStyles } from "@/ui/theme";
import { Link } from 'expo-router';
import React from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, Text } from '@/ui/primitives';
import { colors, spacing } from '@/ui/tokens';

export default function NotFoundScreen() {
  const styles = useThemedStyles(createStyles);
  return (
    <View style={styles.root}>
      <Text variant="screenTitle">Page not found</Text>
      <Text variant="body" tone="secondary" align="center">
        This screen does not exist yet.
      </Text>
      <Link href="/" asChild>
        <Button label="Go home" variant="secondary" />
      </Link>
    </View>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing[6],
    gap: spacing[4],
  },
  });
}
