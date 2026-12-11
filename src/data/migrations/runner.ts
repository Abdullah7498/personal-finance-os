/**
 * Transactional versioned SQLite migration runner with checksum verification,
 * atomic BEGIN IMMEDIATE rollback, and post-migration foreign-key verification.
 */
import type { SqlDriver } from '@/data/db/driver';
import { MigrationError } from '@/data/db/errors';
import { sha256Hex } from '@/data/db/sha256';
import { LOCAL_MIGRATIONS, type LocalMigration } from '@/data/migrations/schema';
import { logger } from '@/lib/logger';

export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: number;
}

const CREATE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;
`;

export function computeMigrationChecksum(migration: LocalMigration): string {
  return sha256Hex(`${migration.version}:${migration.name}:${migration.checksumInput}`);
}

export function getAppliedMigrations(driver: SqlDriver): AppliedMigrationRecord[] {
  driver.exec(CREATE_MIGRATIONS_TABLE_SQL);
  const rows = driver.getAll<{
    version: number;
    name: string;
    checksum: string;
    applied_at: number;
  }>('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC;');

  return rows.map((r) => ({
    version: r.version,
    name: r.name,
    checksum: r.checksum,
    appliedAt: r.applied_at,
  }));
}

export function runMigrations(
  driver: SqlDriver,
  migrations: readonly LocalMigration[] = LOCAL_MIGRATIONS,
  nowMs: () => number = () => Date.now(),
): AppliedMigrationRecord[] {
  driver.exec(CREATE_MIGRATIONS_TABLE_SQL);

  const applied = getAppliedMigrations(driver);
  const appliedByVersion = new Map<number, AppliedMigrationRecord>(
    applied.map((m) => [m.version, m]),
  );

  // Verify ascending order and unique version numbers.
  for (let i = 1; i < migrations.length; i += 1) {
    if (migrations[i]!.version <= migrations[i - 1]!.version) {
      throw new MigrationError(
        migrations[i]!.version,
        migrations[i]!.name,
        'Migrations must have strictly ascending unique version numbers.',
      );
    }
  }

  // Fail closed on schema downgrade / unknown higher-version migrations already applied on disk.
  const knownVersions = new Set(migrations.map((m) => m.version));
  for (const existing of applied) {
    if (!knownVersions.has(existing.version)) {
      throw new MigrationError(
        existing.version,
        existing.name,
        'Database contains an unknown or newer migration version (schema downgrade refused).',
      );
    }
  }

  // Verify checksums of already-applied migrations to detect tampering/drift.
  for (const migration of migrations) {
    const existing = appliedByVersion.get(migration.version);
    if (existing) {
      const expectedChecksum = computeMigrationChecksum(migration);
      if (existing.checksum !== expectedChecksum || existing.name !== migration.name) {
        throw new MigrationError(
          migration.version,
          migration.name,
          'Applied migration checksum or name mismatch (schema drift detected).',
        );
      }
    }
  }

  const newlyApplied: AppliedMigrationRecord[] = [];

  for (const migration of migrations) {
    if (appliedByVersion.has(migration.version)) {
      continue;
    }

    const checksum = computeMigrationChecksum(migration);
    const appliedAt = nowMs();

    try {
      driver.withImmediateTransaction(() => {
        migration.up(driver);
        const fkViolations = driver.getAll<Record<string, unknown>>('PRAGMA foreign_key_check;');
        if (fkViolations.length > 0) {
          throw new Error(
            `Foreign key check failed with ${fkViolations.length} violation(s) after migration.`,
          );
        }
        driver.run(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?);',
          [migration.version, migration.name, checksum, appliedAt],
        );
      });
    } catch (err) {
      logger.error('db.migration', 'migration_failed', {
        version: migration.version,
        name: migration.name,
      });
      throw new MigrationError(
        migration.version,
        migration.name,
        err instanceof Error ? err.message : String(err),
      );
    }

    const record: AppliedMigrationRecord = {
      version: migration.version,
      name: migration.name,
      checksum,
      appliedAt,
    };
    newlyApplied.push(record);
    logger.info('db.migration', 'migration_applied', {
      version: migration.version,
      name: migration.name,
    });
  }

  return newlyApplied;
}
