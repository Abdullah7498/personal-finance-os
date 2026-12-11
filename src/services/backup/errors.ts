/**
 * Typed, PII-safe error hierarchy for encrypted backups and destructive-operation gates
 * (docs/specs/security-model.md §3 & §4.3, ADR-0022).
 *
 * Security invariant: error messages MUST NEVER include passphrases, raw keys,
 * plaintext payloads, account names, or transaction amounts.
 */

export type BackupErrorCode =
  | 'BACKUP_INVALID_FORMAT'
  | 'BACKUP_UNSUPPORTED_VERSION'
  | 'BACKUP_DECRYPTION_FAILED'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'BACKUP_VALIDATION_FAILED'
  | 'DESTRUCTIVE_OPERATION_BLOCKED';

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

export class BackupFormatError extends BackupError {
  constructor(message = 'Backup file is corrupted or malformed.') {
    super('BACKUP_INVALID_FORMAT', message);
    this.name = 'BackupFormatError';
  }
}

export class BackupUnsupportedVersionError extends BackupError {
  readonly detectedVersion?: number | string;

  constructor(message: string, detectedVersion?: number | string) {
    super('BACKUP_UNSUPPORTED_VERSION', message);
    this.name = 'BackupUnsupportedVersionError';
    this.detectedVersion = detectedVersion;
  }
}

export class BackupDecryptionError extends BackupError {
  constructor(
    message = 'Failed to decrypt backup: invalid key/passphrase or authenticated data was tampered.',
  ) {
    super('BACKUP_DECRYPTION_FAILED', message);
    this.name = 'BackupDecryptionError';
  }
}

export class BackupIntegrityError extends BackupError {
  constructor(message = 'Backup payload integrity check failed.') {
    super('BACKUP_INTEGRITY_FAILED', message);
    this.name = 'BackupIntegrityError';
  }
}

export class BackupValidationError extends BackupError {
  readonly fieldPath?: string;

  constructor(message: string, fieldPath?: string) {
    super('BACKUP_VALIDATION_FAILED', message);
    this.name = 'BackupValidationError';
    this.fieldPath = fieldPath;
  }
}

export type DestructiveBlockReason =
  | 'USER_DECLINED_EXPORT'
  | 'USER_CANCELLED'
  | 'EXPORT_FAILED'
  | 'EXPORT_VERIFICATION_FAILED'
  | 'OPERATION_IN_PROGRESS';

export class DestructiveOperationBlockedError extends BackupError {
  readonly reason: DestructiveBlockReason;

  constructor(reason: DestructiveBlockReason, message: string) {
    super('DESTRUCTIVE_OPERATION_BLOCKED', message);
    this.name = 'DestructiveOperationBlockedError';
    this.reason = reason;
  }
}

export class BackupUserCancelledError extends BackupError {
  constructor(message = 'Backup export cancelled by user.') {
    super('DESTRUCTIVE_OPERATION_BLOCKED', message);
    this.name = 'BackupUserCancelledError';
  }
}
