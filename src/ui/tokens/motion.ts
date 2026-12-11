/**
 * Motion and haptic tokens (docs/specs/design-tokens.md §6.3).
 * Restrained springs that answer touch; respects OS Reduced Motion.
 */

export const motion = {
  spring: {
    snappy: {
      damping: 22,
      stiffness: 280,
      mass: 0.8,
    },
    gentle: {
      damping: 26,
      stiffness: 180,
      mass: 1,
    },
  },
  duration: {
    fast: 140,
    normal: 220,
    slow: 320,
    reduced: 100,
  },
} as const;
