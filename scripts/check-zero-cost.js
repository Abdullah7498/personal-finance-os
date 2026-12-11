#!/usr/bin/env node
/**
 * Zero-cost dependency & license audit (docs/specs/architecture-decisions.md §0).
 * Runs in CI with zero external dependencies.
 */
const fs = require('node:fs');
const path = require('node:path');

const FORBIDDEN_PACKAGES = [
  '@powersync/react-native',
  '@powersync/common',
  '@sentry/react-native',
  '@react-native-google-signin/google-signin',
  'rxdb-premium',
];

const pkgPath = path.join(process.cwd(), 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const allDeps = {
  ...(pkg.dependencies || {}),
  ...(pkg.devDependencies || {}),
};

const violations = [];
for (const forbidden of FORBIDDEN_PACKAGES) {
  if (Object.prototype.hasOwnProperty.call(allDeps, forbidden)) {
    violations.push(`Forbidden paid/excluded package present in package.json: ${forbidden}`);
  }
}

if (violations.length > 0) {
  console.error('Zero-cost dependency audit FAILED:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Zero-cost dependency audit passed (${Object.keys(allDeps).length} direct packages checked).`,
);
