/**
 * RFC 9562 UUIDv5 (deterministic) and UUIDv7 (time-ordered, CSPRNG-backed) identifiers
 * plus the Personal Finance OS deterministic ID catalogue (docs/specs/data-model.md §8, ADR-0013).
 *
 * Pure TypeScript — NEVER falls back to Math.random().
 */
import { sha1Bytes, utf8Encode } from '@/core/ids/sha1';
import { isValidIsoLocalDate } from '@/core/time/localDate';

export type Uuid = string & { readonly __brand: 'Uuid' };

/**
 * Fixed Personal Finance OS UUIDv5 namespace (docs/specs/data-model.md §8).
 * Never change once data is created.
 */
export const PFOS_NAMESPACE = '5efe0234-a7a8-454c-80d7-96a835404b35' as Uuid;

const UUID_ANY_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V5_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export type RandomBytesProvider = (byteLength: number) => Uint8Array;

export class InvalidUuidError extends Error {
  constructor(value: string, detail?: string) {
    super(detail ? `Invalid UUID "${value}": ${detail}` : `Invalid UUID "${value}"`);
    this.name = 'InvalidUuidError';
  }
}

export class SecureRandomUnavailableError extends Error {
  constructor() {
    super(
      'Cryptographically secure random source (crypto.getRandomValues) is unavailable. Refusing to fall back to Math.random().',
    );
    this.name = 'SecureRandomUnavailableError';
  }
}

export function isValidUuid(value: string): value is Uuid {
  return UUID_ANY_REGEX.test(value);
}

export function isUuidV5(value: string): value is Uuid {
  return UUID_V5_REGEX.test(value);
}

export function isUuidV7(value: string): value is Uuid {
  return UUID_V7_REGEX.test(value);
}

export function assertUuid(value: string): Uuid {
  if (!isValidUuid(value)) {
    throw new InvalidUuidError(value);
  }
  return value.toLowerCase() as Uuid;
}

function uuidToBytes(uuid: string): Uint8Array {
  const canonical = assertUuid(uuid).replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = parseInt(canonical.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): Uuid {
  if (bytes.length !== 16) {
    throw new InvalidUuidError('', `expected 16 bytes, received ${bytes.length}`);
  }
  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as Uuid;
}

/**
 * Generates an RFC 9562 / RFC 4122 deterministic UUIDv5 (SHA-1) from a namespace UUID and UTF-8 name.
 */
export function uuidv5(namespace: string, name: string): Uuid {
  const nsBytes = uuidToBytes(namespace);
  const nameBytes = utf8Encode(name);

  const combined = new Uint8Array(nsBytes.length + nameBytes.length);
  combined.set(nsBytes, 0);
  combined.set(nameBytes, nsBytes.length);

  const digest = sha1Bytes(combined);
  const uuidBytes = digest.slice(0, 16);

  // Set version 5 (0101) and RFC 4122/9562 variant (10xx).
  uuidBytes[6] = (uuidBytes[6]! & 0x0f) | 0x50;
  uuidBytes[8] = (uuidBytes[8]! & 0x3f) | 0x80;

  return bytesToUuid(uuidBytes);
}

/**
 * Default CSPRNG provider using Web Crypto API (Node 22+, browsers, React Native crypto).
 * Never falls back to Math.random().
 */
export function defaultSecureRandomBytes(byteLength: number): Uint8Array {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new SecureRandomUnavailableError();
  }
  const buffer = new Uint8Array(byteLength);
  cryptoObj.getRandomValues(buffer);
  return buffer;
}

export interface UuidV7Options {
  readonly nowMs?: number;
  readonly randomBytes?: RandomBytesProvider;
}

const MAX_UUIDV7_TIMESTAMP_MS = 0xffff_ffff_ffff; // 2^48 - 1

function encodeUuidV7Bytes(timestampMs: number, randA12Bit: number, randB8Bytes: Uint8Array): Uuid {
  const bytes = new Uint8Array(16);

  // 48-bit big-endian Unix epoch milliseconds in bytes 0..5.
  const tsBig = BigInt(timestampMs);
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  // Byte 6..7: version 7 (0111) + 12-bit rand_a.
  bytes[6] = 0x70 | ((randA12Bit >> 8) & 0x0f);
  bytes[7] = randA12Bit & 0xff;

  // Byte 8..15: RFC 9562 variant (10xx) + 62-bit rand_b.
  bytes[8] = 0x80 | (randB8Bytes[0]! & 0x3f);
  for (let i = 1; i < 8; i += 1) {
    bytes[8 + i] = randB8Bytes[i]!;
  }

  return bytesToUuid(bytes);
}

/**
 * Generates an RFC 9562 UUIDv7 using a cryptographically secure random byte source.
 */
