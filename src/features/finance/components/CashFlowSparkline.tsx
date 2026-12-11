import React from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, { Line, Rect } from 'react-native-svg';

import type { DailyCashFlowBucket } from '@/data/localRuntime';
import { Text } from '@/ui/primitives';
import { colors, spacing } from '@/ui/tokens';

export interface CashFlowSparklineProps {
  readonly buckets: readonly DailyCashFlowBucket[];
  readonly privacyHidden: boolean;
}

const CHART_HEIGHT = 76;
const CHART_WIDTH = 308;
const TOP_PAD = 6;
const USABLE_HEIGHT = CHART_HEIGHT - TOP_PAD - 2;

export function CashFlowSparkline({ buckets, privacyHidden }: CashFlowSparklineProps) {
  let maxMinor = 0n;
  for (const b of buckets) {
    if (b.expenseMinor > maxMinor) maxMinor = b.expenseMinor;
    if (b.incomeMinor > maxMinor) maxMinor = b.incomeMinor;
  }

  if (maxMinor === 0n) {
    return (
      <View style={styles.emptyWrap}>
        <Text variant="caption" tone="tertiary">
          Daily activity over the last 14 days will appear here once entries are logged.
        </Text>
      </View>
    );
  }

  const slotCount = buckets.length;
  const slotWidth = CHART_WIDTH / slotCount;
  const barWidth = 6;
  const firstLabel = buckets[0]?.dayOfMonth ?? '';
  const midLabel = buckets[Math.floor(slotCount / 2)]?.dayOfMonth ?? '';

  return (
    <View style={styles.container}>
      <Svg
        width="100%"
        height={CHART_HEIGHT}
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        accessibilityLabel="14-day income and spending chart"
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
          y1={CHART_HEIGHT - 1}
          x2={CHART_WIDTH}
          y2={CHART_HEIGHT - 1}
          stroke={colors.border.hairline}
          strokeWidth={1}
        />

        {buckets.map((bucket, idx) => {
          const baseX = idx * slotWidth + (slotWidth - barWidth * 2 - 2) / 2;

          const expHeight = privacyHidden
            ? bucket.expenseMinor > 0n
              ? 18
              : 0
            : bucket.expenseMinor > 0n
              ? Math.max(4, Number((bucket.expenseMinor * BigInt(USABLE_HEIGHT)) / maxMinor))
              : 0;

          const incHeight = privacyHidden
            ? bucket.incomeMinor > 0n
              ? 28
              : 0
            : bucket.incomeMinor > 0n
              ? Math.max(4, Number((bucket.incomeMinor * BigInt(USABLE_HEIGHT)) / maxMinor))
              : 0;

          return (
            <React.Fragment key={bucket.localDate}>
              {incHeight > 0 ? (
                <Rect
                  x={baseX}
                  y={CHART_HEIGHT - 2 - incHeight}
                  width={barWidth}
                  height={incHeight}
                  rx={3}
                  fill={colors.accent.primary}
                />
              ) : null}
              {expHeight > 0 ? (
                <Rect
                  x={baseX + barWidth + 2}
                  y={CHART_HEIGHT - 2 - expHeight}
                  width={barWidth}
                  height={expHeight}
                  rx={3}
                  fill={colors.text.secondary}
                  opacity={0.75}
                />
              ) : null}
            </React.Fragment>
          );
        })}
      </Svg>

      <View style={styles.axisRow}>
        <Text variant="caption" tone="tertiary">
          Day {firstLabel}
        </Text>
        <Text variant="caption" tone="tertiary">
          Day {midLabel}
        </Text>
        <Text variant="caption" tone="tertiary">
          Today
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing[2],
  },
  emptyWrap: {
    paddingVertical: spacing[3],
  },
  axisRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
});
