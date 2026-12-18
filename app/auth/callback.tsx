import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useFinance } from '@/features/finance/FinanceProvider';
import type { AuthActionResult } from '@/services/auth';
import { Button, Text } from '@/ui/primitives';
import { colors, spacing } from '@/ui/tokens';

export default function AuthCallbackScreen() {
  const { code } = useLocalSearchParams<{ code?: string }>();
  const { completeAuthCallback } = useFinance();
  const router = useRouter();
  const exchange = useRef<Promise<AuthActionResult> | null>(null);
  const [failed, setFailed] = useState(!code || typeof code !== 'string');

  useEffect(() => {
    let active = true;
    if (!code || typeof code !== 'string') {
      return;
    }
    // Reuse the exchange if the effect runs again. PKCE codes are single-use.
    exchange.current ??= completeAuthCallback(`pfos://auth/callback?code=${encodeURIComponent(code)}`);
    void exchange.current.then(
      (result) => {
        if (!active) return;
        if (result.ok && result.session) {
          router.replace('/(tabs)');
        } else {
          setFailed(true);
        }
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [code, completeAuthCallback, router]);

  return (
    <SafeAreaView style={styles.root}>
      {failed ? (
        <>
          <Text variant="screenTitle" align="center">Sign in to continue</Text>
          <Text tone="secondary" align="center">
            This link couldn’t sign you in. If you verified your email, sign in with your email and password.
          </Text>
          <Button label="Go to sign in" onPress={() => router.replace('/auth/login')} />
        </>
      ) : (
        <>
          <ActivityIndicator color={colors.accent.primary} />
          <Text variant="sectionTitle">Signing you in</Text>
        </>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[4],
    padding: spacing[6],
  },
});
