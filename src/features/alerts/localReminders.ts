import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { LedgerSnapshot } from '@/data/localRuntime';
import { deriveFinanceAlerts } from './financeAlerts';

const ENABLED = 'pfos.local_reminders.enabled';
const PREFIX = 'ledger-reminder-';

export async function remindersEnabled(): Promise<boolean> {
  return (await SecureStore.getItemAsync(ENABLED)) === '1';
}

export async function setRemindersEnabled(enabled: boolean): Promise<boolean> {
  if (enabled) {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('ledger-reminders', {
        name: 'Ledger reminders',
        importance: AndroidImportance.DEFAULT,
      });
    }
    const permission = await Notifications.requestPermissionsAsync();
    if (!permission.granted) return false;
  }
  await SecureStore.setItemAsync(ENABLED, enabled ? '1' : '0');
  return true;
}

let scheduling = Promise.resolve();

export function syncLocalReminders(snapshot: LedgerSnapshot): Promise<void> {
  const next = scheduling.then(() => updateLocalReminders(snapshot));
  scheduling = next.catch(() => undefined);
  return next;
}

async function updateLocalReminders(snapshot: LedgerSnapshot): Promise<void> {
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  for (const item of scheduled) {
    if (item.identifier.startsWith(PREFIX))
      await Notifications.cancelScheduledNotificationAsync(item.identifier);
  }
  if (!(await remindersEnabled())) return;
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) return;
  const alertKey = 'pfos.reminder.alerts.' + snapshot.ledger.id;
  const alerts = deriveFinanceAlerts(snapshot);
  const previous = JSON.parse((await SecureStore.getItemAsync(alertKey)) ?? '[]') as string[];
  if (alerts.some((alert) => !previous.includes(alert.id))) {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Vaultline alert',
        body: 'A financial alert needs your attention. Open Alerts to review it.',
        data: { screen: 'alerts' },
      },
      trigger: null,
    });
  }
  await SecureStore.setItemAsync(alertKey, JSON.stringify(alerts.map((alert) => alert.id)));
  const content = {
    title: 'Vaultline',
    body: 'Open your ledger to review your financial reminders.',
    data: { screen: 'alerts' },
  };
  await Notifications.scheduleNotificationAsync({
    identifier: PREFIX + 'daily',
    content,
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DAILY,
      hour: 9,
      minute: 0,
      channelId: 'ledger-reminders',
    },
  });
  const dates = [
    ...snapshot.reservations
      .filter((r) => r.remindOn)
      .map((r) => ({ id: r.id, date: r.remindOn! })),
    ...snapshot.savingsGoals
      .filter((g) => g.status === 'active' && g.targetDate)
      .map((g) => ({ id: g.id, date: g.targetDate! })),
  ];
  for (const item of dates) {
    const date = new Date(item.date + 'T09:00:00');
    if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) continue;
    await Notifications.scheduleNotificationAsync({
      identifier: PREFIX + item.id,
      content,
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date,
        channelId: 'ledger-reminders',
      },
    });
  }
}
