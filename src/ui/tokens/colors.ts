/**
 * Color tokens — Personal Finance OS (docs/specs/design-tokens.md §2).
 * AMOLED dark-only V1: pure #000000 canvas, mineral charcoal surfaces, jewel emerald accent.
 * All text and chart pairs are WCAG AA/AAA verified.
 */

export const colors = {
  bg: {
    canvas: '#000000',
    surface1: '#101211',
    surface2: '#171A19',
    surface3: '#1F2321',
    surface4: '#282D2B',
  },
  border: {
    hairline: 'rgba(255, 255, 255, 0.08)',
    focus: '#22C98B',
  },
  text: {
    primary: '#F3F6F4',
    secondary: '#A7B0AC',
    tertiary: '#88918D',
    disabled: '#4C5350',
    onAccent: '#04150E',
  },
  accent: {
    primary: '#22C98B',
    hover: '#52DCA6',
    pressed: '#0FAF76',
    subtle: 'rgba(34, 201, 139, 0.14)',
  },
  semantic: {
    income: '#22C98B',
    expense: '#F3F6F4',
    transfer: '#6FA8FF',
    warning: '#F5B94A',
    danger: '#FF7A6B',
    dangerSubtle: 'rgba(255, 122, 107, 0.14)',
    warningSubtle: 'rgba(245, 185, 74, 0.14)',
    infoSubtle: 'rgba(111, 168, 255, 0.14)',
  },
  scrim: {
    modal: 'rgba(0, 0, 0, 0.72)',
  },
  chart: {
    emerald: '#22C98B',
    teal: '#3CC6D8',
    azure: '#6FA8FF',
    iris: '#9384FF',
    orchid: '#D07BEA',
    rose: '#FF7A93',
    amber: '#F5B94A',
    sand: '#C9B79C',
    other: '#78817D',
  },
} as const;

export type ChartColorToken = keyof typeof colors.chart;
