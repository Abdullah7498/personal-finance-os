const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const boundaries = require('eslint-plugin-boundaries');

const layerPolicy = (fromType, allowedToTypes) => ({
  from: { element: { type: fromType } },
  allow: {
    to: {
      element: Array.isArray(allowedToTypes) ? { types: allowedToTypes } : { type: allowedToTypes },
    },
  },
});

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['android/**', 'ios/**', 'dist/**', 'coverage/**', '.expo/**', 'node_modules/**'],
  },
  // Deno Edge Functions use URL imports (https://esm.sh/...) not resolved by Node's import resolver
  {
    files: ['supabase/functions/**/*.ts'],
    rules: {
      'import/no-unresolved': 'off',
    },
  },
  // Architectural layer boundaries (ADR-0004)
  {
    files: ['app/**/*.{ts,tsx}', 'src/**/*.{ts,tsx}'],
    plugins: {
      boundaries,
    },
    settings: {
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: './tsconfig.json',
        },
      },
      'boundaries/include': ['app/**/*.{ts,tsx}', 'src/**/*.{ts,tsx}'],
      'boundaries/elements': [
        { type: 'app', pattern: 'app' },
        { type: 'core', pattern: 'src/core' },
        { type: 'domain', pattern: 'src/domain' },
        { type: 'data', pattern: 'src/data' },
        { type: 'sync', pattern: 'src/sync' },
        { type: 'services', pattern: 'src/services' },
        { type: 'features', pattern: 'src/features' },
        { type: 'ui', pattern: 'src/ui' },
        { type: 'state', pattern: 'src/state' },
        { type: 'i18n', pattern: 'src/i18n' },
        { type: 'lib', pattern: 'src/lib' },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            layerPolicy('core', 'core'),
            layerPolicy('domain', ['core', 'domain']),
            layerPolicy('lib', ['core', 'lib']),
            layerPolicy('i18n', ['core', 'i18n']),
            layerPolicy('ui', ['core', 'ui', 'lib']),
            layerPolicy('state', ['core', 'domain', 'state', 'lib']),
            layerPolicy('data', ['core', 'domain', 'data', 'lib']),
            layerPolicy('services', ['core', 'domain', 'services', 'lib']),
            layerPolicy('sync', ['core', 'domain', 'data', 'sync', 'services', 'lib']),
            layerPolicy('features', [
              'core',
              'domain',
              'data',
              'sync',
              'services',
              'ui',
              'state',
              'i18n',
              'lib',
              'features',
            ]),
            layerPolicy('app', [
              'app',
              'features',
              'ui',
              'state',
              'services',
              'sync',
              'data',
              'domain',
              'core',
              'i18n',
              'lib',
            ]),
          ],
        },
      ],
    },
  },
  // Pure TypeScript isolation: core and domain must never import React Native, Expo, or DB layers
  {
    files: ['src/core/**/*.{ts,tsx}', 'src/domain/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'react',
                'react-*',
                'expo',
                'expo-*',
                '@expo/*',
                'drizzle-orm',
                'drizzle-orm/*',
              ],
              message:
                'src/core and src/domain must stay pure TypeScript with zero UI/Expo/DB imports (ADR-0004).',
            },
          ],
        },
      ],
    },
  },
  // UI and routes must never touch SQLite or Drizzle directly
  {
    files: ['app/**/*.{ts,tsx}', 'src/features/**/*.{ts,tsx}', 'src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['expo-sqlite', 'drizzle-orm', 'drizzle-orm/*'],
              message:
                'UI/features/routes must access persistence via src/data repositories and queries (ADR-0004).',
            },
          ],
        },
      ],
    },
  },
  // Strict floating-point arithmetic ban in financial modules (ADR-0010)
  {
    files: [
      'src/core/money/**/*.{ts,tsx}',
      'src/core/currency/**/*.{ts,tsx}',
      'src/domain/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.name="parseFloat"]',
          message:
            'Never use parseFloat() for money. Parse decimal strings directly to bigint minor units (ADR-0010).',
        },
        {
          selector:
            'CallExpression[callee.object.name="Number"][callee.property.name="parseFloat"]',
          message: 'Never use Number.parseFloat() for money (ADR-0010).',
        },
        {
          selector: 'CallExpression[callee.name="Number"]',
          message:
            'Never coerce financial values with Number(). Use bigint minor units (ADR-0010).',
        },
        {
          selector: 'CallExpression[callee.property.name=/^(toFixed|toPrecision|toExponential)$/]',
          message:
            'Never use float string formatting (.toFixed/.toPrecision/.toExponential) on money (ADR-0010).',
        },
        {
          selector:
            'CallExpression[callee.object.name="Math"][callee.property.name=/^(round|floor|ceil|trunc|fround)$/]',
          message:
            'Never use floating-point Math rounding on money. Use bigint half-even rounding (ADR-0010).',
        },
        {
          selector: 'Literal[raw=/^\\d*\\.\\d+$/]',
          message:
            'Never use floating-point numeric literals in financial modules. Use bigint minor units or exact decimal strings (ADR-0010).',
        },
      ],
    },
  },
]);
