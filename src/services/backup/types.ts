/**
 * Versioned `.pfosbackup` envelope & snapshot types
 * (docs/specs/security-model.md §3, ADR-0022).
 *
 * Format guarantees:
 *  - Authenticated encryption: AES-256-GCM with 12-byte CSPRNG nonce and versioned header as AAD.
 *  - Key derivation: scrypt (default, low-RAM mobile safe) or argon2id via MIT-licensed @noble/hashes,
 *    OR raw 256-bit key stored externally in OS SecureStore (never persisted in plaintext).
 *  - Forward compatibility: `formatVersion`, `schemaVersion`, and `extensions` allow future milestones
 *    (M7 budgets, goals, recurring, rules) to extend snapshots cleanly without breaking V1 containers.
 */
import type { CurrencyCode, FxRateSource } from '@/core/currency';
import type { RandomBytesProvider } from '@/core/ids';
import type { TransactionSource, TransactionStatus, TransactionType } from '@/domain/transactions';

export const PFOS_BACKUP_MAGIC = 'PFOS_BACKUP_V1' as const;
export const PFOS_BACKUP_FORMAT_VERSION = 1 as const;
export const PFOS_BACKUP_PAYLOAD_VERSION = 1 as const;
export const PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION = 3 as const;

export const PFOS_BACKUP_MIN_PASSPHRASE_LENGTH = 12;
export const PFOS_BACKUP_MAX_ENVELOPE_BYTES = 50 * 1024 * 1024; // 50 MiB DoS cap
export const PFOS_BACKUP_NONCE_BYTES = 12;
export const PFOS_BACKUP_SALT_BYTES = 16;
export const PFOS_BACKUP_KEY_BYTES = 32;
export const PFOS_BACKUP_GCM_TAG_BYTES = 16;

// KDF security bounds (reject both weak downgrade attacks and mobile OOM / CPU-freeze DoS)
export const MAX_KDF_MEMORY_BYTES = 128 * 1024 * 1024; // 128 MiB hard memory ceiling for mobile Hermes
export const MIN_SCRYPT_N = 1 << 14; // 16384 (16 MiB floor with r=8, p=1)
export const MAX_SCRYPT_N = 1 << 18; // 262144 ceiling
export const DEFAULT_SCRYPT_N = 1 << 15; // 32768 (~32 MiB with r=8, p=1; security-model.md §3)
export const MIN_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
export const MAX_SCRYPT_R = 16;
export const MAX_SCRYPT_P = 4;
export const MAX_SCRYPT_WORK = 1 << 22; // N * r * p ceiling (~4M block-mix units)

export const MIN_ARGON2ID_T = 2;
export const MAX_ARGON2ID_T = 6;
export const MIN_ARGON2ID_M_KIB = 16384; // 16 MiB floor
export const MAX_ARGON2ID_M_KIB = 65536; // 64 MiB ceiling (safe for pure-JS Hermes mobile)
export const MAX_ARGON2ID_WORK_KIB = 262144; // t * m ceiling
export const DEFAULT_ARGON2ID_T = 2;
export const DEFAULT_ARGON2ID_M_KIB = 32768; // 32 MiB
export const DEFAULT_ARGON2ID_P = 1;
export const MAX_ARGON2ID_P = 4;

export type BackupCipher = 'aes-256-gcm';
export type BackupCompression = 'none';
export type BackupKeyMode = 'passphrase' | 'raw_key';

export interface ScryptKdfHeader {
  readonly algorithm: 'scrypt';
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly dkLen: 32;
  readonly saltBase64: string;
}

export interface Argon2idKdfHeader {
  readonly algorithm: 'argon2id';
  readonly t: number;
  readonly m: number;
  readonly p: number;
  readonly dkLen: 32;
  readonly saltBase64: string;
}

export interface RawKeyKdfHeader {
  readonly algorithm: 'none';
}

export type BackupKdfHeader = ScryptKdfHeader | Argon2idKdfHeader | RawKeyKdfHeader;

export interface BackupHeaderV1 {
  readonly magic: typeof PFOS_BACKUP_MAGIC;
  readonly formatVersion: typeof PFOS_BACKUP_FORMAT_VERSION;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly cipher: BackupCipher;
  readonly compression: BackupCompression;
  readonly keyMode: BackupKeyMode;
  readonly kdf: BackupKdfHeader;
  readonly nonceBase64: string;
}

export interface BackupEnvelopeV1 {
  readonly magic: typeof PFOS_BACKUP_MAGIC;
  /** Base64url-encoded UTF-8 JSON of BackupHeaderV1; passed verbatim as AES-256-GCM AAD. */
  readonly header: string;
  /** Base64url-encoded AES-256-GCM ciphertext concatenated with 16-byte authentication tag. */
  readonly ciphertext: string;
}

