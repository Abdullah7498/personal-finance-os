import { ESLint } from 'eslint';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const eslintConfig = require('../../eslint.config.js');

const projectRoot = path.resolve(__dirname, '../..');

describe('ESLint architectural boundaries & floating-point ban rules', () => {
  const eslint = new ESLint({
    cwd: projectRoot,
    overrideConfigFile: true,
    overrideConfig: eslintConfig,
  });

  it('blocks floating-point APIs and float literals inside src/core/money', async () => {
    const badCode = [
      'export const a = parseFloat("12.34");',
      'export const b = Number("12.34");',
      'export const c = (100).toFixed(2);',
      'export const d = Math.round(1.5);',
    ].join('\n');

    const [result] = await eslint.lintText(badCode, {
      filePath: path.join(projectRoot, 'src/core/money/sample.ts'),
    });

    const syntaxErrors = (result?.messages ?? []).filter(
      (m) => m.ruleId === 'no-restricted-syntax',
    );
    expect(syntaxErrors.length).toBeGreaterThanOrEqual(5);
  });

  it('allows exact bigint arithmetic inside src/core/money', async () => {
    const goodCode = [
      'export function addMinor(a: bigint, b: bigint): bigint {',
      '  return a + b;',
      '}',
    ].join('\n');

    const [result] = await eslint.lintText(goodCode, {
      filePath: path.join(projectRoot, 'src/core/money/sample.ts'),
    });

    const errors = (result?.messages ?? []).filter((m) => m.severity === 2);
    expect(errors).toHaveLength(0);
  });

  it('blocks React Native / Expo imports inside src/domain', async () => {
    const badCode = "import { Platform } from 'react-native';\nexport const p = Platform.OS;\n";
    const [result] = await eslint.lintText(badCode, {
      filePath: path.join(projectRoot, 'src/domain/sample.ts'),
    });

    const restricted = (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-imports');
    expect(restricted.length).toBeGreaterThanOrEqual(1);
  });

  it('blocks src/core from importing src/ui via boundaries/dependencies', async () => {
    const badCode = "import { colors } from '@/ui/tokens';\nexport const c = colors.bg.canvas;\n";
    const [result] = await eslint.lintText(badCode, {
      filePath: path.join(projectRoot, 'src/core/sample.ts'),
    });

    const boundaryErrors = (result?.messages ?? []).filter(
      (m) => m.ruleId === 'boundaries/dependencies',
    );
    expect(boundaryErrors.length).toBeGreaterThanOrEqual(1);
  });
});
