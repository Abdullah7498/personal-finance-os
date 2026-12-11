/**
 * Typed errors for local encrypted SQLite lifecycle, key management, and migrations.
 * Error messages NEVER include raw key material or sensitive financial values.
 */

import { KeystoreInvalidatedError, SecureStoreUnavailableError } from '@/lib/securityErrors';

export { KeystoreInvalidatedError, SecureStoreUnavailableError };

export class MissingDatabaseKeyError extends Error {
  readonly dbSlug: string;

  constructor(dbSlug: string) {
    super(
      `Encryption key missing from secure storage for existing database "${dbSlug}". Refusing to overwrite or open unencrypted.`,
    );
    this.name = 'MissingDatabaseKeyError';
    this.dbSlug = dbSlug;
  }
}

export class InvalidDatabaseKeyError extends Error {
  constructor(reason: string) {
    super(`Invalid database encryption key: ${reason}`);
    this.name = 'InvalidDatabaseKeyError';
  }
}

export class SqlCipherUnavailableError extends Error {
  constructor() {
    super(
      'SQLCipher is not active (PRAGMA cipher_version returned empty). Refusing to fall back to unencrypted SQLite.',
    );
    this.name = 'SqlCipherUnavailableError';
  }
}

export class DatabaseDecryptionError extends Error {
  readonly dbSlug: string;

  constructor(dbSlug: string) {
    super(
      `Failed to decrypt or open database "${dbSlug}" (wrong encryption key or corrupted database file).`,
    );
    this.name = 'DatabaseDecryptionError';
    this.dbSlug = dbSlug;
  }
}

export class DatabaseCorruptionError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`Database integrity check failed: ${detail}`);
    this.name = 'DatabaseCorruptionError';
    this.detail = detail;
  }
}

export class DatabaseIdentityMismatchError extends Error {
  constructor(expectedOwner: string, actualOwner: string) {
    super(
      `Database owner mismatch: expected identity "${expectedOwner}", found "${actualOwner}". Refusing cross-account access.`,
    );
    this.name = 'DatabaseIdentityMismatchError';
  }
}

export class MigrationError extends Error {
  readonly migrationVersion: number;
  readonly migrationName: string;

  constructor(version: number, name: string, detail: string) {
    super(`Database migration ${version} (${name}) failed: ${detail}`);
    this.name = 'MigrationError';
    this.migrationVersion = version;
    this.migrationName = name;
  }
}

export class DatabaseClosedError extends Error {
  constructor() {
    super('Attempted to query a closed database handle.');
    this.name = 'DatabaseClosedError';
  }
}

export class ForeignKeyViolationError extends Error {
  constructor(detail: string) {
    super(`Referential integrity violation: ${detail}`);
    this.name = 'ForeignKeyViolationError';
  }
}
