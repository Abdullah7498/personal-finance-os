/** Institutional ledger palette: obsidian/alabaster surfaces, deep teal-emerald accent, clear semantics. */
const darkPalette = {
  bg: {
    canvas: '#0B0F14',
    surface1: '#121821',
    surface2: '#19222E',
    surface3: '#222D3B',
    surface4: '#2E3B4D',
  },
  border: { hairline: 'rgba(226,232,240,0.09)', focus: '#10B981' },
  text: {
    primary: '#F1F5F9',
    secondary: '#94A3B8',
    tertiary: '#64748B',
    disabled: '#475569',
    onAccent: '#042F2E',
  },
  accent: {
    primary: '#10B981',
    hover: '#34D399',
    pressed: '#059669',
    subtle: 'rgba(16,185,129,0.14)',
    action: '#10B981',
    actionPressed: '#059669',
  },
  semantic: {
    income: '#34D399',
    expense: '#F1F5F9',
    transfer: '#60A5FA',
    warning: '#FBBF24',
    danger: '#F87171',
    dangerSubtle: 'rgba(248,113,113,0.14)',
    warningSubtle: 'rgba(251,191,36,0.14)',
    infoSubtle: 'rgba(96,165,250,0.14)',
  },
  scrim: { modal: 'rgba(2,6,23,0.75)' },
  chart: {
    emerald: '#10B981',
    teal: '#2DD4BF',
    azure: '#60A5FA',
    iris: '#818CF8',
    orchid: '#A78BFA',
    rose: '#FB7185',
    amber: '#FBBF24',
    sand: '#CBD5E1',
    other: '#64748B',
  },
  brand: { ink: '#0B0F14', mint: '#10B981' },
} as const;

const lightPalette = {
  bg: {
    canvas: '#F6F8FA',
    surface1: '#FFFFFF',
    surface2: '#EEF2F6',
    surface3: '#E2E8F0',
    surface4: '#CBD5E1',
  },
  border: { hairline: 'rgba(15,23,42,0.08)', focus: '#0F766E' },
  text: {
    primary: '#0F172A',
    secondary: '#475569',
    tertiary: '#64748B',
    disabled: '#94A3B8',
    onAccent: '#FFFFFF',
  },
  accent: {
    primary: '#0F766E',
    hover: '#0D9488',
    pressed: '#115E59',
    subtle: 'rgba(15,118,110,0.10)',
    action: '#0F766E',
    actionPressed: '#115E59',
  },
  semantic: {
    income: '#059669',
    expense: '#0F172A',
    transfer: '#2563EB',
    warning: '#D97706',
    danger: '#DC2626',
    dangerSubtle: 'rgba(220,38,38,0.09)',
    warningSubtle: 'rgba(217,119,6,0.10)',
    infoSubtle: 'rgba(37,99,235,0.09)',
  },
  scrim: { modal: 'rgba(15,23,42,0.52)' },
  chart: {
    emerald: '#059669',
    teal: '#0D9488',
    azure: '#2563EB',
    iris: '#4F46E5',
    orchid: '#7C3AED',
    rose: '#E11D48',
    amber: '#D97706',
    sand: '#64748B',
    other: '#94A3B8',
  },
  brand: { ink: '#0F172A', mint: '#0F766E' },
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
