/**
 * Reusable AES-256-GCM encrypted `.pfosbackup` service
 * (docs/specs/security-model.md §3, ADR-0022).
 *
 * Uses audited, zero-dependency, MIT-licensed `@noble/ciphers` (AES-256-GCM)
 * and `@noble/hashes` (scrypt / argon2id / SHA-256).
 *
 * Security invariants:
 *  - Random 12-byte CSPRNG nonce per encryption (rejects all-zero & in-process duplicates).
 *  - Random 16-byte CSPRNG salt per passphrase backup (rejects all-zero).
 *  - Versioned header JSON (base64url) bound as AES-256-GCM AAD; outer envelope restricted to exact keys.
 *  - Combined KDF memory (<= 128 MiB) and work ceilings prevent mobile OOM / JS-thread DoS.
 *  - Inner SHA-256 checksum verified in constant time after decryption.
 *  - Derived key buffers, passphrase bytes, and plaintext buffers are zeroized (`fill(0)`) in `finally`.
 *  - Pure RFC-3629 strict UTF-8 decoder (zero reliance on RN/Hermes `TextDecoder({ fatal: true })`).
 */
import { gcm } from '@noble/ciphers/aes';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

import { defaultSecureRandomBytes, type RandomBytesProvider } from '@/core/ids';
import { logger } from '@/lib/logger';
import {
  BackupDecryptionError,
  BackupFormatError,
  BackupIntegrityError,
  BackupUnsupportedVersionError,
  BackupValidationError,
} from '@/services/backup/errors';
import {
  DEFAULT_ARGON2ID_M_KIB,
  DEFAULT_ARGON2ID_P,
  DEFAULT_ARGON2ID_T,
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  MAX_ARGON2ID_M_KIB,
  MAX_ARGON2ID_P,
  MAX_ARGON2ID_T,
  MAX_ARGON2ID_WORK_KIB,
  MAX_KDF_MEMORY_BYTES,
  MAX_SCRYPT_N,
  MAX_SCRYPT_P,
  MAX_SCRYPT_R,
  MAX_SCRYPT_WORK,
  MIN_ARGON2ID_M_KIB,
  MIN_ARGON2ID_T,
  MIN_SCRYPT_N,
  MIN_SCRYPT_R,
  PFOS_BACKUP_FORMAT_VERSION,
  PFOS_BACKUP_GCM_TAG_BYTES,
  PFOS_BACKUP_KEY_BYTES,
  PFOS_BACKUP_MAGIC,
  PFOS_BACKUP_MAX_ENVELOPE_BYTES,
  PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
  PFOS_BACKUP_MIN_PASSPHRASE_LENGTH,
  PFOS_BACKUP_NONCE_BYTES,
  PFOS_BACKUP_PAYLOAD_VERSION,
  PFOS_BACKUP_SALT_BYTES,
  type BackupCredentials,
  type BackupEnvelopeV1,
  type BackupHeaderV1,
  type BackupKdfHeader,
  type BackupSnapshotV1,
  type DecryptBackupOptions,
  type DecryptedBackupResult,
  type EncryptBackupOptions,
  type EncryptedBackupResult,
} from '@/services/backup/types';
import { assertNoPrototypePollution, validateBackupSnapshot } from '@/services/backup/validation';

const RAW_HEX_KEY_REGEX = /^[0-9a-f]{64}$/i;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64_CHUNK_BYTES = 32766; // Divisible by 3 for chunked O(N) encoding on large backups
const ALLOWED_ENVELOPE_KEYS = new Set(['magic', 'header', 'ciphertext']);
const MAX_RECENT_NONCES = 1024;

