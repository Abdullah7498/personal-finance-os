/**
 * Mandatory destructive-operation export gate (ADR-0022, M4-A §6).
 *
 * Security & data-preservation invariants:
 *   1. Single-flight lock: overlapping/concurrent destructive operations are immediately blocked
 *      (`OPERATION_IN_PROGRESS`) so a double-tap or competing flow can never race a DB wipe.
 *   2. Explicit consent required: declining export or cancelling blocks execution (0 calls).
 *   3. Mandatory read-back verification: `persistBackup` receives a defensive copy and MUST
 *      return independently read-back bytes (rejects aliased buffer references, truncated writes,
 *      SHA-256 mismatches, and byte-level corruption) before `executeDestructive()` can run.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { logger } from '@/lib/logger';
import { encryptBackup, inspectBackupEnvelope } from '@/services/backup/crypto';
import {
  BackupError,
  BackupUserCancelledError,
  DestructiveOperationBlockedError,
  type BackupErrorCode,
  type DestructiveBlockReason,
} from '@/services/backup/errors';
import {
  PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
  type BackupCredentials,
  type BackupHeaderV1,
  type BackupSnapshotV1,
  type EncryptBackupOptions,
} from '@/services/backup/types';

export type DestructiveOperationKind =
  | 'replace_local_with_cloud'
  | 'wipe_local_database'
  | 'delete_cloud_account'
  | 'reset_corrupted_database';

export type ExportConsentDecision = 'export_and_proceed' | 'decline_export' | 'cancel';

export interface PersistedBackupReceipt {
  readonly location: string;
  readonly bytesWritten: number;
  /**
   * Mandatory independent read-back bytes loaded from destination storage after flushing.
   * Must NOT be the same Uint8Array reference passed into `persistBackup`.
   */
  readonly readBackBytes: Uint8Array;
}

export interface DestructiveGateParams<TResult> {
  readonly operation: DestructiveOperationKind;
  readonly requestExportConsent: () => Promise<ExportConsentDecision>;
  readonly buildSnapshot: () => Promise<BackupSnapshotV1>;
  readonly getBackupCredentials: () => Promise<BackupCredentials>;
  readonly persistBackup: (
    bytes: Uint8Array,
    header: BackupHeaderV1,
  ) => Promise<PersistedBackupReceipt>;
  readonly executeDestructive: () => Promise<TResult>;
  readonly encryptOptions?: EncryptBackupOptions;
}

export type DestructiveGateResult<TResult> =
  | {
      readonly executed: true;
      readonly operation: DestructiveOperationKind;
      readonly backup: {
        readonly location: string;
        readonly byteLength: number;
        readonly plaintextSha256: string;
        readonly envelopeSha256: string;
        readonly createdAt: string;
      };
      readonly result: TResult;
    }
  | {
      readonly executed: false;
      readonly operation: DestructiveOperationKind;
      readonly blockedReason: DestructiveBlockReason;
      readonly errorCode?: BackupErrorCode | 'UNEXPECTED_ERROR';
      readonly message: string;
    };

let activeGateOperation: DestructiveOperationKind | null = null;

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function verifyPersistedBackupBytes(
  expectedBytes: Uint8Array,
  passedCopy: Uint8Array,
  expectedEnvelopeSha256: string,
  expectedSchemaVersion: number,
  receipt: PersistedBackupReceipt,
): boolean {
  if (
    !receipt ||
    typeof receipt.location !== 'string' ||
    receipt.location.trim().length === 0 ||
    receipt.bytesWritten !== expectedBytes.length ||
    !(receipt.readBackBytes instanceof Uint8Array)
  ) {
    return false;
  }

  // Reject buffer aliasing: storage adapter must supply freshly read-back bytes, not echo input ref.
  if (receipt.readBackBytes === passedCopy || receipt.readBackBytes === expectedBytes) {
    return false;
  }

  if (receipt.readBackBytes.length !== expectedBytes.length) {
    return false;
  }

  const readBackSha256 = bytesToHex(sha256(receipt.readBackBytes));
  if (readBackSha256 !== expectedEnvelopeSha256) {
    return false;
  }

  if (!constantTimeEqualBytes(receipt.readBackBytes, expectedBytes)) {
    return false;
  }

  try {
    inspectBackupEnvelope(receipt.readBackBytes, {
      maxSupportedSchemaVersion: Math.max(
        PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
        expectedSchemaVersion,
      ),
    });
  } catch {
    return false;
  }

  return true;
}

/**
 * Executes a destructive operation ONLY after acquiring the single-flight destructive gate lock,
 * obtaining explicit user consent, and completing a verified encrypted backup export with
 * independent storage read-back verification.
 */
