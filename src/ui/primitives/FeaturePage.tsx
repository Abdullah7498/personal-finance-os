import { useThemedStyles } from '@/ui/theme';
import React, { useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';
import { ArrowLeft } from 'lucide-react-native';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, spacing } from '@/ui/tokens';
import { Text } from './Text';
import { KeyboardAwareScrollView } from './KeyboardAwareScrollView';

export function FeaturePage({
  title,
  children,
  footer,
  scrollToEndKey,
}: React.PropsWithChildren<{ title: string; footer?: React.ReactNode; scrollToEndKey?: unknown }>) {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const nearBottom = useRef(true);
  useEffect(() => {
    if (scrollToEndKey === undefined) return;
    nearBottom.current = true;
    scroll.current?.scrollToEnd({ animated: true });
  }, [scrollToEndKey]);
  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView style={styles.flex} behavior={footer ? 'padding' : undefined}>
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Go back"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))}
            style={styles.back}
          >
            <ArrowLeft color={colors.text.primary} size={22} />
          </Pressable>
          <Text variant="screenTitle">{title}</Text>
        </View>
        <KeyboardAwareScrollView
          avoidKeyboard={!footer}
          ref={scroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.content}
          onLayout={() => {
            if (footer && nearBottom.current) scroll.current?.scrollToEnd({ animated: false });
          }}
          onContentSizeChange={() => {
            if (footer && nearBottom.current) scroll.current?.scrollToEnd({ animated: false });
          }}
          onScroll={({ nativeEvent: e }) => {
            nearBottom.current =
              e.contentSize.height - e.layoutMeasurement.height - e.contentOffset.y < 100;
          }}
          scrollEventThrottle={16}
        >
          {children}
        </KeyboardAwareScrollView>
        {footer ? <View style={styles.footer}>{footer}</View> : null}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function createStyles(_isDark: boolean) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg.canvas },
    flex: { flex: 1 },
    footer: {
      padding: spacing[3],
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border.hairline,
      backgroundColor: colors.bg.canvas,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing[2],
      paddingHorizontal: spacing[4],
      paddingTop: spacing[2],
    },
    back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    content: { padding: spacing[4], gap: spacing[4], paddingBottom: spacing[10] },
  });
}
