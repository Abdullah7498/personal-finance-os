import * as SecureStore from 'expo-secure-store';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Appearance, useColorScheme } from 'react-native';

import { applyColorMode, type ThemeColorMode } from '@/ui/tokens/colors';

export type ThemePreference = ThemeColorMode | 'system';

interface ThemeContextValue {
  readonly themePreference: ThemePreference;
  readonly resolvedTheme: ThemeColorMode;
  readonly setThemePreference: (next: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  themePreference: 'system',
  resolvedTheme: 'light',
  setThemePreference: () => undefined,
});

const THEME_KEY = 'pfos.theme.preference';

function resolveColorMode(
  preference: ThemePreference,
  systemScheme: ReturnType<typeof useColorScheme>,
): ThemeColorMode {
  if (preference === 'system') {
    return systemScheme === 'dark' ? 'dark' : 'light';
  }
  return preference;
}

export function ThemeProvider({ children }: React.PropsWithChildren) {
  const systemTheme = useColorScheme();
  const [themePreference, setPreference] = useState<ThemePreference>('system');
  const resolvedTheme = resolveColorMode(themePreference, systemTheme);

  // Update the shared tokens before subscribed screens create their themed styles.
  applyColorMode(resolvedTheme);

  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(THEME_KEY).then((value) => {
      if (active && (value === 'light' || value === 'dark' || value === 'system')) {
        try {
          Appearance.setColorScheme(value === 'system' ? 'unspecified' : value);
        } catch {
          // Ignore on platforms where Appearance.setColorScheme is unsupported
        }
        applyColorMode(resolveColorMode(value, Appearance.getColorScheme()));
        setPreference(value);
      }
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const setThemePreference = useCallback((next: ThemePreference) => {
    try {
      Appearance.setColorScheme(next === 'system' ? 'unspecified' : next);
    } catch {
      // Ignore on platforms where Appearance.setColorScheme is unsupported
    }
    const nextResolved = resolveColorMode(next, Appearance.getColorScheme());
    applyColorMode(nextResolved);
    setPreference(next);
    void SecureStore.setItemAsync(THEME_KEY, next).catch(() => undefined);
  }, []);

  const value = useMemo(
    () => ({ themePreference, resolvedTheme, setThemePreference }),
    [themePreference, resolvedTheme, setThemePreference],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}

export function useThemedStyles<T>(createStyles: (isDark: boolean) => T): T {
  const { resolvedTheme } = useTheme();
  return useMemo(
    () => createStyles(resolvedTheme === 'dark'),
    [createStyles, resolvedTheme],
  );
}
