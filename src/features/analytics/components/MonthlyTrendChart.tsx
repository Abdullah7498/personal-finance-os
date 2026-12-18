import { useThemedStyles } from "@/ui/theme";
import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Svg, { Line, Rect } from 'react-native-svg';

import type { MonthlyTrendPoint } from '@/domain/transactions';
import { formatMonthShortLabel, formatMonthYearLabel } from '@/features/finance/formatters';
import { Text } from '@/ui/primitives';
import { colors, radii, spacing } from '@/ui/tokens';

export interface MonthlyTrendChartProps {
  readonly points: readonly MonthlyTrendPoint[];
  readonly selectedMonthKey: string | null;
  readonly privacyHidden: boolean;
  readonly onSelectMonth: (monthKey: string) => void;
}

const CHART_HEIGHT = 112;
const CHART_WIDTH = 312;
const TOP_PAD = 10;
const BOTTOM_PAD = 4;
const USABLE_HEIGHT = CHART_HEIGHT - TOP_PAD - BOTTOM_PAD;

export function MonthlyTrendChart({
  points,
  selectedMonthKey,
  privacyHidden,
  onSelectMonth,
}: MonthlyTrendChartProps) {
  const styles = useThemedStyles(createStyles);
  let maxMinor = 0n;
  for (const pt of points) {
    if (pt.totalIncome.amountMinor > maxMinor) {
      maxMinor = pt.totalIncome.amountMinor;
    }
    const exp = pt.totalExpense.amountMinor > 0n ? pt.totalExpense.amountMinor : 0n;
    if (exp > maxMinor) {
      maxMinor = exp;
    }
  }

  if (maxMinor === 0n) {
    return (
      <View style={styles.emptyWrap}>
        <Text variant="caption" tone="tertiary">
          Six-month income and spending bars will appear once entries are logged.
        </Text>
      </View>
    );
  }

  const slotCount = Math.max(1, points.length);
  const slotWidth = CHART_WIDTH / slotCount;
  const barWidth = 10;
  const barGap = 4;

  return (
    <View style={styles.container}>
      <Svg
        width="100%"
        height={CHART_HEIGHT}
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        accessibilityLabel="Six-month income and spending trend chart"
      >
        <Line
          x1={0}
          y1={TOP_PAD}
          x2={CHART_WIDTH}
          y2={TOP_PAD}
          stroke={colors.border.hairline}
          strokeDasharray="2 4"
          strokeWidth={1}
        />
        <Line
          x1={0}
          y1={TOP_PAD + Math.round(USABLE_HEIGHT / 2)}
          x2={CHART_WIDTH}
          y2={TOP_PAD + Math.round(USABLE_HEIGHT / 2)}
          stroke={colors.border.hairline}
          strokeDasharray="2 4"
          strokeWidth={1}
        />
        <Line
          x1={0}
          y1={CHART_HEIGHT - BOTTOM_PAD}
          x2={CHART_WIDTH}
          y2={CHART_HEIGHT - BOTTOM_PAD}
          stroke={colors.border.hairline}
          strokeWidth={1}
        />

        {points.map((pt, idx) => {
          const isSelected = selectedMonthKey === pt.monthKey;
          const groupWidth = barWidth * 2 + barGap;
          const baseX = idx * slotWidth + (slotWidth - groupWidth) / 2;

          const positiveExpense =
            pt.totalExpense.amountMinor > 0n ? pt.totalExpense.amountMinor : 0n;

          const incHeight = privacyHidden
            ? pt.totalIncome.amountMinor > 0n
              ? 44
              : 0
            : pt.totalIncome.amountMinor > 0n
              ? Math.max(5, Number((pt.totalIncome.amountMinor * BigInt(USABLE_HEIGHT)) / maxMinor))
              : 0;

          const expHeight = privacyHidden
            ? positiveExpense > 0n
              ? 28
              : 0
            : positiveExpense > 0n
              ? Math.max(5, Number((positiveExpense * BigInt(USABLE_HEIGHT)) / maxMinor))
              : 0;

          return (
            <React.Fragment key={pt.monthKey}>
              {isSelected ? (
                <Rect
                  x={idx * slotWidth + 3}
                  y={2}
                  width={slotWidth - 6}
                  height={CHART_HEIGHT - 4}
                  rx={8}
                  fill={colors.accent.subtle}
                />
              ) : null}
              {incHeight > 0 ? (
                <Rect
                  x={baseX}
                  y={CHART_HEIGHT - BOTTOM_PAD - incHeight}
                  width={barWidth}
                  height={incHeight}
                  rx={4}
                  fill={colors.accent.primary}
                  opacity={isSelected || selectedMonthKey === null ? 1 : 0.55}
                />
              ) : null}
              {expHeight > 0 ? (
                <Rect
                  x={baseX + barWidth + barGap}
                  y={CHART_HEIGHT - BOTTOM_PAD - expHeight}
                  width={barWidth}
                  height={expHeight}
                  rx={4}
                  fill={colors.semantic.expense}
                  opacity={isSelected || selectedMonthKey === null ? 0.85 : 0.42}
                />
              ) : null}
            </React.Fragment>
          );
        })}
      </Svg>

      <View style={styles.axisRow}>
        {points.map((pt) => {
          const isSelected = selectedMonthKey === pt.monthKey;
          return (
            <Pressable
              key={pt.monthKey}
              accessibilityRole="button"
              accessibilityLabel={`View ${formatMonthYearLabel(pt.monthKey)} analytics`}
              accessibilityState={{ selected: isSelected }}
              onPress={() => onSelectMonth(pt.monthKey)}
            style={[styles.axisPill, isSelected ? styles.axisPillActive : undefined]}
            >
              <Text variant="caption" tone={isSelected ? 'accent' : 'tertiary'}>
                {formatMonthShortLabel(pt.monthKey)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.legendRow}>
        <View style={styles.legendItem}>
          <View style={[styles.legendDot, { backgroundColor: colors.accent.action }]} />
          <Text variant="caption" tone="tertiary">
            Money in
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View
            style={[styles.legendDot, { backgroundColor: colors.semantic.expense }]}
          />
          <Text variant="caption" tone="tertiary">
            Money out
          </Text>
        </View>
      </View>
    </View>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  container: {
    gap: spacing[2],
  },
  emptyWrap: {
    paddingVertical: spacing[4],
  },
  axisRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing[1],
  },
  axisPill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing[1],
    borderRadius: radii.sm,
  },
  axisPillActive: {
    backgroundColor: colors.accent.subtle,
  },
  legendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[4],
    marginTop: spacing[1],
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1] + 2,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: radii.pill,
  },
  });
}
