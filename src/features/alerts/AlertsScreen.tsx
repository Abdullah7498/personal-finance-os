import { useThemedStyles } from '@/ui/theme';
import React, { useEffect, useState } from 'react';
import { Switch, StyleSheet, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { useFinance } from '@/features/finance/FinanceProvider';
import { Button, Surface, Text } from '@/ui/primitives';
import { FeaturePage } from '@/ui/primitives/FeaturePage';
import { spacing } from '@/ui/tokens';
import { deriveFinanceAlerts } from './financeAlerts';
import { remindersEnabled, setRemindersEnabled, syncLocalReminders } from './localReminders';

export function AlertsScreen() {
  const styles = useThemedStyles(createStyles);
  const { snapshot } = useFinance();
  const router = useRouter();
  const [enabled, setEnabled] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    void remindersEnabled()
      .then(setEnabled)
      .catch(() => undefined);
  }, []);
  async function toggle(value: boolean) {
    try {
      const ok = await setRemindersEnabled(value);
      if (!ok) {
        setMessage('Allow notifications in device settings to enable reminders.');
        return;
      }
      setEnabled(value);
      setMessage('');
      if (snapshot) await syncLocalReminders(snapshot);
    } catch {
      setMessage('Could not update device reminders.');
    }
  }
  const alerts = snapshot ? deriveFinanceAlerts(snapshot) : [];
  return (
    <FeaturePage title="Alerts">
      <Surface radius="md" padding={4} style={styles.group}>
        <View style={styles.row}>
          <View style={styles.flex}>
            <Text variant="sectionTitle">Device reminders</Text>
            <Text variant="subhead" tone="secondary">
              New alerts while the app is open, daily at 9 AM, and on goal or reservation reminder dates.
            </Text>
          </View>
          <Switch
            accessibilityLabel="Enable device reminders"
            value={enabled}
            onValueChange={(v) => void toggle(v)}
          />
        </View>
        {!!message && <Text tone="danger">{message}</Text>}
      </Surface>
      <Text variant="sectionTitle">Current alerts</Text>
      {alerts.length === 0 && (
        <Text tone="secondary">
          No alerts right now. Budget warnings and upcoming goals appear here.
        </Text>
      )}
      {alerts.map((a) => (
        <Surface key={a.id} radius="md" padding={4} style={styles.group}>
          <Text variant="bodyMedium">{a.title}</Text>
          <Text tone="secondary">{a.detail}</Text>
          <Button label="Review" variant="secondary" onPress={() => router.push(a.route as Href)} />
        </Surface>
      ))}
      <Text variant="subhead" tone="secondary">
        Reminders are local to this device. Delivery depends on device notification settings.
      </Text>
    </FeaturePage>
  );
}
function createStyles(_isDark: boolean) {
  return StyleSheet.create({
    group: { gap: spacing[3] },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
    flex: { flex: 1 },
  });
}
