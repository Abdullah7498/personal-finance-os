import { useThemedStyles } from "@/ui/theme";
import { Layers, Paperclip } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import type { Uuid } from '@/core/ids';
import type { AccountRecord, CategoryRecord, StoredTransaction } from '@/data/repositories';
import { formatTransactionPresentation } from '@/features/finance/formatters';
import { Divider, MoneyText, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing } from '@/ui/tokens';

export interface TransactionRowProps {
  readonly stored: StoredTransaction;
  readonly accountsById: ReadonlyMap<Uuid, AccountRecord>;
  readonly categoriesById: ReadonlyMap<Uuid, CategoryRecord>;
  readonly privacyHidden: boolean;
  readonly hasReceipt?: boolean;
  readonly showDivider?: boolean;
  readonly onPress?: (transactionId: Uuid) => void;
}

export function TransactionRow({
  stored,
  accountsById,
  categoriesById,
  privacyHidden,
  hasReceipt = false,
  showDivider = false,
  onPress,
}: TransactionRowProps) {
  const styles = useThemedStyles(createStyles);
  const vm = formatTransactionPresentation(stored, accountsById, categoriesById);
  const IconComponent = vm.icon;

  const a11ySummary = [vm.title, vm.subtitle, vm.multiAccountBadge].filter(Boolean).join(', ');

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={a11ySummary}
        onPress={onPress ? () => onPress(stored.aggregate.id) : undefined}
        style={({ pressed }) => [styles.row, pressed ? styles.pressed : undefined]}
      >
        <View style={styles.iconBox}>
          <IconComponent color={vm.iconColor} size={19} strokeWidth={1.75} />
        </View>

        <View style={styles.middle}>
          <Text
            variant="body"
            tone={vm.isVoid ? 'tertiary' : 'primary'}
            numberOfLines={1}
            style={vm.isVoid ? styles.voidText : undefined}
          >
            {vm.title}
          </Text>
          {vm.subtitle || vm.multiAccountBadge || hasReceipt ? (
            <View style={styles.subtitleRow}>
              {vm.subtitle ? (
                <Text
                  variant="subhead"
                  tone="secondary"
                  numberOfLines={1}
                  style={styles.subtitleText}
                >
                  {vm.subtitle}
                </Text>
              ) : null}
              {vm.multiAccountBadge ? (
                <View style={styles.splitBadge}>
                  <Layers color={colors.accent.primary} size={11} strokeWidth={2} />
                  <Text
                    variant="caption"
                    tone="accent"
                    numberOfLines={1}
                    style={styles.splitBadgeText}
                  >
                    {vm.multiAccountBadge}
                  </Text>
                </View>
              ) : null}
              {hasReceipt ? (
                <Paperclip
                  color={colors.accent.primary}
                  size={12}
                  strokeWidth={2}
                  accessibilityLabel="Receipt attached"
                />
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={styles.trailing}>
          <MoneyText
            variant="amountRow"
            kind={vm.isVoid ? 'neutral' : vm.signKind}
            currencyLabel={vm.currencyLabel}
            majorFormatted={vm.majorFormatted}
            minorFormatted={vm.minorFormatted}
            privacyHidden={privacyHidden}
            align="right"
            style={vm.isVoid ? styles.voidAmount : undefined}
          />
          {vm.secondaryAmountLabel && !privacyHidden ? (
            <Text variant="caption" tone="tertiary" numberOfLines={1}>
              {vm.secondaryAmountLabel}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {showDivider ? <Divider insetLeft={68} /> : null}
    </View>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  row: {
    minHeight: layout.minTouchTarget + 10,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  pressed: {
    backgroundColor: colors.bg.surface2,
  },
  iconBox: {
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
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  subtitleText: {
    flexShrink: 1,
  },
  splitBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing[2],
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.subtle,
    maxWidth: '100%',
  },
  splitBadgeText: {
    flexShrink: 1,
  },
  trailing: {
    alignItems: 'flex-end',
    justifyContent: 'center',
    gap: 2,
  },
  voidText: {
    textDecorationLine: 'line-through',
  },
  voidAmount: {
    color: colors.text.tertiary,
    textDecorationLine: 'line-through',
  },
  });
}
