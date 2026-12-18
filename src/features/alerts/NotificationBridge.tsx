import * as Notifications from 'expo-notifications';
import { useRouter, type Href } from 'expo-router';
import { useEffect } from 'react';
import { useFinance } from '@/features/finance/FinanceProvider';
import { syncLocalReminders } from './localReminders';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

export function NotificationBridge() {
  const { snapshot } = useFinance();
  const router = useRouter();
  const ready = Boolean(snapshot);
  useEffect(() => {
    if (snapshot) void syncLocalReminders(snapshot).catch(() => undefined);
  }, [snapshot]);
  useEffect(() => {
    if (!ready) return;
    let active = true;
    const openAlerts = (response: Notifications.NotificationResponse | null) => {
      if (active && response?.notification.request.content.data?.screen === 'alerts') {
        router.push('/alerts' as Href);
      }
    };
    const sub = Notifications.addNotificationResponseReceivedListener(openAlerts);
    void Notifications.getLastNotificationResponseAsync()
      .then(async (response) => {
        if (!active || !response) return;
        openAlerts(response);
        await Notifications.clearLastNotificationResponseAsync();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      sub.remove();
    };
  }, [ready, router]);
  return null;
}
