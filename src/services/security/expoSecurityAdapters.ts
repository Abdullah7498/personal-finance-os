/**
 * Native Expo platform adapters for hardware-backed SecureStore, CSPRNG, and SQLite DB file checks
 * (docs/specs/security-model.md §2–3, ADR-0017).
 */
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';

import type { RandomBytesProvider } from '@/core/ids';
import { SecureRandomUnavailableError } from '@/core/ids';
import { KeystoreInvalidatedError, SecureStoreUnavailableError } from '@/lib/securityErrors';

export interface PlatformSecureKeyStore {
  getItem(alias: string): Promise<string | null>;
  setItem(alias: string, value: string): Promise<void>;
  deleteItem(alias: string): Promise<void>;
}

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function isKeystoreInvalidationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /KeyPermanentlyInvalidated|AEADBadTag|BadPadding|Could not decrypt|KeyStore|unrecoverable/i.test(
    msg,
  );
}

async function assertSecureStoreAvailable(): Promise<void> {
  if (typeof SecureStore.isAvailableAsync === 'function') {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      throw new SecureStoreUnavailableError();
    }
  }
}

export class ExpoSecureKeyStore implements PlatformSecureKeyStore {
  async getItem(alias: string): Promise<string | null> {
    await assertSecureStoreAvailable();
    try {
      return await SecureStore.getItemAsync(alias, SECURE_STORE_OPTIONS);
    } catch (err) {
      if (isKeystoreInvalidationError(err)) {
        throw new KeystoreInvalidatedError(alias);
      }
      throw new SecureStoreUnavailableError('Failed to read key from platform secure storage.');
    }
  }

  async setItem(alias: string, value: string): Promise<void> {
    await assertSecureStoreAvailable();
    try {
      await SecureStore.setItemAsync(alias, value, SECURE_STORE_OPTIONS);
    } catch (err) {
      if (isKeystoreInvalidationError(err)) {
        throw new KeystoreInvalidatedError(alias);
      }
      throw new SecureStoreUnavailableError('Failed to persist key in platform secure storage.');
    }
  }

  async deleteItem(alias: string): Promise<void> {
    await assertSecureStoreAvailable();
    try {
      await SecureStore.deleteItemAsync(alias, SECURE_STORE_OPTIONS);
    } catch {
      throw new SecureStoreUnavailableError('Failed to delete key from platform secure storage.');
    }
  }
}

/**
 * Cryptographically secure random byte provider backed by expo-crypto's native OS CSPRNG.
 * Never falls back to Math.random().
 */
export const expoRandomBytes: RandomBytesProvider = (byteLength: number): Uint8Array => {
  if (typeof Crypto.getRandomValues !== 'function') {
    throw new SecureRandomUnavailableError();
  }
  const buffer = new Uint8Array(byteLength);
  Crypto.getRandomValues(buffer);
  return buffer;
};

/**
 * Checks whether a SQLite database file (or its WAL/journal sidecars) already exists
 * inside expo-sqlite's default directory.
 */
export class ExpoDatabaseFileInspector {
  async exists(dbFileName: string): Promise<boolean> {
    const baseDir = SQLite.defaultDatabaseDirectory;
    const normalizedBase = baseDir.endsWith('/') ? baseDir : `${baseDir}/`;
    const prefix = normalizedBase.startsWith('file://')
      ? normalizedBase
      : `file://${normalizedBase}`;
    for (const suffix of ['', '-wal', '-journal']) {
      const file = new FileSystem.File(`${prefix}${dbFileName}${suffix}`);
      if (file.exists) {
        return true;
      }
    }
    return false;
  }
}
