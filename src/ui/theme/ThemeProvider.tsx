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

export function ThemeProvider({ children }: React.PropsWithChildren) {
  const systemTheme = useColorScheme();
  const [themePreference, setPreference] = useState<ThemePreference>('system');
  const resolvedTheme: ThemeColorMode =
    themePreference === 'system' ? (systemTheme === 'dark' ? 'dark' : 'light') : themePreference;

  // Update the shared tokens before subscribed screens create their themed styles.
  applyColorMode(resolvedTheme);

  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(THEME_KEY).then((value) => {
      if (active && (value === 'light' || value === 'dark' || value === 'system')) {
        Appearance.setColorScheme(value === 'system' ? 'unspecified' : value);
        setPreference(value);
      }
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const setThemePreference = useCallback((next: ThemePreference) => {
    Appearance.setColorScheme(next === 'system' ? 'unspecified' : next);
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
