import { useRouter } from 'expo-router';
import { ArrowLeft, Cloud, Lock, Mail, ShieldCheck, User as UserIcon } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useFinance } from '@/features/finance/FinanceProvider';
import { fetchAuthProviderCapabilities } from '@/services/auth';
import { Button, Surface, Text } from '@/ui/primitives';
import { colors, radii, spacing } from '@/ui/tokens';

export function LoginScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { signInWithEmail, signUpWithEmail, signInWithGoogle } = useFinance();

  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmationNotice, setConfirmationNotice] = useState<string | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAuthProviderCapabilities().then((caps) => {
      if (!cancelled) {
        setGoogleEnabled(caps.googleEnabled);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSubmit() {
    setErrorMessage(null);
    setConfirmationNotice(null);
    setSubmitting(true);
    try {
      if (mode === 'signin') {
        const res = await signInWithEmail(email, password);
        if (!res.ok) {
          setErrorMessage(res.errorMessage ?? 'Sign in failed.');
          return;
        }
        router.replace('/(tabs)');
        return;
      }

      const res = await signUpWithEmail(email, password, displayName);
      if (!res.ok) {
        setErrorMessage(res.errorMessage ?? 'Unable to create account.');
        return;
      }
      if (res.needsEmailConfirmation) {
        setConfirmationNotice(
          'Account created! Please check your email inbox and click the confirmation link before signing in.',
        );
        setMode('signin');
        setPassword('');
        return;
      }
      router.replace('/(tabs)');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGooglePress() {
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const res = await signInWithGoogle();
      if (!res.ok) {
        setErrorMessage(res.errorMessage ?? 'Google sign-in failed.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleContinueOffline() {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)');
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingTop: insets.top + spacing[3], paddingBottom: insets.bottom + spacing[6] },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.topRow}>
          <Pressable
            onPress={handleContinueOffline}
            accessibilityRole="button"
            accessibilityLabel="Back"
            style={styles.backBtn}
          >
            <ArrowLeft size={20} color={colors.text.primary} />
          </Pressable>
        </View>

        <View style={styles.hero}>
          <View style={styles.badge}>
            <Cloud size={14} color={colors.accent.primary} />
            <Text variant="caption" tone="accent">
              ENCRYPTED CLOUD SYNC
            </Text>
          </View>
          <Text variant="screenTitle" style={styles.heading}>
            {mode === 'signin' ? 'Sign in to Personal Finance OS' : 'Create your cloud account'}
          </Text>
          <Text variant="body" tone="secondary">
            Your local SQLCipher vault stays encrypted on-device and syncs seamlessly across devices
            when online.
          </Text>
        </View>

        <View style={styles.modeSwitch}>
          <Pressable
            onPress={() => {
              setMode('signin');
              setErrorMessage(null);
            }}
            style={[styles.modeTab, mode === 'signin' && styles.modeTabActive]}
            accessibilityRole="button"
            accessibilityLabel="Sign In tab"
          >
            <Text variant="caption" tone={mode === 'signin' ? 'onAccent' : 'secondary'}>
              Sign In
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setMode('signup');
              setErrorMessage(null);
            }}
            style={[styles.modeTab, mode === 'signup' && styles.modeTabActive]}
            accessibilityRole="button"
            accessibilityLabel="Create Account tab"
          >
            <Text variant="caption" tone={mode === 'signup' ? 'onAccent' : 'secondary'}>
              Create Account
            </Text>
          </Pressable>
        </View>

        {confirmationNotice ? (
          <Surface level="surface2" radius="md" padding={4} style={styles.noticeCard}>
            <ShieldCheck size={18} color={colors.accent.primary} />
            <Text variant="body" style={styles.noticeText}>
              {confirmationNotice}
            </Text>
          </Surface>
        ) : null}

        {errorMessage ? (
          <Surface level="surface2" radius="md" padding={4} style={styles.errorCard}>
            <Text variant="body" tone="danger">
              {errorMessage}
            </Text>
          </Surface>
        ) : null}

        <Surface level="surface1" radius="md" padding={5} style={styles.formCard}>
          {mode === 'signup' ? (
            <View style={styles.fieldGroup}>
              <Text variant="caption" tone="secondary">
                DISPLAY NAME (OPTIONAL)
              </Text>
              <View style={styles.inputWrap}>
                <UserIcon size={16} color={colors.text.tertiary} />
                <TextInput
                  value={displayName}
                  onChangeText={setDisplayName}
                  placeholder="Abdullah"
                  placeholderTextColor={colors.text.tertiary}
                  style={styles.input}
                  autoCapitalize="words"
                />
              </View>
            </View>
          ) : null}

          <View style={styles.fieldGroup}>
            <Text variant="caption" tone="secondary">
              EMAIL ADDRESS
            </Text>
            <View style={styles.inputWrap}>
              <Mail size={16} color={colors.text.tertiary} />
              <TextInput
                value={email}
                onChangeText={setEmail}
                placeholder="you@example.com"
                placeholderTextColor={colors.text.tertiary}
                style={styles.input}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </View>

          <View style={styles.fieldGroup}>
            <Text variant="caption" tone="secondary">
              PASSWORD
            </Text>
            <View style={styles.inputWrap}>
              <Lock size={16} color={colors.text.tertiary} />
              <TextInput
                value={password}
                onChangeText={setPassword}
                placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
                placeholderTextColor={colors.text.tertiary}
                style={styles.input}
                secureTextEntry
                autoCapitalize="none"
              />
            </View>
          </View>

          <Button
            label={
              submitting ? 'Please wait...' : mode === 'signin' ? 'Sign In' : 'Create Cloud Account'
            }
            onPress={() => void handleSubmit()}
            disabled={submitting}
          />

          {googleEnabled ? (
            <Button
              label="Continue with Google"
              variant="secondary"
              onPress={() => void handleGooglePress()}
              disabled={submitting}
            />
          ) : null}
        </Surface>

        <View style={styles.offlineFooter}>
          <Button
            label="Continue offline without an account"
            variant="ghost"
            onPress={handleContinueOffline}
          />
          <Text variant="caption" tone="tertiary" style={styles.offlineHint}>
            Offline mode stores all ledgers, accounts, and receipts in an encrypted on-device
            SQLCipher database. You can claim it into an account later anytime.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  content: {
    paddingHorizontal: spacing[4],
    gap: spacing[4],
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hero: {
    gap: spacing[2],
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingHorizontal: spacing[3],
    paddingVertical: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  heading: {
    marginTop: spacing[1],
  },
  modeSwitch: {
    flexDirection: 'row',
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.md,
    padding: 4,
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  modeTab: {
    flex: 1,
    paddingVertical: spacing[2],
    borderRadius: radii.sm,
    alignItems: 'center',
  },
  modeTabActive: {
    backgroundColor: colors.accent.primary,
  },
  noticeCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing[2],
    borderWidth: 1,
    borderColor: colors.accent.primary,
  },
  noticeText: {
    flex: 1,
  },
  errorCard: {
    borderWidth: 1,
    borderColor: colors.semantic.danger,
  },
  formCard: {
    gap: spacing[3],
  },
  fieldGroup: {
    gap: spacing[1],
  },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    backgroundColor: colors.bg.canvas,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    paddingHorizontal: spacing[3],
    minHeight: 48,
  },
  input: {
    flex: 1,
    color: colors.text.primary,
    fontSize: 15,
  },
  offlineFooter: {
    gap: spacing[2],
    alignItems: 'center',
  },
  offlineHint: {
    textAlign: 'center',
    paddingHorizontal: spacing[4],
  },
});