export async function runWithDestructiveExportGate<TResult>(
  params: DestructiveGateParams<TResult>,
): Promise<DestructiveGateResult<TResult>> {
  if (activeGateOperation !== null) {
    logger.warn('backup.gate', 'blocked_concurrent_operation', {
      requestedOperation: params.operation,
      activeOperation: activeGateOperation,
    });
    return {
      executed: false,
      operation: params.operation,
      blockedReason: 'OPERATION_IN_PROGRESS',
      message: 'Another destructive operation is already in progress.',
    };
  }

  activeGateOperation = params.operation;
  try {
    let decision: ExportConsentDecision;
    try {
      decision = await params.requestExportConsent();
    } catch {
      logger.warn('backup.gate', 'consent_prompt_failed', { operation: params.operation });
      return {
        executed: false,
        operation: params.operation,
        blockedReason: 'USER_CANCELLED',
        message:
          'Destructive operation blocked because backup export confirmation did not complete.',
      };
    }

    if (decision === 'decline_export') {
      logger.info('backup.gate', 'blocked_user_declined_export', { operation: params.operation });
      return {
        executed: false,
        operation: params.operation,
        blockedReason: 'USER_DECLINED_EXPORT',
        message:
          'Destructive operation blocked: an encrypted backup export is required before continuing.',
      };
    }

    if (decision !== 'export_and_proceed') {
      logger.info('backup.gate', 'blocked_user_cancelled', { operation: params.operation });
      return {
        executed: false,
        operation: params.operation,
        blockedReason: 'USER_CANCELLED',
        message: 'Destructive operation cancelled by user.',
      };
    }

    let encryptedBytes: Uint8Array;
    let passedCopy: Uint8Array;
    let header: BackupHeaderV1;
    let plaintextSha256: string;
    let envelopeSha256: string;
    let receipt: PersistedBackupReceipt;

    try {
      const snapshot = await params.buildSnapshot();
      const credentials = await params.getBackupCredentials();
      const encrypted = await encryptBackup(snapshot, credentials, params.encryptOptions);
      encryptedBytes = encrypted.bytes;
      header = encrypted.header;
      plaintextSha256 = encrypted.plaintextSha256;
      envelopeSha256 = bytesToHex(sha256(encryptedBytes));
      passedCopy = new Uint8Array(encryptedBytes);
      receipt = await params.persistBackup(passedCopy, header);
    } catch (err) {
      if (err instanceof BackupUserCancelledError) {
        logger.info('backup.gate', 'blocked_credentials_cancelled', {
          operation: params.operation,
        });
        return {
          executed: false,
          operation: params.operation,
          blockedReason: 'USER_CANCELLED',
          message: 'Destructive operation cancelled by user during backup credential entry.',
        };
      }
      const errorCode = err instanceof BackupError ? err.code : 'UNEXPECTED_ERROR';
      logger.warn('backup.gate', 'blocked_export_failed', {
        operation: params.operation,
        errorCode,
      });
      return {
        executed: false,
        operation: params.operation,
        blockedReason: 'EXPORT_FAILED',
        errorCode,
        message: 'Destructive operation blocked because encrypted backup export failed.',
      };
    }

    if (
      !verifyPersistedBackupBytes(
        encryptedBytes,
        passedCopy,
        envelopeSha256,
        header.schemaVersion,
        receipt,
      )
    ) {
      logger.warn('backup.gate', 'blocked_export_verification_failed', {
        operation: params.operation,
      });
      return {
        executed: false,
        operation: params.operation,
        blockedReason: 'EXPORT_VERIFICATION_FAILED',
        errorCode: 'BACKUP_INTEGRITY_FAILED',
        message:
          'Destructive operation blocked because persisted backup failed post-write verification.',
      };
    }

    const result = await params.executeDestructive();
    logger.info('backup.gate', 'destructive_operation_executed', {
      operation: params.operation,
      backupByteLength: encryptedBytes.length,
    });

    return {
      executed: true,
      operation: params.operation,
      backup: {
        location: receipt.location,
        byteLength: encryptedBytes.length,
        plaintextSha256,
        envelopeSha256,
        createdAt: header.createdAt,
      },
      result,
    };
  } finally {
    activeGateOperation = null;
  }
}

/**
 * Convenience wrapper that throws `DestructiveOperationBlockedError` when the gate blocks execution.
 */
export async function requireDestructiveExportGate<TResult>(
  params: DestructiveGateParams<TResult>,
): Promise<Extract<DestructiveGateResult<TResult>, { readonly executed: true }>> {
  const outcome = await runWithDestructiveExportGate(params);
  if (!outcome.executed) {
    throw new DestructiveOperationBlockedError(outcome.blockedReason, outcome.message);
  }
  return outcome;
}
