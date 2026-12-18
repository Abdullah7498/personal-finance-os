import { useThemedStyles } from '@/ui/theme';
import React, { useState } from 'react';
import { Check, ChevronDown, ChevronUp, LockKeyhole } from 'lucide-react-native';
import { useRouter, type Href } from 'expo-router';
import { Alert, Keyboard, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { createMoney, formatMoneyParts, parseMoneyInput } from '@/core/money';
import type { Uuid } from '@/core/ids';
import { useFinance } from '@/features/finance/FinanceProvider';
import { Button, Surface, Text } from '@/ui/primitives';
import { FeaturePage } from '@/ui/primitives/FeaturePage';
import { colors, radii, spacing } from '@/ui/tokens';

export function ReservationsScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { snapshot, releaseReservation, privacyHidden } = useFinance();
  const openForm = () => router.push('/reservation/new' as Href);
  return (
    <FeaturePage title="Reserved money">
      <View style={styles.heading}>
        <Text tone="secondary" style={styles.flex}>
          Money set aside in your accounts.
        </Text>
        {snapshot && <Button label="Create" onPress={openForm} />}
      </View>
      {!snapshot ? (
        <Text>Open your ledger first.</Text>
      ) : snapshot.reservations.length === 0 ? (
        <Surface radius="md" padding={4} style={styles.group}>
          <LockKeyhole size={24} color={colors.accent.primary} />
          <Text variant="sectionTitle">No reserved funds yet</Text>
          <Text tone="secondary">
            Create a reservation to keep money available for a specific purpose.
          </Text>
        </Surface>
      ) : (
        snapshot.reservations.map((r) => {
          const account = snapshot.accountsById.get(r.accountId);
          return (
            <Surface key={r.id} radius="md" padding={4} style={styles.group}>
              <Text variant="sectionTitle">{r.name}</Text>
              <Text>
                {account
                  ? (privacyHidden
                      ? '••••'
                      : formatMoneyParts(createMoney(r.amountMinor, account.currency)).formatted) +
                    ' · ' +
                    account.name
                  : 'Account unavailable'}
              </Text>
              {r.remindOn && <Text tone="secondary">Reminder {r.remindOn}</Text>}
              <Button
                label="Release funds"
                variant="secondary"
                onPress={() =>
                  Alert.alert(
                    'Release reserved funds?',
                    'This makes the money available to spend again.',
                    [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Release', onPress: () => releaseReservation(r.id) },
                    ],
                  )
                }
              />
            </Surface>
          );
        })
      )}
    </FeaturePage>
  );
}

export function CreateReservationScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { snapshot, createReservation, privacyHidden } = useFinance();
  const [accountId, setAccountId] = useState<Uuid | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [error, setError] = useState('');
  if (!snapshot)
    return (
      <FeaturePage title="Reserved money">
        <Text>Open your ledger first.</Text>
      </FeaturePage>
    );
  const accounts = snapshot.assetAccounts.filter((a) =>
    ['cash', 'bank', 'mobile_wallet', 'savings'].includes(a.account.kind),
  );
  const selected = accounts.find((a) => a.account.id === accountId) ?? accounts[0];
  const reserved = (id: Uuid) =>
    snapshot.reservations.filter((r) => r.accountId === id).reduce((n, r) => n + r.amountMinor, 0n);
  const money = (minor: bigint, currency: typeof snapshot.ledger.reportingCurrency) =>
    privacyHidden ? '••••' : formatMoneyParts(createMoney(minor, currency)).formatted;

  function save() {
    try {
      if (!selected) throw new Error('Create a cash or bank account first.');
      createReservation({
        accountId: selected.account.id,
        name,
        amountMinor: parseMoneyInput(amount, selected.account.currency).amountMinor,
        remindOn: date.trim() || null,
      });
      setName('');
      setAmount('');
      setDate('');
      setError('');
      Keyboard.dismiss();
      router.back();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reserve money.');
    }
  }

  return (
    <FeaturePage title="Create reservation">
      <Surface radius="md" padding={4} style={styles.group}>
        <Text tone="secondary">Set money aside in an account until you release it.</Text>
        <Text variant="caption" tone="secondary">
          Account
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Choose account"
          accessibilityState={{ expanded: accountOpen, disabled: !selected }}
          disabled={!selected}
          onPress={() => setAccountOpen(!accountOpen)}
          style={styles.account}
        >
          <View style={styles.accountRow}>
            <Text variant="bodyMedium">{selected?.account.name ?? 'Choose an account'}</Text>
            {accountOpen ? (
              <ChevronUp size={20} color={colors.text.secondary} />
            ) : (
              <ChevronDown size={20} color={colors.text.secondary} />
            )}
          </View>
          {selected && (
            <Text variant="subhead" tone="secondary">
              Available{' '}
              {money(
                selected.balance.totalBalance.amountMinor - reserved(selected.account.id),
                selected.account.currency,
              )}
            </Text>
          )}
        </Pressable>
        {accountOpen &&
          accounts.map((a) => (
            <Pressable
              key={a.account.id}
              onPress={() => {
                setAccountId(a.account.id);
                setAccountOpen(false);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: selected?.account.id === a.account.id }}
              style={[styles.account, selected?.account.id === a.account.id && styles.selected]}
            >
              <View style={styles.accountRow}>
                <Text variant="bodyMedium">{a.account.name}</Text>
                {selected?.account.id === a.account.id && (
                  <Check size={18} color={colors.accent.primary} />
                )}
              </View>
              <Text variant="subhead" tone="secondary">
                Available{' '}
                {money(
                  a.balance.totalBalance.amountMinor - reserved(a.account.id),
                  a.account.currency,
                )}
              </Text>
            </Pressable>
          ))}
        {!accounts.length && <Text tone="secondary">Create an eligible account first.</Text>}
        <TextInput
          style={styles.input}
          value={name}
          onChangeText={setName}
          placeholder="Purpose, e.g. IELTS"
          placeholderTextColor={colors.text.tertiary}
          maxLength={60}
          accessibilityLabel="Purpose"
        />
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={setAmount}
          placeholder="Amount"
          placeholderTextColor={colors.text.tertiary}
          keyboardType="decimal-pad"
          accessibilityLabel="Amount"
        />
        <TextInput
          style={styles.input}
          value={date}
          onChangeText={setDate}
          placeholder="Reminder date YYYY-MM-DD (optional)"
          placeholderTextColor={colors.text.tertiary}
          accessibilityLabel="Reminder date"
        />
        {!!error && <Text tone="danger">{error}</Text>}
        <Button label="Reserve funds" disabled={!selected} onPress={save} />
      </Surface>
    </FeaturePage>
  );
}
function createStyles(_isDark: boolean) {
  return StyleSheet.create({
    group: { gap: spacing[3] },
    heading: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
    flex: { flex: 1 },
    input: {
      minHeight: 48,
      borderWidth: 1,
      borderColor: colors.border.hairline,
      borderRadius: radii.sm,
      paddingHorizontal: spacing[3],
      color: colors.text.primary,
    },
    account: {
      padding: spacing[3],
      borderWidth: 1,
      borderColor: colors.border.hairline,
      borderRadius: radii.sm,
    },
    accountRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    selected: { borderColor: colors.accent.primary, backgroundColor: colors.bg.surface2 },
  });
}
