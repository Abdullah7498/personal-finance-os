/**
 * Cross-platform Home-Screen Widget snapshot bridge (ADR-0006).
 *
 * - Android: pushes the minimal pre-formatted JSON snapshot to `PfosWidgetBridge`
 *   (app-private `SharedPreferences` + immediate `AppWidgetManager` refresh).
 * - iOS / Web / Jest: safe no-op adapter ready for WidgetKit + App Group UserDefaults
 *   once macOS/Xcode provisioning is enabled.
 */
import { NativeModules, Platform } from 'react-native';

import { logger } from '@/lib/logger';
import type { WidgetDisplaySnapshot } from '@/services/widgets/widgetSnapshot';

export interface WidgetBridge {
  readonly isAvailable: boolean;
  pushSnapshot(snapshot: WidgetDisplaySnapshot): Promise<void>;
  clearSnapshot(): Promise<void>;
}

interface AndroidWidgetNativeModule {
  updateSnapshot(snapshotJson: string): Promise<boolean>;
  clearSnapshot(): Promise<boolean>;
}

function resolveAndroidWidgetModule(): AndroidWidgetNativeModule | null {
  if (Platform.OS !== 'android') {
    return null;
  }
  const mod = NativeModules.PfosWidgetBridge as Partial<AndroidWidgetNativeModule> | undefined;
  if (mod && typeof mod.updateSnapshot === 'function' && typeof mod.clearSnapshot === 'function') {
    return mod as AndroidWidgetNativeModule;
  }
  return null;
}

export class NativeWidgetBridge implements WidgetBridge {
  get isAvailable(): boolean {
    return resolveAndroidWidgetModule() !== null;
  }

  async pushSnapshot(snapshot: WidgetDisplaySnapshot): Promise<void> {
    const mod = resolveAndroidWidgetModule();
    if (!mod) {
      return;
    }
    try {
      await mod.updateSnapshot(JSON.stringify(snapshot));
    } catch (err) {
      logger.warn('widgets.bridge', 'push_snapshot_failed', {
        message: err instanceof Error ? err.message : 'Unable to refresh home-screen widget',
      });
    }
  }

  async clearSnapshot(): Promise<void> {
    const mod = resolveAndroidWidgetModule();
    if (!mod) {
      return;
    }
    try {
      await mod.clearSnapshot();
    } catch (err) {
      logger.warn('widgets.bridge', 'clear_snapshot_failed', {
        message: err instanceof Error ? err.message : 'Unable to clear home-screen widget',
      });
    }
  }
}

export const defaultWidgetBridge: WidgetBridge = new NativeWidgetBridge();
