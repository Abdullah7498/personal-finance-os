/**
 * Mandatory destructive-operation export gate (ADR-0022, M4-A §6).
 *
 * Security & data-preservation invariant:
 *   Destructive operations (`replace_local_with_cloud`, `wipe_local_database`,
 *   `delete_cloud_account`, `reset_corrupted_database`) MUST BE BLOCKED if:
 *     1. The user declines the backup export or cancels, OR
 *     2. Encrypted backup creation, persistence, or post-write verification fails.
 *
 * The destructive callback is NEVER invoked unless the encrypted backup completes
 * and passes integrity verification first.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { logger } from '@/lib/logger';
import { encryptBackup, inspectBackupEnvelope } from '@/services/backup/crypto';
import {
  BackupError,
  DestructiveOperationBlockedError,
  type BackupErrorCode,
  type DestructiveBlockReason,
} from '@/services/backup/errors';
import type {
  BackupCredentials,
  BackupHeaderV1,
  BackupSnapshotV1,
  EncryptBackupOptions,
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
  /** Optional read-back bytes from storage so the gate can verify integrity on disk. */
  readonly readBackBytes?: Uint8Array;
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

function verifyPersistedBackupBytes(
  expectedBytes: Uint8Array,
  expectedEnvelopeSha256: string,
  receipt: PersistedBackupReceipt,
): boolean {
  if (
    !receipt ||
    typeof receipt.location !== 'string' ||
    receipt.location.trim().length === 0 ||
    receipt.bytesWritten !== expectedBytes.length
  ) {
    return false;
  }

  if (receipt.readBackBytes !== undefined) {
    if (
      !(receipt.readBackBytes instanceof Uint8Array) ||
      receipt.readBackBytes.length !== expectedBytes.length
    ) {
      return false;
    }
    const readBackSha256 = bytesToHex(sha256(receipt.readBackBytes));
    if (readBackSha256 !== expectedEnvelopeSha256) {
      return false;
    }
    try {
      inspectBackupEnvelope(receipt.readBackBytes);
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Executes a destructive operation ONLY after explicit user consent and a verified
 * encrypted backup export. Returns a structured blocked verdict instead of proceeding
 * whenever consent is declined/cancelled or backup export/verification fails.
 */
export async function runWithDestructiveExportGate<TResult>(
  params: DestructiveGateParams<TResult>,
): Promise<DestructiveGateResult<TResult>> {
  let decision: ExportConsentDecision;
  try {
    decision = await params.requestExportConsent();
  } catch {
    logger.warn('backup.gate', 'consent_prompt_failed', { operation: params.operation });
    return {
      executed: false,
      operation: params.operation,
      blockedReason: 'USER_CANCELLED',
      message: 'Destructive operation blocked because backup export confirmation did not complete.',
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
    receipt = await params.persistBackup(encryptedBytes, header);
  } catch (err) {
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

  if (!verifyPersistedBackupBytes(encryptedBytes, envelopeSha256, receipt)) {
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
