import {
  InvalidUuidError,
  PFOS_NAMESPACE,
  SecureRandomUnavailableError,
  assertUuid,
  createMonotonicUuidv7Generator,
  deterministicBudgetItemId,
  deterministicBudgetOverrideId,
  deterministicCategoryId,
  deterministicMerchantId,
  deterministicReceiptId,
  deterministicRecurringOccurrenceId,
  deterministicRecurringTransactionId,
  deterministicTagId,
  deterministicUserSettingId,
  extractUuidV7TimestampMs,
  isUuidV5,
  isUuidV7,
  isValidUuid,
  normalizeEntityName,
  sha1Bytes,
  utf8Encode,
  uuidv5,
  uuidv7,
} from '@/core/ids';

describe('UUIDv5 & UUIDv7 identifiers (M2.5)', () => {
  it('matches official RFC 9562 / RFC 4122 UUIDv5 test vector', () => {
    // RFC 9562 Appendix A.4: DNS namespace + "www.example.com"
    const DNS_NS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const derived = uuidv5(DNS_NS, 'www.example.com');
    expect(derived).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(isUuidV5(derived)).toBe(true);
    expect(isUuidV7(derived)).toBe(false);
  });

  it('produces identical deterministic IDs for all 9 catalogue entities', () => {
    const ledgerId = '0193b19f-0000-7000-8000-000000000001';
    const userId = '0193b19f-0000-7000-8000-000000000002';
    const budgetId = '0193b19f-0000-7000-8000-000000000003';
    const ruleId = '0193b19f-0000-7000-8000-000000000004';
    const hash = 'a'.repeat(64);

    const cat1 = deterministicCategoryId(ledgerId, 'food.groceries');
    const cat2 = deterministicCategoryId(ledgerId.toUpperCase(), 'FOOD.GROCERIES');
    expect(cat1).toBe(cat2);
    expect(isUuidV5(cat1)).toBe(true);

    const merch = deterministicMerchantId(ledgerId, normalizeEntityName('Imtiaz Super-Market!'));
    expect(merch).toBe(deterministicMerchantId(ledgerId, 'imtiaz super market'));

    const tag = deterministicTagId(ledgerId, normalizeEntityName('  Family  '));
    expect(isUuidV5(tag)).toBe(true);

    const bi = deterministicBudgetItemId(budgetId, cat1);
    const bo = deterministicBudgetOverrideId(bi, '2026-12-01');
    expect(isUuidV5(bi)).toBe(true);
    expect(isUuidV5(bo)).toBe(true);

    const occ = deterministicRecurringOccurrenceId(ruleId, '2026-12-15');
    const recTx = deterministicRecurringTransactionId(ruleId, '2026-12-15');
    expect(occ).not.toBe(recTx);
    expect(isUuidV5(occ)).toBe(true);
    expect(isUuidV5(recTx)).toBe(true);

    const rcpt = deterministicReceiptId(ledgerId, hash);
    const setting = deterministicUserSettingId(userId, 'notifications.budget_alerts');
    expect(isUuidV5(rcpt)).toBe(true);
    expect(isUuidV5(setting)).toBe(true);
    expect(isValidUuid(PFOS_NAMESPACE)).toBe(true);
  });

  it('generates valid RFC 9562 UUIDv7 using secure random bytes and embeds exact timestamp', () => {
    const fixedNow = 1_765_428_710_123;
    const id = uuidv7({ nowMs: fixedNow });
    expect(isUuidV7(id)).toBe(true);
    expect(extractUuidV7TimestampMs(id)).toBe(fixedNow);

    // Deterministic random injection yields reproducible UUIDv7 for tests
    const fixedRandom = (n: number) => new Uint8Array(n).fill(0xab);
    expect(uuidv7({ nowMs: fixedNow, randomBytes: fixedRandom })).toBe(
      uuidv7({ nowMs: fixedNow, randomBytes: fixedRandom }),
    );
  });

  it('guarantees strict monotonicity within the same millisecond via createMonotonicUuidv7Generator', () => {
    const nextId = createMonotonicUuidv7Generator();
    const fixedNow = 1_765_428_710_500;
    const ids = Array.from({ length: 25 }, () => nextId(fixedNow));
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
      expect(isUuidV7(ids[i]!)).toBe(true);
    }
  });

  it('refuses to fall back to Math.random() when crypto.getRandomValues is unavailable', () => {
    const originalCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(() => uuidv7()).toThrow(SecureRandomUnavailableError);
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
        writable: true,
      });
    }
  });

  it('validates UUID formats and rejects malformed inputs', () => {
    expect(() => assertUuid('not-a-uuid')).toThrow(InvalidUuidError);
    expect(() => extractUuidV7TimestampMs(PFOS_NAMESPACE)).toThrow(InvalidUuidError);
    expect(() => deterministicReceiptId(PFOS_NAMESPACE, 'short-hash')).toThrow();
    // Regression: reject impossible calendar dates in deterministic date-keyed IDs
    expect(() => deterministicRecurringOccurrenceId(PFOS_NAMESPACE, '2026-02-30')).toThrow();
  });

  it('matches official FIPS 180-4 SHA-1 vectors (empty + 56-byte boundary) and multi-byte UTF-8', () => {
    const toHex = (bytes: Uint8Array) =>
      Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

    expect(toHex(sha1Bytes(utf8Encode('')))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(
      toHex(sha1Bytes(utf8Encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
    ).toBe('84983e441c3bd26ebaae4aa1f95129e5e54670f1');

    // Multi-byte UTF-8 (Urdu script + 4-byte emoji surrogate pair) matches TextEncoder
    const sample = 'PKR روپے 💰';
    expect(Array.from(utf8Encode(sample))).toEqual(Array.from(new TextEncoder().encode(sample)));
  });
});
