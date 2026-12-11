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
import { InvalidDatabaseKeyError, MissingDatabaseKeyError } from '@/data/db/errors';
import type { DbDescriptor } from '@/data/db/identity';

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
   * ONLY if the database file does not yet exist on disk.
   */
  async getOrCreateKey(descriptor: DbDescriptor): Promise<string> {
    const existing = await this.keyStore.getItem(descriptor.dbKeyAlias);
    if (existing !== null) {
      return assertValidHexKey(existing);
    }

    const dbAlreadyExists = await this.fileInspector.exists(descriptor.dbFileName);
    if (dbAlreadyExists) {
      throw new MissingDatabaseKeyError(descriptor.dbSlug);
    }

    const freshKey = generateHexKey(this.randomBytes);
    await this.keyStore.setItem(descriptor.dbKeyAlias, freshKey);
    return freshKey;
  }

  async deleteKey(descriptor: DbDescriptor): Promise<void> {
    await this.keyStore.deleteItem(descriptor.dbKeyAlias);
  }
}