// Bounded process-local ring guarding against broken/stuck CSPRNG returning duplicate AES-GCM nonces.
const recentGeneratedNonces = new Set<string>();
const recentNonceQueue: string[] = [];

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function encodeBase64Url(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const end = Math.min(offset + BASE64_CHUNK_BYTES, bytes.length);
    const chars: string[] = [];
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i]!;
      const hasB1 = i + 1 < end;
      const hasB2 = i + 2 < end;
      const b1 = hasB1 ? bytes[i + 1]! : 0;
      const b2 = hasB2 ? bytes[i + 2]! : 0;

      chars.push(BASE64_ALPHABET[(b0 >> 2) & 0x3f]!);
      chars.push(BASE64_ALPHABET[((b0 & 0x03) << 4) | ((b1 >> 4) & 0x0f)]!);
      if (hasB1) {
        chars.push(BASE64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 >> 6) & 0x03)]!);
      }
      if (hasB2) {
        chars.push(BASE64_ALPHABET[b2 & 0x3f]!);
      }
    }
    chunks.push(chars.join(''));
  }
  return chunks.join('');
}

function decodeBase64Url(input: string, fieldName: string): Uint8Array {
  if (typeof input !== 'string' || input.length === 0 || !BASE64URL_REGEX.test(input)) {
    throw new BackupFormatError(`Invalid base64url encoding in ${fieldName}.`);
  }
  const rem = input.length % 4;
  if (rem === 1) {
    throw new BackupFormatError(`Corrupted base64url length in ${fieldName}.`);
  }
  const fullGroups = Math.floor(input.length / 4);
  const extraBytes = rem === 0 ? 0 : rem === 2 ? 1 : 2;
  const out = new Uint8Array(fullGroups * 3 + extraBytes);

  let outIdx = 0;
  let inIdx = 0;
  for (let g = 0; g < fullGroups; g += 1) {
    const c0 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c1 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c2 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c3 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new BackupFormatError(`Invalid base64url character in ${fieldName}.`);
    }
    out[outIdx++] = (c0 << 2) | (c1 >> 4);
    out[outIdx++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    out[outIdx++] = ((c2 & 0x03) << 6) | c3;
  }

  if (rem === 2) {
    const c0 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c1 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    if (c0 < 0 || c1 < 0 || (c1 & 0x0f) !== 0) {
      throw new BackupFormatError(`Invalid trailing base64url bits in ${fieldName}.`);
    }
    out[outIdx++] = (c0 << 2) | (c1 >> 4);
  } else if (rem === 3) {
    const c0 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c1 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    const c2 = BASE64_LOOKUP[input.charCodeAt(inIdx++)] ?? -1;
    if (c0 < 0 || c1 < 0 || c2 < 0 || (c2 & 0x03) !== 0) {
      throw new BackupFormatError(`Invalid trailing base64url bits in ${fieldName}.`);
    }
    out[outIdx++] = (c0 << 2) | (c1 >> 4);
    out[outIdx++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
  }

  return out;
}

/**
 * Pure RFC-3629 strict UTF-8 decoder (identical across Node, Hermes Android, and iOS;
 * avoids RN/Hermes `TextDecoder({ fatal: true })` portability gaps).
 */
function decodeUtf8Strict(bytes: Uint8Array, errorLabel: string): string {
  const chunks: string[] = [];
  let codeUnits: number[] = [];
  const flush = () => {
    if (codeUnits.length > 0) {
      chunks.push(String.fromCharCode(...codeUnits));
      codeUnits = [];
    }
  };

  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 <= 0x7f) {
      codeUnits.push(b0);
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= bytes.length) {
        throw new BackupFormatError(`Truncated UTF-8 sequence in ${errorLabel}.`);
      }
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) {
        throw new BackupFormatError(`Invalid UTF-8 continuation byte in ${errorLabel}.`);
      }
      codeUnits.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= bytes.length) {
        throw new BackupFormatError(`Truncated UTF-8 sequence in ${errorLabel}.`);
      }
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new BackupFormatError(`Invalid UTF-8 continuation byte in ${errorLabel}.`);
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      // Reject overlong encodings (< 0x800) and UTF-16 surrogates (0xD800..0xDFFF)
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new BackupFormatError(`Invalid UTF-8 code point in ${errorLabel}.`);
      }
      codeUnits.push(cp);
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= bytes.length) {
        throw new BackupFormatError(`Truncated UTF-8 sequence in ${errorLabel}.`);
      }
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new BackupFormatError(`Invalid UTF-8 continuation byte in ${errorLabel}.`);
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        throw new BackupFormatError(`Invalid UTF-8 code point in ${errorLabel}.`);
      }
      const adjusted = cp - 0x10000;
      codeUnits.push(0xd800 | (adjusted >> 10), 0xdc00 | (adjusted & 0x3ff));
    } else {
      throw new BackupFormatError(`Invalid UTF-8 lead byte in ${errorLabel}.`);
    }

    if (codeUnits.length >= 16384) {
      flush();
    }
  }

  flush();
  return chunks.join('');
}

function constantTimeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function parseRawKey(keyInput: Uint8Array | string): Uint8Array {
  if (keyInput instanceof Uint8Array) {
    if (keyInput.length !== PFOS_BACKUP_KEY_BYTES) {
      throw new BackupValidationError(
        `Raw backup key must be exactly ${PFOS_BACKUP_KEY_BYTES} bytes.`,
        'credentials.key',
      );
    }
    return new Uint8Array(keyInput);
  }
  if (typeof keyInput === 'string') {
    const trimmed = keyInput.trim();
    if (!RAW_HEX_KEY_REGEX.test(trimmed)) {
      throw new BackupValidationError(
        'Raw hex backup key must be exactly 64 hexadecimal characters (256 bits).',
        'credentials.key',
      );
    }
    const out = new Uint8Array(PFOS_BACKUP_KEY_BYTES);
    for (let i = 0; i < PFOS_BACKUP_KEY_BYTES; i += 1) {
      out[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  throw new BackupValidationError('Unsupported raw backup key type.', 'credentials.key');
}

function assertValidKdfHeader(kdf: unknown, keyMode: string): BackupKdfHeader {
  if (typeof kdf !== 'object' || kdf === null || Array.isArray(kdf)) {
    throw new BackupFormatError('Backup header is missing valid kdf metadata.');
  }
  const rec = kdf as Record<string, unknown>;

  if (keyMode === 'raw_key') {
    if (rec.algorithm !== 'none') {
      throw new BackupFormatError('Raw-key backup header must specify kdf.algorithm = "none".');
    }
    return { algorithm: 'none' };
  }

  if (rec.algorithm === 'scrypt') {
    const N = rec.N;
    const r = rec.r;
    const p = rec.p;
    const dkLen = rec.dkLen;
    const saltBase64 = rec.saltBase64;
    if (
      typeof N !== 'number' ||
      !isPowerOfTwo(N) ||
      N < MIN_SCRYPT_N ||
      N > MAX_SCRYPT_N ||
      typeof r !== 'number' ||
      !Number.isInteger(r) ||
      r < MIN_SCRYPT_R ||
      r > MAX_SCRYPT_R ||
      typeof p !== 'number' ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > MAX_SCRYPT_P ||
      dkLen !== PFOS_BACKUP_KEY_BYTES ||
      typeof saltBase64 !== 'string'
    ) {
      throw new BackupValidationError('Scrypt KDF parameters are outside allowed security bounds.');
    }
    // Enforce combined memory ceiling (128 * r * (N + p + 1) <= 128 MiB) & CPU work cap.
    const estimatedMemBytes = 128 * r * (N + p + 1);
    const workUnits = N * r * p;
    if (estimatedMemBytes > MAX_KDF_MEMORY_BYTES || workUnits > MAX_SCRYPT_WORK) {
      throw new BackupValidationError(
        'Scrypt KDF memory or CPU work parameters exceed mobile safety limits.',
      );
    }
    const saltBytes = decodeBase64Url(saltBase64, 'kdf.saltBase64');
    if (saltBytes.length !== PFOS_BACKUP_SALT_BYTES) {
      throw new BackupFormatError('Backup salt has invalid byte length.');
    }
    return { algorithm: 'scrypt', N, r, p, dkLen: 32, saltBase64 };
  }

  if (rec.algorithm === 'argon2id') {
    const t = rec.t;
    const m = rec.m;
    const p = rec.p;
    const dkLen = rec.dkLen;
    const saltBase64 = rec.saltBase64;
    if (
      typeof t !== 'number' ||
      !Number.isInteger(t) ||
      t < MIN_ARGON2ID_T ||
      t > MAX_ARGON2ID_T ||
      typeof m !== 'number' ||
      !Number.isInteger(m) ||
      m < MIN_ARGON2ID_M_KIB ||
      m > MAX_ARGON2ID_M_KIB ||
      typeof p !== 'number' ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > MAX_ARGON2ID_P ||
      m < 8 * p ||
      dkLen !== PFOS_BACKUP_KEY_BYTES ||
      typeof saltBase64 !== 'string'
    ) {
      throw new BackupValidationError(
        'Argon2id KDF parameters are outside allowed security bounds.',
      );
    }
    const estimatedMemBytes = m * 1024;
    const workKib = t * m;
    if (estimatedMemBytes > MAX_KDF_MEMORY_BYTES || workKib > MAX_ARGON2ID_WORK_KIB) {
      throw new BackupValidationError(
        'Argon2id KDF memory or CPU work parameters exceed mobile safety limits.',
      );
    }
    const saltBytes = decodeBase64Url(saltBase64, 'kdf.saltBase64');
    if (saltBytes.length !== PFOS_BACKUP_SALT_BYTES) {
      throw new BackupFormatError('Backup salt has invalid byte length.');
    }
    return { algorithm: 'argon2id', t, m, p, dkLen: 32, saltBase64 };
  }

  throw new BackupUnsupportedVersionError(
    `Unsupported backup KDF algorithm "${String(rec.algorithm)}".`,
    String(rec.algorithm),
  );
}

async function deriveKeyForHeader(
  credentials: BackupCredentials,
  header: BackupHeaderV1,
): Promise<Uint8Array> {
  if (header.keyMode !== credentials.mode) {
    throw new BackupDecryptionError(
      `Backup requires "${header.keyMode}" credentials, received "${credentials.mode}".`,
    );
  }

  if (credentials.mode === 'raw_key') {
    return parseRawKey(credentials.key);
  }

  if (typeof credentials.passphrase !== 'string' || credentials.passphrase.length === 0) {
    throw new BackupDecryptionError('Passphrase is required to decrypt this backup.');
  }

  const passphraseBytes = utf8ToBytes(credentials.passphrase);
  try {
    if (header.kdf.algorithm === 'scrypt') {
      const salt = decodeBase64Url(header.kdf.saltBase64, 'kdf.saltBase64');
      return await scryptAsync(passphraseBytes, salt, {
        N: header.kdf.N,
        r: header.kdf.r,
        p: header.kdf.p,
        dkLen: PFOS_BACKUP_KEY_BYTES,
        maxmem: MAX_KDF_MEMORY_BYTES,
      });
    }
    if (header.kdf.algorithm === 'argon2id') {
      const salt = decodeBase64Url(header.kdf.saltBase64, 'kdf.saltBase64');
      return await argon2idAsync(passphraseBytes, salt, {
        t: header.kdf.t,
        m: header.kdf.m,
        p: header.kdf.p,
        dkLen: PFOS_BACKUP_KEY_BYTES,
        maxmem: MAX_KDF_MEMORY_BYTES,
      });
    }
    throw new BackupUnsupportedVersionError('Unsupported KDF algorithm for passphrase mode.');
  } finally {
    passphraseBytes.fill(0);
  }
}

function generateSecureBytes(
  randomBytes: RandomBytesProvider,
  length: number,
  label: string,
): Uint8Array {
  const out = randomBytes(length);
  if (!(out instanceof Uint8Array) || out.length !== length) {
    throw new BackupValidationError(
      `CSPRNG returned invalid byte length for ${label} (expected ${length}).`,
    );
  }
  let nonZeroAccumulator = 0;
  for (let i = 0; i < out.length; i += 1) {
    nonZeroAccumulator |= out[i]!;
  }
  if (nonZeroAccumulator === 0) {
    throw new BackupValidationError(
      `CSPRNG returned all-zero buffer for ${label}; refusing insecure cryptographic operation.`,
    );
  }
  return out;
}

function registerFreshNonce(nonceBase64: string): void {
  if (recentGeneratedNonces.has(nonceBase64)) {
    throw new BackupValidationError(
      'CSPRNG produced a repeated AES-GCM nonce; aborting encryption to prevent nonce reuse.',
    );
  }
  recentGeneratedNonces.add(nonceBase64);
  recentNonceQueue.push(nonceBase64);
  if (recentNonceQueue.length > MAX_RECENT_NONCES) {
    const oldest = recentNonceQueue.shift();
    if (oldest !== undefined) {
      recentGeneratedNonces.delete(oldest);
    }
  }
}

interface ParsedEnvelopeInternal {
  readonly header: BackupHeaderV1;
  readonly rawHeaderBase64: string;
  readonly ciphertextBytes: Uint8Array;
  readonly nonceBytes: Uint8Array;
}

function parseEnvelopeInternal(
  bytes: Uint8Array,
  maxEnvelopeBytes: number,
  maxSupportedSchemaVersion: number,
): ParsedEnvelopeInternal {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new BackupFormatError('Backup file is empty.');
  }
  if (bytes.length > maxEnvelopeBytes) {
    throw new BackupFormatError('Backup file exceeds maximum supported size.');
  }

  const text = decodeUtf8Strict(bytes, 'backup envelope');
  let rawEnvelope: unknown;
  try {
    rawEnvelope = JSON.parse(text);
  } catch {
    throw new BackupFormatError('Backup file is not valid JSON.');
  }

  assertNoPrototypePollution(rawEnvelope, 'envelope');
  if (typeof rawEnvelope !== 'object' || rawEnvelope === null || Array.isArray(rawEnvelope)) {
    throw new BackupFormatError('Backup envelope must be a JSON object.');
  }
  const env = rawEnvelope as Record<string, unknown>;
  for (const key of Object.keys(env)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      throw new BackupFormatError(`Unexpected unauthenticated key "${key}" in backup envelope.`);
    }
  }

  if (typeof env.magic !== 'string' || !env.magic.startsWith('PFOS_BACKUP_')) {
    throw new BackupFormatError('Unrecognized backup file magic header.');
  }
  if (env.magic !== PFOS_BACKUP_MAGIC) {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup magic version "${env.magic}".`,
      env.magic,
    );
  }
  if (typeof env.header !== 'string' || typeof env.ciphertext !== 'string') {
    throw new BackupFormatError('Backup envelope is missing header or ciphertext fields.');
  }

  const headerBytes = decodeBase64Url(env.header, 'envelope.header');
  const headerText = decodeUtf8Strict(headerBytes, 'backup header');
  let rawHeader: unknown;
  try {
    rawHeader = JSON.parse(headerText);
  } catch {
    throw new BackupFormatError('Backup header is not valid JSON.');
  }

  assertNoPrototypePollution(rawHeader, 'header');
  if (typeof rawHeader !== 'object' || rawHeader === null || Array.isArray(rawHeader)) {
    throw new BackupFormatError('Backup header must be a JSON object.');
  }
  const hdr = rawHeader as Record<string, unknown>;
  if (hdr.magic !== PFOS_BACKUP_MAGIC) {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup header magic "${String(hdr.magic)}".`,
      String(hdr.magic),
    );
  }
  if (hdr.formatVersion !== PFOS_BACKUP_FORMAT_VERSION) {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup formatVersion ${String(hdr.formatVersion)} (supported: ${PFOS_BACKUP_FORMAT_VERSION}).`,
      typeof hdr.formatVersion === 'number' ? hdr.formatVersion : String(hdr.formatVersion),
    );
  }
  if (
    typeof hdr.schemaVersion !== 'number' ||
    !Number.isInteger(hdr.schemaVersion) ||
    hdr.schemaVersion < 1
  ) {
    throw new BackupFormatError('Backup header has invalid schemaVersion.');
  }
  if (hdr.schemaVersion > maxSupportedSchemaVersion) {
    throw new BackupUnsupportedVersionError(
      `Backup schemaVersion ${hdr.schemaVersion} is newer than supported version ${maxSupportedSchemaVersion}.`,
      hdr.schemaVersion,
    );
  }
  if (hdr.cipher !== 'aes-256-gcm') {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup cipher "${String(hdr.cipher)}".`,
      String(hdr.cipher),
    );
  }
  if (hdr.compression !== 'none') {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup compression "${String(hdr.compression)}".`,
      String(hdr.compression),
    );
  }
  if (hdr.keyMode !== 'passphrase' && hdr.keyMode !== 'raw_key') {
    throw new BackupFormatError('Backup header has invalid keyMode.');
  }
  if (
    typeof hdr.createdAt !== 'string' ||
    hdr.createdAt.length === 0 ||
    hdr.createdAt.length > 64 ||
    Number.isNaN(Date.parse(hdr.createdAt))
  ) {
    throw new BackupFormatError('Backup header has missing or invalid createdAt timestamp.');
  }
  if (typeof hdr.nonceBase64 !== 'string') {
    throw new BackupFormatError('Backup header is missing nonceBase64.');
  }

  const kdf = assertValidKdfHeader(hdr.kdf, hdr.keyMode);
  const nonceBytes = decodeBase64Url(hdr.nonceBase64, 'header.nonceBase64');
  if (nonceBytes.length !== PFOS_BACKUP_NONCE_BYTES) {
    throw new BackupFormatError('Backup nonce has invalid byte length.');
  }

  const ciphertextBytes = decodeBase64Url(env.ciphertext, 'envelope.ciphertext');
  if (ciphertextBytes.length < PFOS_BACKUP_GCM_TAG_BYTES + 1) {
    throw new BackupFormatError('Backup ciphertext is truncated.');
  }

  const header: BackupHeaderV1 = {
    magic: PFOS_BACKUP_MAGIC,
    formatVersion: PFOS_BACKUP_FORMAT_VERSION,
    schemaVersion: hdr.schemaVersion,
    createdAt: hdr.createdAt,
    cipher: 'aes-256-gcm',
    compression: 'none',
    keyMode: hdr.keyMode,
    kdf,
    nonceBase64: hdr.nonceBase64,
  };

  return {
    header,
    rawHeaderBase64: env.header,
    ciphertextBytes,
    nonceBytes,
  };
}

/**
 * Parses and validates the versioned envelope and header WITHOUT decrypting the payload.
 */
export function inspectBackupEnvelope(
  bytes: Uint8Array,
  options?: DecryptBackupOptions,
): BackupHeaderV1 {
  const parsed = parseEnvelopeInternal(
    bytes,
    options?.maxEnvelopeBytes ?? PFOS_BACKUP_MAX_ENVELOPE_BYTES,
    options?.maxSupportedSchemaVersion ?? PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION,
  );
  return parsed.header;
}

/**
 * Encrypts a validated BackupSnapshotV1 into an authenticated AES-256-GCM `.pfosbackup` container.
 */
export async function encryptBackup(
  snapshot: BackupSnapshotV1,
  credentials: BackupCredentials,
  options?: EncryptBackupOptions,
): Promise<EncryptedBackupResult> {
  const validatedSnapshot = validateBackupSnapshot(snapshot);
  const randomBytes = options?.randomBytes ?? defaultSecureRandomBytes;
  const minPassphraseLength = options?.minPassphraseLength ?? PFOS_BACKUP_MIN_PASSPHRASE_LENGTH;

  let kdfHeader: BackupKdfHeader;
  if (credentials.mode === 'passphrase') {
    if (
      typeof credentials.passphrase !== 'string' ||
      credentials.passphrase.length < minPassphraseLength
    ) {
      throw new BackupValidationError(
        `Backup passphrase must be at least ${minPassphraseLength} characters.`,
        'credentials.passphrase',
      );
    }
    const salt = generateSecureBytes(randomBytes, PFOS_BACKUP_SALT_BYTES, 'salt');
    const saltBase64 = encodeBase64Url(salt);
    const kdfOpt = options?.kdf ?? {
      algorithm: 'scrypt',
      N: DEFAULT_SCRYPT_N,
      r: DEFAULT_SCRYPT_R,
      p: DEFAULT_SCRYPT_P,
    };

    if (kdfOpt.algorithm === 'scrypt') {
      kdfHeader = assertValidKdfHeader(
        {
          algorithm: 'scrypt',
          N: kdfOpt.N ?? DEFAULT_SCRYPT_N,
          r: kdfOpt.r ?? DEFAULT_SCRYPT_R,
          p: kdfOpt.p ?? DEFAULT_SCRYPT_P,
          dkLen: 32,
          saltBase64,
        },
        'passphrase',
      );
    } else {
      kdfHeader = assertValidKdfHeader(
        {
          algorithm: 'argon2id',
          t: kdfOpt.t ?? DEFAULT_ARGON2ID_T,
          m: kdfOpt.m ?? DEFAULT_ARGON2ID_M_KIB,
          p: kdfOpt.p ?? DEFAULT_ARGON2ID_P,
          dkLen: 32,
          saltBase64,
        },
        'passphrase',
      );
    }
  } else {
    kdfHeader = { algorithm: 'none' };
  }

  const nonce = generateSecureBytes(randomBytes, PFOS_BACKUP_NONCE_BYTES, 'nonce');
  const nonceBase64 = encodeBase64Url(nonce);
  registerFreshNonce(nonceBase64);

  const createdAt = options?.createdAt ?? new Date().toISOString();
  if (createdAt.length === 0 || createdAt.length > 64 || Number.isNaN(Date.parse(createdAt))) {
    throw new BackupValidationError('Invalid backup createdAt timestamp.', 'createdAt');
  }

  const header: BackupHeaderV1 = {
    magic: PFOS_BACKUP_MAGIC,
    formatVersion: PFOS_BACKUP_FORMAT_VERSION,
    schemaVersion: validatedSnapshot.schemaVersion,
    createdAt,
    cipher: 'aes-256-gcm',
    compression: 'none',
    keyMode: credentials.mode,
    kdf: kdfHeader,
    nonceBase64,
  };

  const headerBase64 = encodeBase64Url(utf8ToBytes(JSON.stringify(header)));
  const aadBytes = utf8ToBytes(headerBase64);

  const canonicalDataJson = JSON.stringify(validatedSnapshot);
  const plaintextSha256 = bytesToHex(sha256(utf8ToBytes(canonicalDataJson)));
  const innerBytes = utf8ToBytes(
    JSON.stringify({
      payloadVersion: PFOS_BACKUP_PAYLOAD_VERSION,
      plaintextSha256,
      dataJson: canonicalDataJson,
    }),
  );

  const key = await deriveKeyForHeader(credentials, header);
  let ciphertext: Uint8Array;
  try {
    ciphertext = gcm(key, nonce, aadBytes).encrypt(innerBytes);
  } finally {
    key.fill(0);
    innerBytes.fill(0);
  }

  const envelope: BackupEnvelopeV1 = {
    magic: PFOS_BACKUP_MAGIC,
    header: headerBase64,
    ciphertext: encodeBase64Url(ciphertext),
  };

  const envelopeBytes = utf8ToBytes(JSON.stringify(envelope));
  if (envelopeBytes.length > PFOS_BACKUP_MAX_ENVELOPE_BYTES) {
    throw new BackupValidationError('Encrypted backup exceeds maximum supported envelope size.');
  }

  logger.info('backup.crypto', 'backup_encrypted', {
    formatVersion: header.formatVersion,
    schemaVersion: header.schemaVersion,
    keyMode: header.keyMode,
    kdfAlgorithm: header.kdf.algorithm,
    byteLength: envelopeBytes.length,
  });

  return {
    bytes: envelopeBytes,
    header,
    plaintextSha256,
    byteLength: envelopeBytes.length,
  };
}

/**
 * Decrypts, authenticates, verifies integrity, validates, and optionally migrates
 * an encrypted `.pfosbackup` container before returning restore-ready data.
 */
export async function decryptBackup(
  bytes: Uint8Array,
  credentials: BackupCredentials,
  options?: DecryptBackupOptions,
): Promise<DecryptedBackupResult> {
  const maxSupportedSchemaVersion =
    options?.maxSupportedSchemaVersion ?? PFOS_BACKUP_MAX_SUPPORTED_SCHEMA_VERSION;
  const parsed = parseEnvelopeInternal(
    bytes,
    options?.maxEnvelopeBytes ?? PFOS_BACKUP_MAX_ENVELOPE_BYTES,
    maxSupportedSchemaVersion,
  );

  const aadBytes = utf8ToBytes(parsed.rawHeaderBase64);
  const key = await deriveKeyForHeader(credentials, parsed.header);
  let plaintextBytes: Uint8Array;
  try {
    plaintextBytes = gcm(key, parsed.nonceBytes, aadBytes).decrypt(parsed.ciphertextBytes);
  } catch {
    throw new BackupDecryptionError();
  } finally {
    key.fill(0);
  }

  let innerText: string;
  try {
    innerText = decodeUtf8Strict(plaintextBytes, 'decrypted backup payload');
  } finally {
    plaintextBytes.fill(0);
  }

  let innerObj: unknown;
  try {
    innerObj = JSON.parse(innerText);
  } catch {
    throw new BackupIntegrityError('Decrypted backup payload is not valid JSON.');
  }

  assertNoPrototypePollution(innerObj, 'innerPayload');
  if (typeof innerObj !== 'object' || innerObj === null || Array.isArray(innerObj)) {
    throw new BackupIntegrityError('Decrypted backup payload has unexpected structure.');
  }
  const inner = innerObj as Record<string, unknown>;
  if (inner.payloadVersion !== PFOS_BACKUP_PAYLOAD_VERSION) {
    throw new BackupUnsupportedVersionError(
      `Unsupported backup payloadVersion ${String(inner.payloadVersion)}.`,
      typeof inner.payloadVersion === 'number'
        ? inner.payloadVersion
        : String(inner.payloadVersion),
    );
  }
  if (typeof inner.plaintextSha256 !== 'string' || typeof inner.dataJson !== 'string') {
    throw new BackupIntegrityError('Decrypted backup payload is missing checksum or data.');
  }

  const computedSha256 = bytesToHex(sha256(utf8ToBytes(inner.dataJson)));
  if (!constantTimeEqualAscii(computedSha256, inner.plaintextSha256)) {
    throw new BackupIntegrityError('Decrypted backup SHA-256 checksum mismatch.');
  }

  let rawSnapshot: unknown;
  try {
    rawSnapshot = JSON.parse(inner.dataJson);
  } catch {
    throw new BackupIntegrityError('Decrypted backup snapshot JSON is corrupted.');
  }

  let snapshot = validateBackupSnapshot(rawSnapshot);
  if (snapshot.schemaVersion !== parsed.header.schemaVersion) {
    throw new BackupIntegrityError(
      'Backup header schemaVersion does not match payload schemaVersion.',
    );
  }

  if (options?.migrateSnapshot && snapshot.schemaVersion < maxSupportedSchemaVersion) {
    const clonedForMigration = JSON.parse(JSON.stringify(snapshot)) as BackupSnapshotV1;
    const migrated = validateBackupSnapshot(
      options.migrateSnapshot(clonedForMigration, parsed.header.schemaVersion),
    );
    if (migrated.schemaVersion < parsed.header.schemaVersion) {
      throw new BackupValidationError(
        `Backup migration downgraded schemaVersion from ${parsed.header.schemaVersion} to ${migrated.schemaVersion}.`,
        'schemaVersion',
      );
    }
    if (migrated.schemaVersion > maxSupportedSchemaVersion) {
      throw new BackupUnsupportedVersionError(
        `Migrated backup schemaVersion ${migrated.schemaVersion} exceeds supported version ${maxSupportedSchemaVersion}.`,
        migrated.schemaVersion,
      );
    }
    snapshot = migrated;
  }

  logger.info('backup.crypto', 'backup_decrypted', {
    formatVersion: parsed.header.formatVersion,
    schemaVersion: snapshot.schemaVersion,
    keyMode: parsed.header.keyMode,
    accountCount: snapshot.accounts.length,
    transactionCount: snapshot.transactions.length,
  });

  return {
    snapshot,
    header: parsed.header,
    plaintextSha256: computedSha256,
  };
}
