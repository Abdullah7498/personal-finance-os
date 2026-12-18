/**
 * Typography tokens — Personal Finance OS (docs/specs/design-tokens.md §3).
 * Font family: Mona Sans (SIL OFL 1.1) bundled as static weights for deterministic
 * cross-platform rendering, with tabular lining figures on all monetary roles.
 */
import type { TextStyle } from 'react-native';

export const fontFamilies = {
  regular: 'MonaSans_400Regular',
  medium: 'MonaSans_500Medium',
  semiBold: 'MonaSans_600SemiBold',
  bold: 'MonaSans_700Bold',
} as const;

export type FontFamilyKey = keyof typeof fontFamilies;

const TABULAR_NUMS: TextStyle['fontVariant'] = ['tabular-nums'];

export const typography = {
  balanceHero: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 30,
    lineHeight: 36,
    letterSpacing: -0.8,
    fontVariant: TABULAR_NUMS,
  },
  balanceSection: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 22,
    lineHeight: 28,
    letterSpacing: -0.4,
    fontVariant: TABULAR_NUMS,
  },
  screenTitle: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 20,
    lineHeight: 26,
    letterSpacing: -0.3,
  },
  sectionTitle: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 15,
    lineHeight: 20,
    letterSpacing: -0.1,
  },
  amountRow: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 15,
    lineHeight: 20,
    letterSpacing: -0.1,
    fontVariant: TABULAR_NUMS,
  },
  body: {
    fontFamily: fontFamilies.regular,
    fontSize: 14,
    lineHeight: 20,
    letterSpacing: 0,
  },
  bodyMedium: {
    fontFamily: fontFamilies.medium,
    fontSize: 14,
    lineHeight: 20,
    letterSpacing: 0,
  },
  subhead: {
    fontFamily: fontFamilies.regular,
    fontSize: 12,
    lineHeight: 17,
    letterSpacing: 0,
  },
  caption: {
    fontFamily: fontFamilies.medium,
    fontSize: 11,
    lineHeight: 15,
    letterSpacing: 0.1,
  },
} as const satisfies Record<string, TextStyle>;

export type TypographyRole = keyof typeof typography;
