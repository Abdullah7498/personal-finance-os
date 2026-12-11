import * as fc from 'fast-check';

import { scrubString, scrubValue } from '@/lib/logger';
import { colors, spacing } from '@/ui/tokens';

function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
  const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (lin[0] ?? 0) + 0.7152 * (lin[1] ?? 0) + 0.0722 * (lin[2] ?? 0);
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [hexLuminance(a), hexLuminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

describe('property-based foundation checks (fast-check)', () => {
  it('always redacts arbitrary Bearer tokens and emails in scrubString', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9]{8,24}$/),
        fc.stringMatching(/^[a-z]{3,10}$/),
        fc.stringMatching(/^[a-z]{3,10}$/),
        (token, user, domain) => {
          const email = `${user}@${domain}.com`;
          const scrubbed = scrubString(`Bearer ${token} for ${email}`);
          expect(scrubbed).not.toContain(token);
          expect(scrubbed).not.toContain(email);
        },
      ),
    );
  });

  it('always redacts arbitrary bigint amounts regardless of nesting', () => {
    fc.assert(
      fc.property(fc.bigInt(), (minor) => {
        const scrubbed = scrubValue({ nested: { value: minor } });
        expect(scrubbed).toEqual({ nested: { value: '[REDACTED]' } });
      }),
    );
  });

  it('preserves WCAG AA (>= 4.5) contrast for all readable text tokens on canvas and surface1', () => {
    const readable = [
      colors.text.primary,
      colors.text.secondary,
      colors.text.tertiary,
      colors.accent.primary,
      colors.semantic.income,
      colors.semantic.transfer,
      colors.semantic.warning,
      colors.semantic.danger,
    ];
    for (const fg of readable) {
      expect(contrastRatio(fg, colors.bg.canvas)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg, colors.bg.surface1)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(colors.text.onAccent, colors.accent.primary)).toBeGreaterThanOrEqual(7.0);
  });

  it('keeps spacing tokens strictly on the 4pt base grid', () => {
    for (const val of Object.values(spacing)) {
      expect(val % 4).toBe(0);
    }
  });
});
