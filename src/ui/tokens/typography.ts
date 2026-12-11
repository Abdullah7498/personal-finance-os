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
    fontSize: 40,
    lineHeight: 46,
    letterSpacing: -1.2,
    fontVariant: TABULAR_NUMS,
  },
  balanceSection: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 28,
    lineHeight: 34,
    letterSpacing: -0.6,
    fontVariant: TABULAR_NUMS,
  },
  screenTitle: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 24,
    lineHeight: 30,
    letterSpacing: -0.4,
  },
  sectionTitle: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 17,
    lineHeight: 22,
    letterSpacing: -0.2,
  },
  amountRow: {
    fontFamily: fontFamilies.semiBold,
    fontSize: 16,
    lineHeight: 22,
    letterSpacing: -0.1,
    fontVariant: TABULAR_NUMS,
  },
  body: {
    fontFamily: fontFamilies.regular,
    fontSize: 15,
    lineHeight: 21,
    letterSpacing: 0,
  },
  bodyMedium: {
    fontFamily: fontFamilies.medium,
    fontSize: 15,
    lineHeight: 21,
    letterSpacing: 0,
  },
  subhead: {
    fontFamily: fontFamilies.regular,
    fontSize: 13,
    lineHeight: 18,
    letterSpacing: 0,
  },
  caption: {
    fontFamily: fontFamilies.medium,
    fontSize: 12,
    lineHeight: 16,
    letterSpacing: 0.1,
  },
} as const satisfies Record<string, TextStyle>;

export type TypographyRole = keyof typeof typography;
