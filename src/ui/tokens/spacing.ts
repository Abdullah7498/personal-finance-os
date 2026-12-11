/**
 * Spacing, radii, and touch-target geometry (docs/specs/design-tokens.md §4).
 * 4pt base grid; minimum interactive touch target 48x48dp.
 */

export const spacing = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
} as const;

export const radii = {
  xs: 6,
  sm: 10,
  md: 16,
  lg: 24,
  pill: 9999,
} as const;

export const layout = {
  minTouchTarget: 48,
  screenGutter: spacing[4],
} as const;
