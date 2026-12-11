/**
 * Atomic encrypted backup persistence (temp-file -> verify -> atomic rename -> read-back)
 * with orphaned temp-file sweep for crash / SIGKILL / ENOSPC safety (ADR-0022).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Directory, File } from 'expo-file-system';

import { uuidv7, type RandomBytesProvider } from '@/core/ids';
import { logger } from '@/lib/logger';
import { inspectBackupEnvelope } from '@/services/backup/crypto';
import type { PersistedBackupReceipt } from '@/services/backup/destructiveGate';
import { BackupIntegrityError, BackupValidationError } from '@/services/backup/errors';
import { PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION } from '@/services/backup/types';

export const BACKUP_TEMP_INFIX = '.pfos-tmp-';

const SAFE_FILENAME_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

export interface AtomicFileSystemPort {
  ensureDirectory(dirPath: string): Promise<void>;
  writeBytes(dirPath: string, fileName: string, bytes: Uint8Array): Promise<void>;
  readBytes(dirPath: string, fileName: string): Promise<Uint8Array>;
  atomicReplace(dirPath: string, tempFileName: string, targetFileName: string): Promise<string>;
  deleteIfExists(dirPath: string, fileName: string): Promise<void>;
  listFileNames(dirPath: string): Promise<readonly string[]>;
}

export function assertSafeBackupFileName(fileName: string): string {
  if (
    typeof fileName !== 'string' ||
    !SAFE_FILENAME_REGEX.test(fileName) ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('..') ||
    fileName.includes(BACKUP_TEMP_INFIX)
  ) {
    throw new BackupValidationError('Invalid backup filename.', 'fileName');
  }
  return fileName;
}

export interface AtomicBackupWriteOptions {
  readonly schemaVersion?: number;
  readonly tempId?: string;
  readonly randomBytes?: RandomBytesProvider;
}

/**
 * Persists an encrypted `.pfosbackup` payload atomically:
 *  1. Writes bytes to a unique sibling temporary file `<fileName>.pfos-tmp-<id>`.
 *  2. Independently reads back and verifies SHA-256 + envelope header BEFORE rename.
 *  3. Atomically replaces `<target>` with `<temp>`.
 *  4. Independently reads back `<target>` and returns `PersistedBackupReceipt`.
 *  5. Cleans up `<temp>` on any failure (ENOSPC, interrupted write, verification mismatch)
 *     so pre-existing backups are never overwritten with partial or corrupted bytes.
 */
export async function writeBackupAtomically(
  fsPort: AtomicFileSystemPort,
  directoryPath: string,
  fileName: string,
  bytes: Uint8Array,
  options?: AtomicBackupWriteOptions,
): Promise<PersistedBackupReceipt> {
  const safeName = assertSafeBackupFileName(fileName);
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new BackupValidationError('Backup payload bytes must be non-empty.');
  }

  const maxSchema = Math.max(
    PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
    options?.schemaVersion ?? PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
  );
  const expectedSha256 = bytesToHex(sha256(bytes));
  const tempFileName = `${safeName}${BACKUP_TEMP_INFIX}${options?.tempId ?? uuidv7({ randomBytes: options?.randomBytes })}`;

  await fsPort.ensureDirectory(directoryPath);

  let promoted = false;
  try {
    await fsPort.writeBytes(directoryPath, tempFileName, bytes);

    const stagedReadBack = await fsPort.readBytes(directoryPath, tempFileName);
    if (
      stagedReadBack.length !== bytes.length ||
      bytesToHex(sha256(stagedReadBack)) !== expectedSha256
    ) {
      throw new BackupIntegrityError(
        'Staged temporary backup failed SHA-256 read-back verification before atomic rename.',
      );
    }
    inspectBackupEnvelope(stagedReadBack, { maxSupportedSchemaVersion: maxSchema });

    const finalLocation = await fsPort.atomicReplace(directoryPath, tempFileName, safeName);
    promoted = true;

    const finalReadBack = await fsPort.readBytes(directoryPath, safeName);
    if (
      finalReadBack.length !== bytes.length ||
      bytesToHex(sha256(finalReadBack)) !== expectedSha256
    ) {
      throw new BackupIntegrityError(
        'Final backup file failed post-rename read-back verification.',
      );
    }

    return {
      location: finalLocation,
      bytesWritten: finalReadBack.length,
      readBackBytes: finalReadBack,
    };
  } finally {
    if (!promoted) {
      try {
        await fsPort.deleteIfExists(directoryPath, tempFileName);
      } catch {
        logger.warn('backup.storage', 'temp_cleanup_failed', { tempFileName });
      }
    }
  }
}

/**
 * Sweeps orphaned `.pfos-tmp-*` staging files left behind after an abrupt app kill or power loss.
 */
export async function cleanupOrphanedTempBackups(
  fsPort: AtomicFileSystemPort,
  directoryPath: string,
): Promise<number> {
  const entries = await fsPort.listFileNames(directoryPath);
  let removed = 0;
  for (const name of entries) {
    if (name.includes(BACKUP_TEMP_INFIX)) {
      await fsPort.deleteIfExists(directoryPath, name);
      removed += 1;
    }
  }
  if (removed > 0) {
    logger.info('backup.storage', 'orphaned_temp_backups_cleaned', { removed });
  }
  return removed;
}

/**
 * Native Expo FileSystem adapter for Android & iOS atomic backup storage.
 */
export class ExpoBackupFileSystemAdapter implements AtomicFileSystemPort {
  async ensureDirectory(dirPath: string): Promise<void> {
    const dir = new Directory(dirPath);
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true });
    }
  }

  async writeBytes(dirPath: string, fileName: string, bytes: Uint8Array): Promise<void> {
    const file = new File(new Directory(dirPath), fileName);
    await file.write(bytes);
  }

  async readBytes(dirPath: string, fileName: string): Promise<Uint8Array> {
    const file = new File(new Directory(dirPath), fileName);
    return await file.bytes();
  }

  async atomicReplace(
    dirPath: string,
    tempFileName: string,
    targetFileName: string,
  ): Promise<string> {
    const dir = new Directory(dirPath);
    const tempFile = new File(dir, tempFileName);
    const targetFile = new File(dir, targetFileName);
    await tempFile.move(targetFile, { overwrite: true });
    return targetFile.uri;
  }

  async deleteIfExists(dirPath: string, fileName: string): Promise<void> {
    const file = new File(new Directory(dirPath), fileName);
    if (file.exists) {
      file.delete();
    }
  }

  async listFileNames(dirPath: string): Promise<readonly string[]> {
    const dir = new Directory(dirPath);
    if (!dir.exists) {
      return [];
    }
    return dir.list().map((entry) => entry.name);
  }
}
