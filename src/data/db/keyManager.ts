/**
 * Hardware-backed 256-bit SQLCipher database key manager (docs/specs/security-model.md §3).
 *
 * Security invariants:
 *  - Keys are 32 random bytes (64 lowercase hex chars) generated from a CSPRNG.
 *  - Never stored in plain preferences, source code, or logs.
 *  - If a DB file already exists on disk without a stored key, FAIL CLOSED
 *    (throw MissingDatabaseKeyError; never regenerate over an existing DB).
 */
import type { DatabaseFileInspector, RandomBytesSource, SecureKeyStore } from '@/data/db/driver';
import {
  InvalidDatabaseKeyError,
  KeystoreInvalidatedError,
  MissingDatabaseKeyError,
  SecureStoreUnavailableError,
} from '@/data/db/errors';
import type { DbDescriptor } from '@/data/db/identity';
import { logger } from '@/lib/logger';

const RAW_HEX_KEY_REGEX = /^[0-9a-f]{64}$/;
export const DB_KEY_BYTES = 32;

export function assertValidHexKey(hex: string): string {
  const normalized = hex.trim().toLowerCase();
  if (!RAW_HEX_KEY_REGEX.test(normalized)) {
    throw new InvalidDatabaseKeyError('expected 64 lowercase hexadecimal characters (256-bit key)');
  }
  return normalized;
}

export function generateHexKey(randomBytes: RandomBytesSource): string {
  const bytes = randomBytes(DB_KEY_BYTES);
  if (!(bytes instanceof Uint8Array) || bytes.length !== DB_KEY_BYTES) {
    throw new InvalidDatabaseKeyError(
      `CSPRNG must return exactly ${DB_KEY_BYTES} bytes for SQLCipher key`,
    );
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return assertValidHexKey(hex);
}

/**
 * Formats a verified 256-bit hex key for SQLCipher raw key pragma:
 * `PRAGMA key = "x'<64-hex>'"` (security-model.md §3 — full 256-bit entropy, zero PBKDF2 lag).
 */
export function buildSqlCipherKeyPragma(hexKey: string): string {
  const valid = assertValidHexKey(hexKey);
  return `PRAGMA key = "x'${valid}'";`;
}

export class DatabaseKeyManager {
  private readonly keyStore: SecureKeyStore;
  private readonly fileInspector: DatabaseFileInspector;
  private readonly randomBytes: RandomBytesSource;

  constructor(params: {
    readonly keyStore: SecureKeyStore;
    readonly fileInspector: DatabaseFileInspector;
    readonly randomBytes: RandomBytesSource;
  }) {
    this.keyStore = params.keyStore;
    this.fileInspector = params.fileInspector;
    this.randomBytes = params.randomBytes;
  }

  /**
   * Retrieves the existing 256-bit key for `descriptor`, or generates & stores a new key
   * ONLY if no database file (or WAL/journal sidecar) exists on disk.
   *
   * - Existing DB + missing key -> throws MissingDatabaseKeyError (never overwrites).
   * - Missing DB + stale key (e.g. iOS Keychain surviving app reinstall) -> rotates to a fresh key.
   * - Keystore unavailable / invalidated -> fails closed with typed error.
   */
  async getOrCreateKey(descriptor: DbDescriptor): Promise<string> {
    let existing: string | null;
    try {
      existing = await this.keyStore.getItem(descriptor.dbKeyAlias);
    } catch (err) {
      if (
        err instanceof KeystoreInvalidatedError ||
        err instanceof SecureStoreUnavailableError ||
        err instanceof InvalidDatabaseKeyError
      ) {
        throw err;
      }
      throw new SecureStoreUnavailableError('Unable to read database key from secure storage.');
    }

    const dbAlreadyExists = await this.fileInspector.exists(descriptor.dbFileName);

    if (existing !== null) {
      const validExisting = assertValidHexKey(existing);
      if (dbAlreadyExists) {
        return validExisting;
      }

      // Database file does not exist on disk (e.g. fresh iOS reinstall where Keychain persisted):
      // rotate to a fresh 256-bit key rather than reusing an orphaned key.
      const rotatedKey = generateHexKey(this.randomBytes);
      try {
        await this.keyStore.setItem(descriptor.dbKeyAlias, rotatedKey);
      } catch (err) {
        if (err instanceof KeystoreInvalidatedError || err instanceof SecureStoreUnavailableError) {
          throw err;
        }
        throw new SecureStoreUnavailableError('Unable to rotate database key in secure storage.');
      }
      logger.info('db.key', 'key_rotated_missing_db', { dbSlug: descriptor.dbSlug });
      return rotatedKey;
    }

    if (dbAlreadyExists) {
      throw new MissingDatabaseKeyError(descriptor.dbSlug);
    }

    const freshKey = generateHexKey(this.randomBytes);
    try {
      await this.keyStore.setItem(descriptor.dbKeyAlias, freshKey);
    } catch (err) {
      if (err instanceof KeystoreInvalidatedError || err instanceof SecureStoreUnavailableError) {
        throw err;
      }
      throw new SecureStoreUnavailableError('Unable to store database key in secure storage.');
    }
    return freshKey;
  }

  async deleteKey(descriptor: DbDescriptor): Promise<void> {
    await this.keyStore.deleteItem(descriptor.dbKeyAlias);
  }
}
