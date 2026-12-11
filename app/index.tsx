import { Eye, EyeOff, ShieldCheck, Smartphone, Wallet } from 'lucide-react-native';
import React, { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button, ListRow, MoneyText, Surface, Text } from '@/ui/primitives';
import { colors, spacing } from '@/ui/tokens';

/**
 * Milestone M1 Foundation Showcase Screen.
 * Demonstrates the AMOLED design tokens, Mona Sans tabular numerals, and core UI primitives.
 * No financial logic, database, auth, or sync is wired in M1.
 */
export default function FoundationScreen() {
  const [privacyHidden, setPrivacyHidden] = useState(false);

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <View style={styles.topBar}>
          <Text variant="sectionTitle">Personal Finance OS</Text>
          <Button
            label={privacyHidden ? 'Show' : 'Hide'}
            variant="ghost"
            onPress={() => setPrivacyHidden((prev) => !prev)}
            accessibilityLabel={privacyHidden ? 'Show sample amounts' : 'Hide sample amounts'}
          />
        </View>

        <View style={styles.heroBlock}>
          <Text variant="subhead" tone="secondary">
            Foundation preview
          </Text>
          <MoneyText
            variant="balanceHero"
            currencyLabel="Rs"
            majorFormatted="482,950"
            minorFormatted="00"
            privacyHidden={privacyHidden}
          />
          <MoneyText
            variant="subhead"
            kind="income"
            currencyLabel="Rs"
            majorFormatted="34,200"
            privacyHidden={privacyHidden}
          />
        </View>

        <View style={styles.actionRow}>
          <Button
            label="Primary action"
            variant="primary"
            style={styles.actionBtn}
            onPress={() => {}}
          />
          <Button
            label="Secondary"
            variant="secondary"
            style={styles.actionBtn}
            onPress={() => {}}
          />
        </View>

        <View style={styles.section}>
          <Text variant="sectionTitle" style={styles.sectionHeader}>
            Design system check
          </Text>
          <Surface level="surface1" radius="md">
            <ListRow
              title="Tabular numerals"
              subtitle="Mona Sans, neutral expense ink"
              leading={<Wallet color={colors.accent.primary} size={20} strokeWidth={1.75} />}
              trailing={
                <MoneyText
                  kind="expense"
                  currencyLabel="Rs"
                  majorFormatted="6,420"
                  privacyHidden={privacyHidden}
                />
              }
              showDivider
            />
            <ListRow
              title="Privacy mode"
              subtitle={privacyHidden ? 'Amounts masked' : 'Amounts visible'}
              leading={
                privacyHidden ? (
                  <EyeOff color={colors.text.secondary} size={20} strokeWidth={1.75} />
                ) : (
                  <Eye color={colors.text.secondary} size={20} strokeWidth={1.75} />
                )
              }
              trailing={
                <MoneyText
                  kind="transfer"
                  currencyLabel="Rs"
                  majorFormatted="50,000"
                  privacyHidden={privacyHidden}
                />
              }
              showDivider
            />
            <ListRow
              title="Security baseline"
              subtitle="Auto Backup excluded, local-first M1"
              leading={<ShieldCheck color={colors.accent.primary} size={20} strokeWidth={1.75} />}
              showDivider
            />
            <ListRow
              title="Runtime target"
              subtitle="Expo SDK 58, Android development build"
              leading={<Smartphone color={colors.text.secondary} size={20} strokeWidth={1.75} />}
            />
          </Surface>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  scrollContent: {
    paddingHorizontal: spacing[4],
    paddingTop: spacing[3],
    paddingBottom: spacing[8],
    gap: spacing[6],
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  heroBlock: {
    gap: spacing[2],
    paddingVertical: spacing[2],
  },
  actionRow: {
    flexDirection: 'row',
    gap: spacing[3],
  },
  actionBtn: {
    flex: 1,
  },
  section: {
    gap: spacing[3],
  },
  sectionHeader: {
    paddingHorizontal: spacing[1],
  },
});
