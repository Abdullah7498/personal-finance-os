/**
 * Local encrypted backup, restore, and guarded-reset workflow (M6 Stage 5, ADR-0022).
 *
 * Strictly delegates all cryptography, envelope validation, atomic temp-file persistence,
 * and destructive-operation export gating to the audited M4-A `src/services/backup` module.
 * Never exposes plaintext SQLite files or logs passphrases.
 */
import { Directory, File, Paths } from 'expo-file-system';

import type { RandomBytesProvider } from '@/core/ids';
import {
  exportRuntimeToBackupSnapshot,
  LOCAL_BACKUP_SCHEMA_VERSION,
  restoreRuntimeFromBackupSnapshot,
  type BackupRestoreCounts,
  type SqliteBackupSnapshot,
} from '@/data/backupBridge';
import type { LocalFinanceRuntime } from '@/data/localRuntime';
import {
  BACKUP_TEMP_INFIX,
  BackupDecryptionError,
  BackupError,
  BackupFormatError,
  BackupIntegrityError,
  BackupUnsupportedVersionError,
  BackupValidationError,
  cleanupOrphanedTempBackups,
  decryptBackup,
  encryptBackup,
  ExpoBackupFileSystemAdapter,
  inspectBackupEnvelope,
  PFOS_BACKUP_MIN_PASSPHRASE_LENGTH,
  runWithDestructiveExportGate,
  writeBackupAtomically,
  type AtomicFileSystemPort,
  type BackupKdfOptions,
  type BackupSnapshotV1,
  type DestructiveGateResult,
  type ExportConsentDecision,
} from '@/services/backup';
import { expoRandomBytes } from '@/services/security';

export interface PassphraseStrength {
  readonly ok: boolean;
  readonly level: 'too_short' | 'fair' | 'strong';
  readonly message: string;
}

export interface SavedBackupListItem {
  readonly fileName: string;
  readonly byteLength: number;
  readonly createdAt: string;
  readonly schemaVersion: number;
  readonly kdfAlgorithm: string;
  readonly validHeader: boolean;
}

export interface CreatedBackupSummary {
  readonly fileName: string;
  readonly location: string;
  readonly byteLength: number;
  readonly createdAt: string;
  readonly kdfAlgorithm: string;
  readonly plaintextSha256: string;
}

export interface DecryptedBackupPreview {
  readonly ledgerName: string;
  readonly reportingCurrency: string;
  readonly exportedAt: string;
  readonly schemaVersion: number;
  readonly accountCount: number;
  readonly categoryCount: number;
  readonly transactionCount: number;
  readonly budgetItemCount: number;
  readonly goalCount: number;
  readonly snapshot: BackupSnapshotV1;
}

export interface BackupWorkflowDeps {
  readonly fsPort?: AtomicFileSystemPort;
  readonly backupDir?: string;
  readonly randomBytes?: RandomBytesProvider;
  readonly kdf?: BackupKdfOptions;
}

export function getDefaultBackupDirectory(): string {
  const base = Paths.document.uri;
  return base.endsWith('/') ? `${base}pfos-backups` : `${base}/pfos-backups`;
}

function resolveDeps(deps?: BackupWorkflowDeps) {
  return {
    fsPort: deps?.fsPort ?? new ExpoBackupFileSystemAdapter(),
    backupDir: deps?.backupDir ?? getDefaultBackupDirectory(),
    randomBytes: deps?.randomBytes ?? expoRandomBytes,
    kdf: deps?.kdf ?? ({ algorithm: 'scrypt' } as BackupKdfOptions),
  };
}

export function evaluatePassphraseStrength(passphrase: string): PassphraseStrength {
  if (passphrase.length < PFOS_BACKUP_MIN_PASSPHRASE_LENGTH) {
    const remaining = PFOS_BACKUP_MIN_PASSPHRASE_LENGTH - passphrase.length;
    return {
      ok: false,
      level: 'too_short',
      message: `Use at least ${PFOS_BACKUP_MIN_PASSPHRASE_LENGTH} characters (${remaining} more needed).`,
    };
  }
  const hasLower = /[a-z]/.test(passphrase);
  const hasUpper = /[A-Z]/.test(passphrase);
  const hasDigit = /\d/.test(passphrase);
  const hasSymbol = /[^A-Za-z0-9]/.test(passphrase);
  const variety = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;

  if (passphrase.length >= 16 && variety >= 3) {
    return {
      ok: true,
      level: 'strong',
      message: 'Strong passphrase for AES-256-GCM + scrypt encryption.',
    };
  }
  return {
    ok: true,
    level: 'fair',
    message: 'Meets minimum length. Adding more words or symbols increases strength.',
  };
}

