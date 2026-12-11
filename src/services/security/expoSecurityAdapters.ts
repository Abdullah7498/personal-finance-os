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

export interface PlatformSecureKeyStore {
  getItem(alias: string): Promise<string | null>;
  setItem(alias: string, value: string): Promise<void>;
  deleteItem(alias: string): Promise<void>;
}

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export class ExpoSecureKeyStore implements PlatformSecureKeyStore {
  async getItem(alias: string): Promise<string | null> {
    return SecureStore.getItemAsync(alias, SECURE_STORE_OPTIONS);
  }

  async setItem(alias: string, value: string): Promise<void> {
    await SecureStore.setItemAsync(alias, value, SECURE_STORE_OPTIONS);
  }

  async deleteItem(alias: string): Promise<void> {
    await SecureStore.deleteItemAsync(alias, SECURE_STORE_OPTIONS);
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
 * Checks whether a SQLite database file already exists inside expo-sqlite's default directory.
 */
export class ExpoDatabaseFileInspector {
  async exists(dbFileName: string): Promise<boolean> {
    const baseDir = SQLite.defaultDatabaseDirectory;
    const normalizedBase = baseDir.endsWith('/') ? baseDir : `${baseDir}/`;
    const fileUri = normalizedBase.startsWith('file://')
      ? `${normalizedBase}${dbFileName}`
      : `file://${normalizedBase}${dbFileName}`;
    const file = new FileSystem.File(fileUri);
    return file.exists;
  }
}