export interface BackupLedgerRecord {
  readonly id: string;
  readonly name: string;
  readonly reportingCurrency: CurrencyCode;
  readonly timezone: string;
  readonly monthStartDay: number;
  readonly weekStart: number;
}

export interface BackupAccountRecord {
  readonly id: string;
  readonly ledgerId: string;
  readonly name: string;
  readonly kind: string;
  readonly currency: CurrencyCode;
  readonly includeInNetWorth: boolean;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

export interface BackupCategoryRecord {
  readonly id: string;
  readonly ledgerId: string;
  readonly name: string;
  readonly kind: 'income' | 'expense';
  readonly parentId?: string | null;
  readonly slug?: string | null;
  readonly isSystem: boolean;
  readonly deletedAt?: string | null;
}

export interface BackupTransactionLineRecord {
  readonly id: string;
  readonly position: number;
  readonly role: 'primary' | 'split' | 'transfer_out' | 'transfer_in';
  readonly accountId: string;
  readonly categoryId: string | null;
  /** Signed integer minor units encoded as exact decimal string (never float). */
  readonly amountMinor: string;
  readonly currency: CurrencyCode;
  readonly reportingCurrency: CurrencyCode;
  readonly fxRate: string;
  readonly fxRateSource: FxRateSource;
  readonly fxRateDate: string;
  /** Signed integer minor units encoded as exact decimal string (never float). */
  readonly reportingAmountMinor: string;
  readonly memo?: string | null;
}

export interface BackupTransactionRecord {
  readonly id: string;
  readonly ledgerId: string;
  readonly type: TransactionType;
  readonly status: TransactionStatus;
  readonly occurredAt: string;
  readonly localDate: string;
  readonly timezone: string;
  readonly description?: string | null;
  readonly merchantId?: string | null;
  readonly notes?: string | null;
  readonly source: TransactionSource;
  readonly tagIds: readonly string[];
  readonly lines: readonly BackupTransactionLineRecord[];
  readonly deletedAt?: string | null;
}

export interface BackupSnapshotV1 {
  readonly snapshotVersion: 1;
  readonly exportedAt: string;
  readonly appVersion: string;
  readonly schemaVersion: number;
  readonly ledger: BackupLedgerRecord;
  readonly accounts: readonly BackupAccountRecord[];
  readonly categories: readonly BackupCategoryRecord[];
  readonly transactions: readonly BackupTransactionRecord[];
  /** Optional forward-compatible container for future milestone entities (budgets, goals, etc.). */
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export type BackupCredentials =
  | {
      readonly mode: 'passphrase';
      readonly passphrase: string;
    }
  | {
      readonly mode: 'raw_key';
      /** 32-byte key (Uint8Array) or 64-char hex key held in OS SecureStore, never plaintext files. */
      readonly key: Uint8Array | string;
    };

export type BackupKdfOptions =
  | {
      readonly algorithm: 'scrypt';
      readonly N?: number;
      readonly r?: number;
      readonly p?: number;
    }
  | {
      readonly algorithm: 'argon2id';
      readonly t?: number;
      readonly m?: number;
      readonly p?: number;
    };

export interface EncryptBackupOptions {
  readonly randomBytes?: RandomBytesProvider;
  readonly createdAt?: string;
  readonly kdf?: BackupKdfOptions;
  /** Override minimum passphrase length only in tests; defaults to 12. */
  readonly minPassphraseLength?: number;
}

export interface EncryptedBackupResult {
  readonly bytes: Uint8Array;
  readonly header: BackupHeaderV1;
  readonly plaintextSha256: string;
  readonly byteLength: number;
}

export interface DecryptBackupOptions {
  /** Highest local schemaVersion the caller knows how to restore. Defaults to 3. */
  readonly maxSupportedSchemaVersion?: number;
  /** Maximum accepted envelope size in bytes. Defaults to 50 MiB. */
  readonly maxEnvelopeBytes?: number;
  /**
   * Optional forward-compatible migration hook invoked when a decrypted backup's
   * `schemaVersion` is older than the caller's target schema version.
   * Output is always re-validated by `validateBackupSnapshot` before returning.
   */
  readonly migrateSnapshot?: (
    snapshot: BackupSnapshotV1,
    fromSchemaVersion: number,
  ) => BackupSnapshotV1;
}

export interface DecryptedBackupResult {
  readonly snapshot: BackupSnapshotV1;
  readonly header: BackupHeaderV1;
  readonly plaintextSha256: string;
}