export function formatBackupErrorForUser(err: unknown): string {
  if (err instanceof BackupDecryptionError) {
    return 'Incorrect passphrase or corrupted backup file. Your local ledger was not modified.';
  }
  if (err instanceof BackupUnsupportedVersionError) {
    return 'This backup was created by a newer app version and cannot be restored here.';
  }
  if (err instanceof BackupFormatError || err instanceof BackupIntegrityError) {
    return 'Selected file is not a valid or intact Personal Finance OS encrypted backup.';
  }
  if (err instanceof BackupValidationError) {
    return `Backup validation failed: ${err.message}`;
  }
  if (err instanceof BackupError) {
    return err.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Encrypted backup operation failed.';
}

function buildBackupFileName(prefix: string, nowMs: number): string {
  const iso = new Date(nowMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${prefix}-${iso}.pfosbackup`;
}

export async function createLocalEncryptedBackup(
  runtime: LocalFinanceRuntime,
  passphrase: string,
  deps?: BackupWorkflowDeps,
): Promise<CreatedBackupSummary> {
  const { fsPort, backupDir, randomBytes, kdf } = resolveDeps(deps);
  await fsPort.ensureDirectory(backupDir);
  await cleanupOrphanedTempBackups(fsPort, backupDir);

  const snapshot = exportRuntimeToBackupSnapshot(runtime) as BackupSnapshotV1;
  const createdAt = new Date(runtime.ctx.nowMs()).toISOString();

  const encrypted = await encryptBackup(
    snapshot,
    { mode: 'passphrase', passphrase },
    { kdf, randomBytes, createdAt },
  );

  const fileName = buildBackupFileName('pfos-backup', runtime.ctx.nowMs());
  const receipt = await writeBackupAtomically(fsPort, backupDir, fileName, encrypted.bytes, {
    schemaVersion: LOCAL_BACKUP_SCHEMA_VERSION,
    randomBytes,
  });

  runtime.recordBackupMetadata(encrypted.header.createdAt, fileName);

  return {
    fileName,
    location: receipt.location,
    byteLength: receipt.bytesWritten,
    createdAt: encrypted.header.createdAt,
    kdfAlgorithm: encrypted.header.kdf.algorithm,
    plaintextSha256: encrypted.plaintextSha256,
  };
}

export async function listSavedEncryptedBackups(
  deps?: BackupWorkflowDeps,
): Promise<SavedBackupListItem[]> {
  const { fsPort, backupDir } = resolveDeps(deps);
  await fsPort.ensureDirectory(backupDir);
  await cleanupOrphanedTempBackups(fsPort, backupDir);

  const names = await fsPort.listFileNames(backupDir);
  const items: SavedBackupListItem[] = [];

  for (const fileName of names) {
    if (!fileName.endsWith('.pfosbackup') || fileName.includes(BACKUP_TEMP_INFIX)) {
      continue;
    }
    try {
      const bytes = await fsPort.readBytes(backupDir, fileName);
      const header = inspectBackupEnvelope(bytes, {
        maxSupportedSchemaVersion: LOCAL_BACKUP_SCHEMA_VERSION,
      });
      items.push({
        fileName,
        byteLength: bytes.length,
        createdAt: header.createdAt,
        schemaVersion: header.schemaVersion,
        kdfAlgorithm: header.kdf.algorithm,
        validHeader: true,
      });
    } catch {
      items.push({
        fileName,
        byteLength: 0,
        createdAt: '',
        schemaVersion: 0,
        kdfAlgorithm: 'unknown',
        validHeader: false,
      });
    }
  }

  items.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.fileName.localeCompare(a.fileName),
  );
  return items;
}

export async function readSavedBackupBytes(
  fileName: string,
  deps?: BackupWorkflowDeps,
): Promise<Uint8Array> {
  const { fsPort, backupDir } = resolveDeps(deps);
  return fsPort.readBytes(backupDir, fileName);
}

/**
 * Copies an already-encrypted `.pfosbackup` file to a user-selected external directory
 * via Android Storage Access Framework / iOS document picker (never exports plaintext SQLite).
 */
export async function exportEncryptedCopyToFolder(
  fileName: string,
  deps?: BackupWorkflowDeps,
): Promise<{ readonly exportedUri: string } | null> {
  const { fsPort, backupDir } = resolveDeps(deps);
  const bytes = await fsPort.readBytes(backupDir, fileName);
  // Verify envelope integrity before copying externally
  inspectBackupEnvelope(bytes, { maxSupportedSchemaVersion: LOCAL_BACKUP_SCHEMA_VERSION });

  const pickedDir = await Directory.pickDirectoryAsync();
  const destFile = pickedDir.createFile(fileName, 'application/octet-stream');
  destFile.write(bytes);
  return { exportedUri: destFile.uri };
}

/**
 * Opens the system file picker to load an external `.pfosbackup` file as raw bytes.
 */
export async function pickExternalBackupFile(): Promise<{
  readonly fileName: string;
  readonly bytes: Uint8Array;
} | null> {
  const picked = await File.pickFileAsync({ mimeTypes: '*/*' });
  if (picked.canceled || !picked.result) {
    return null;
  }
  const file = picked.result;
  const bytes = await file.bytes();
  return {
    fileName: file.name || 'selected.pfosbackup',
    bytes,
  };
}

export async function decryptAndPreviewBackup(
  bytes: Uint8Array,
  passphrase: string,
): Promise<DecryptedBackupPreview> {
  const decrypted = await decryptBackup(
    bytes,
    { mode: 'passphrase', passphrase },
    { maxSupportedSchemaVersion: LOCAL_BACKUP_SCHEMA_VERSION },
  );

  const ext = decrypted.snapshot.extensions?.pfosM6 as
    | {
        readonly budgetItems?: readonly unknown[];
        readonly savingsGoals?: readonly unknown[];
      }
    | undefined;

  return {
    ledgerName: decrypted.snapshot.ledger.name,
    reportingCurrency: decrypted.snapshot.ledger.reportingCurrency,
    exportedAt: decrypted.snapshot.exportedAt,
    schemaVersion: decrypted.snapshot.schemaVersion,
    accountCount: decrypted.snapshot.accounts.length,
    categoryCount: decrypted.snapshot.categories.length,
    transactionCount: decrypted.snapshot.transactions.length,
    budgetItemCount: Array.isArray(ext?.budgetItems) ? ext.budgetItems.length : 0,
    goalCount: Array.isArray(ext?.savingsGoals) ? ext.savingsGoals.length : 0,
    snapshot: decrypted.snapshot,
  };
}

export function applyValidatedBackupRestore(
  runtime: LocalFinanceRuntime,
  snapshot: BackupSnapshotV1,
): BackupRestoreCounts {
  return restoreRuntimeFromBackupSnapshot(runtime, snapshot as SqliteBackupSnapshot);
}

/**
 * Executes local ledger reset strictly behind M4-A's `runWithDestructiveExportGate`.
 * Wiping is blocked if the user declines/cancels or if the pre-reset encrypted safety backup
 * fails encryption or post-write SHA-256 read-back verification.
 */
export async function executeGuardedLocalReset(params: {
  readonly runtime: LocalFinanceRuntime;
  readonly passphrase: string;
  readonly consentDecision: ExportConsentDecision;
  readonly deps?: BackupWorkflowDeps;
}): Promise<DestructiveGateResult<{ readonly safetyBackupFileName: string }>> {
  const { fsPort, backupDir, randomBytes, kdf } = resolveDeps(params.deps);
  const fileName = buildBackupFileName('pfos-pre-reset-backup', params.runtime.ctx.nowMs());

  return runWithDestructiveExportGate({
    operation: 'wipe_local_database',
    requestExportConsent: async () => params.consentDecision,
    buildSnapshot: async () => exportRuntimeToBackupSnapshot(params.runtime) as BackupSnapshotV1,
    getBackupCredentials: async () => ({
      mode: 'passphrase',
      passphrase: params.passphrase,
    }),
    encryptOptions: {
      kdf,
      randomBytes,
      createdAt: new Date(params.runtime.ctx.nowMs()).toISOString(),
    },
    persistBackup: async (bytes, header) => {
      await fsPort.ensureDirectory(backupDir);
      await cleanupOrphanedTempBackups(fsPort, backupDir);
      const receipt = await writeBackupAtomically(fsPort, backupDir, fileName, bytes, {
        schemaVersion: header.schemaVersion,
        randomBytes,
      });
      params.runtime.recordBackupMetadata(header.createdAt, fileName);
      return receipt;
    },
    executeDestructive: async () => {
      params.runtime.wipeLocalLedgerData();
      return { safetyBackupFileName: fileName };
    },
  });
}
