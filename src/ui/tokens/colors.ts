/** Premium obsidian-midnight dark palette & crisp alabaster light palette. */
const darkPalette = {
  bg: {
    canvas: '#0B0E14',
    surface1: '#131822',
    surface2: '#1B2332',
    surface3: '#252E40',
    surface4: '#313C52',
  },
  border: { hairline: 'rgba(248,250,252,0.08)', focus: '#60A5FA' },
  text: {
    primary: '#F8FAFC',
    secondary: '#94A3B8',
    tertiary: '#64748B',
    disabled: '#475569',
    onAccent: '#0B0E14',
  },
  accent: {
    primary: '#F8FAFC',
    hover: '#E2E8F0',
    pressed: '#CBD5E1',
    subtle: 'rgba(96,165,250,0.14)',
    action: '#F8FAFC',
    actionPressed: '#E2E8F0',
  },
  semantic: {
    income: '#22C55E',
    expense: '#F8FAFC',
    transfer: '#60A5FA',
    warning: '#FBBF24',
    danger: '#FB7185',
    dangerSubtle: 'rgba(251,113,133,0.14)',
    warningSubtle: 'rgba(251,191,36,0.14)',
    infoSubtle: 'rgba(96,165,250,0.14)',
  },
  scrim: { modal: 'rgba(4,6,12,0.78)' },
  chart: {
    emerald: '#22C55E',
    teal: '#2DD4BF',
    azure: '#60A5FA',
    iris: '#818CF8',
    orchid: '#A78BFA',
    rose: '#FB7185',
    amber: '#FBBF24',
    sand: '#CBD5E1',
    other: '#64748B',
  },
  brand: { ink: '#0B0E14', mint: '#22C55E' },
} as const;

const lightPalette = {
  bg: {
    canvas: '#F8FAFC',
    surface1: '#FFFFFF',
    surface2: '#F1F5F9',
    surface3: '#E2E8F0',
    surface4: '#CBD5E1',
  },
  border: { hairline: 'rgba(15,23,42,0.08)', focus: '#2563EB' },
  text: {
    primary: '#0F172A',
    secondary: '#475569',
    tertiary: '#64748B',
    disabled: '#94A3B8',
    onAccent: '#FFFFFF',
  },
  accent: {
    primary: '#0F172A',
    hover: '#1E293B',
    pressed: '#334155',
    subtle: 'rgba(37,99,235,0.10)',
    action: '#0F172A',
    actionPressed: '#1E293B',
  },
  semantic: {
    income: '#16A34A',
    expense: '#0F172A',
    transfer: '#2563EB',
    warning: '#D97706',
    danger: '#E11D48',
    dangerSubtle: 'rgba(225,29,72,0.09)',
    warningSubtle: 'rgba(217,119,6,0.10)',
    infoSubtle: 'rgba(37,99,235,0.09)',
  },
  scrim: { modal: 'rgba(15,23,42,0.52)' },
  chart: {
    emerald: '#16A34A',
    teal: '#0D9488',
    azure: '#2563EB',
    iris: '#4F46E5',
    orchid: '#7C3AED',
    rose: '#E11D48',
    amber: '#D97706',
    sand: '#64748B',
    other: '#94A3B8',
  },
  brand: { ink: '#0F172A', mint: '#16A34A' },
} as const;

export const colors = { ...darkPalette };

export type ThemeColorMode = 'light' | 'dark';
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };

export function applyColorMode(mode: ThemeColorMode): void {
  const target = colors as Mutable<typeof colors>;
  const source = mode === 'dark' ? darkPalette : lightPalette;
  for (const group of Object.keys(target) as (keyof typeof target)[]) {
    Object.assign(target[group], source[group]);
  }
}

export type ChartColorToken = keyof typeof colors.chart;