export function uuidv7(options: UuidV7Options = {}): Uuid {
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_UUIDV7_TIMESTAMP_MS) {
    throw new RangeError(
      `Invalid UUIDv7 timestamp "${nowMs}": expected integer in [0, ${MAX_UUIDV7_TIMESTAMP_MS}]`,
    );
  }

  const getRandom = options.randomBytes ?? defaultSecureRandomBytes;
  const rnd = getRandom(10);
  if (!(rnd instanceof Uint8Array) || rnd.length < 10) {
    throw new Error('RandomBytesProvider must return a Uint8Array of at least 10 bytes.');
  }

  const randA = ((rnd[0]! & 0x0f) << 8) | rnd[1]!;
  return encodeUuidV7Bytes(nowMs, randA, rnd.subarray(2, 10));
}

/**
 * Stateful monotonic UUIDv7 generator: guarantees strictly increasing lexicographic UUIDs
 * even when called multiple times within the same millisecond or across small clock regressions.
 */
export function createMonotonicUuidv7Generator(randomBytes?: RandomBytesProvider) {
  let lastMs = -1;
  let lastRandA = 0;

  return (nowMs: number = Date.now()): Uuid => {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_UUIDV7_TIMESTAMP_MS) {
      throw new RangeError(`Invalid UUIDv7 timestamp "${nowMs}"`);
    }
    const getRandom = randomBytes ?? defaultSecureRandomBytes;
    const rnd = getRandom(10);
    if (!(rnd instanceof Uint8Array) || rnd.length < 10) {
      throw new Error('RandomBytesProvider must return a Uint8Array of at least 10 bytes.');
    }

    if (nowMs > lastMs) {
      lastMs = nowMs;
      // Leave headroom in 12-bit rand_a for same-ms increments.
      lastRandA = ((rnd[0]! & 0x07) << 8) | rnd[1]!;
    } else {
      lastRandA += 1;
      if (lastRandA > 0x0fff) {
        lastMs += 1;
        if (lastMs > MAX_UUIDV7_TIMESTAMP_MS) {
          throw new RangeError('UUIDv7 timestamp overflow');
        }
        lastRandA = 0;
      }
    }

    return encodeUuidV7Bytes(lastMs, lastRandA, rnd.subarray(2, 10));
  };
}

/**
 * Extracts the 48-bit Unix epoch millisecond timestamp embedded in a UUIDv7.
 */
export function extractUuidV7TimestampMs(uuid: string): number {
  const canonical = assertUuid(uuid);
  if (!isUuidV7(canonical)) {
    throw new InvalidUuidError(uuid, 'not a valid UUIDv7');
  }
  const hex = canonical.replace(/-/g, '').slice(0, 12);
  return parseInt(hex, 16);
}

// --- Deterministic identifier catalogue (docs/specs/data-model.md §8) ---

function assertNonEmptyPart(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`Deterministic ID component "${label}" cannot be empty.`);
  }
  return trimmed;
}

function assertLocalDate(date: string): string {
  if (!isValidIsoLocalDate(date)) {
    throw new Error(`Invalid ISO calendar date "${date}": expected valid Gregorian YYYY-MM-DD.`);
  }
  return date;
}

/**
 * Canonical merchant/tag normalization (docs/specs/data-model.md §5.4):
 * Lowercase, Unicode NFKC, trimmed, punctuation stripped, internal whitespace collapsed.
 */
export function normalizeEntityName(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function deterministicCategoryId(ledgerId: string, slug: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `category:${assertUuid(ledgerId)}:${assertNonEmptyPart('slug', slug).toLowerCase()}`,
  );
}

export function deterministicMerchantId(ledgerId: string, normalizedName: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `merchant:${assertUuid(ledgerId)}:${assertNonEmptyPart('normalizedName', normalizedName)}`,
  );
}

export function deterministicTagId(ledgerId: string, normalizedName: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `tag:${assertUuid(ledgerId)}:${assertNonEmptyPart('normalizedName', normalizedName)}`,
  );
}

export function deterministicBudgetItemId(budgetId: string, categoryId: string): Uuid {
  return uuidv5(PFOS_NAMESPACE, `budget_item:${assertUuid(budgetId)}:${assertUuid(categoryId)}`);
}

export function deterministicBudgetOverrideId(budgetItemId: string, periodStart: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `budget_override:${assertUuid(budgetItemId)}:${assertLocalDate(periodStart)}`,
  );
}

export function deterministicRecurringOccurrenceId(ruleId: string, scheduledDate: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `recurring_occurrence:${assertUuid(ruleId)}:${assertLocalDate(scheduledDate)}`,
  );
}

export function deterministicRecurringTransactionId(ruleId: string, scheduledDate: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `recurring_txn:${assertUuid(ruleId)}:${assertLocalDate(scheduledDate)}`,
  );
}

export function deterministicReceiptId(ledgerId: string, contentHash: string): Uuid {
  const hash = contentHash.trim().toLowerCase();
  if (!SHA256_HEX_REGEX.test(hash)) {
    throw new Error(
      `Invalid receipt content_hash "${contentHash}": expected 64 lowercase hex chars`,
    );
  }
  return uuidv5(PFOS_NAMESPACE, `receipt:${assertUuid(ledgerId)}:${hash}`);
}

export function deterministicUserSettingId(userId: string, key: string): Uuid {
  return uuidv5(
    PFOS_NAMESPACE,
    `user_setting:${assertUuid(userId)}:${assertNonEmptyPart('key', key)}`,
  );
}
