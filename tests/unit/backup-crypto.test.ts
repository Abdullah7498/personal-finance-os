import { gcm } from '@noble/ciphers/aes';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import {
  BackupDecryptionError,
  BackupFormatError,
  BackupIntegrityError,
  BackupUnsupportedVersionError,
  BackupValidationError,
  DEFAULT_SCRYPT_N,
  MIN_SCRYPT_N,
  PFOS_BACKUP_FORMAT_VERSION,
  PFOS_BACKUP_MAGIC,
  decryptBackup,
  encryptBackup,
  inspectBackupEnvelope,
  validateBackupSnapshot,
  type BackupSnapshotV1,
} from '@/services/backup';

const FAST_SCRYPT = { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 };
const FAST_ARGON2 = { algorithm: 'argon2id' as const, t: 1, m: 4096, p: 1 };

function makeSampleSnapshot(overrides?: Partial<BackupSnapshotV1>): BackupSnapshotV1 {
  return {
    snapshotVersion: 1,
    exportedAt: '2026-12-11T07:45:00.000Z',
    appVersion: '0.1.0',
    schemaVersion: 3,
    ledger: {
      id: '11111111-1111-7111-8111-111111111111',
      name: 'Personal PKR Ledger',
      reportingCurrency: 'PKR',
      timezone: 'Asia/Karachi',
      monthStartDay: 1,
      weekStart: 1,
    },
    accounts: [
      {
        id: '22222222-2222-7222-8222-222222222222',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'Meezan Savings Secret Account',
        kind: 'bank',
        currency: 'PKR',
        includeInNetWorth: true,
        archivedAt: null,
        deletedAt: null,
      },
      {
        id: '33333333-3333-7333-8333-333333333333',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'USD Travel Wallet',
        kind: 'savings',
        currency: 'USD',
        includeInNetWorth: true,
        archivedAt: null,
        deletedAt: null,
      },
    ],
    categories: [
      {
        id: '44444444-4444-7444-8444-444444444444',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'Groceries',
        kind: 'expense',
        parentId: null,
        slug: 'expense.groceries',
        isSystem: true,
        deletedAt: null,
      },
    ],
    transactions: [
      {
        id: '55555555-5555-7555-8555-555555555555',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        type: 'transfer',
        status: 'cleared',
        occurredAt: '2026-12-11T07:30:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        description: 'Confidential PKR to USD transfer',
        merchantId: null,
        notes: 'Private memo 987654321',
        source: 'manual',
        tagIds: ['tag-fx'],
        lines: [
          {
            id: '66666666-6666-7666-8666-666666666661',
            position: 0,
            role: 'transfer_out',
            accountId: '22222222-2222-7222-8222-222222222222',
            categoryId: null,
            amountMinor: '-2795000',
            currency: 'PKR',
            reportingCurrency: 'PKR',
            fxRate: '1',
            fxRateSource: 'identity',
            fxRateDate: '2026-12-11',
            reportingAmountMinor: '-2795000',
            memo: null,
          },
          {
            id: '66666666-6666-7666-8666-666666666662',
            position: 1,
            role: 'transfer_in',
            accountId: '33333333-3333-7333-8333-333333333333',
            categoryId: null,
            amountMinor: '10000',
            currency: 'USD',
            reportingCurrency: 'PKR',
            fxRate: '279.5',
            fxRateSource: 'implied_transfer',
            fxRateDate: '2026-12-11',
            reportingAmountMinor: '2795000',
            memo: null,
          },
        ],
        deletedAt: null,
      },
    ],
    extensions: {
      futureBudgetsV2: [{ id: 'b1', limitMinor: '500000' }],
    },
    ...overrides,
  };
}

function makeRawKeyBytes(seed = 0x42): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = (seed + i * 7) & 0xff;
  }
  return out;
}

describe('M4-A Encrypted Backup Service (AES-256-GCM + scrypt/argon2id)', () => {
  const strongPassphrase = 'correct-horse-battery-staple-2026!';

  it('encrypts and decrypts a snapshot with production default scrypt (N=32768) and leaks zero plaintext', async () => {
    const snapshot = makeSampleSnapshot();
    const encrypted = await encryptBackup(snapshot, {
      mode: 'passphrase',
      passphrase: strongPassphrase,
    });

    expect(encrypted.header.magic).toBe(PFOS_BACKUP_MAGIC);
    expect(encrypted.header.formatVersion).toBe(PFOS_BACKUP_FORMAT_VERSION);
    expect(encrypted.header.cipher).toBe('aes-256-gcm');
    expect(encrypted.header.kdf).toMatchObject({
      algorithm: 'scrypt',
      N: DEFAULT_SCRYPT_N,
      r: 8,
      p: 1,
      dkLen: 32,
    });

    // Zero plaintext financial PII or passphrase in serialized encrypted envelope
    const wireText = Buffer.from(encrypted.bytes).toString('utf8');
    expect(wireText).not.toContain('Meezan Savings Secret Account');
    expect(wireText).not.toContain('Confidential PKR to USD transfer');
    expect(wireText).not.toContain('Private memo 987654321');
    expect(wireText).not.toContain('-2795000');
    expect(wireText).not.toContain(strongPassphrase);

    // Header inspection works without decrypting
    const inspected = inspectBackupEnvelope(encrypted.bytes);
    expect(inspected).toEqual(encrypted.header);

    const decrypted = await decryptBackup(encrypted.bytes, {
      mode: 'passphrase',
      passphrase: strongPassphrase,
    });
    expect(decrypted.snapshot).toEqual(snapshot);
    expect(decrypted.plaintextSha256).toBe(encrypted.plaintextSha256);
    expect(decrypted.snapshot.extensions).toEqual({
      futureBudgetsV2: [{ id: 'b1', limitMinor: '500000' }],
    });
  });

  it('supports argon2id passphrase KDF and raw 256-bit SecureStore keys (Uint8Array and 64-hex)', async () => {
    const snapshot = makeSampleSnapshot();

    const argonEncrypted = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FAST_ARGON2 },
    );
    expect(argonEncrypted.header.kdf.algorithm).toBe('argon2id');
    const argonDecrypted = await decryptBackup(argonEncrypted.bytes, {
      mode: 'passphrase',
      passphrase: strongPassphrase,
    });
    expect(argonDecrypted.snapshot).toEqual(snapshot);

    // Raw Uint8Array key: caller buffer must NOT be zeroized by encrypt/decrypt
    const rawKey = makeRawKeyBytes(0x11);
    const rawKeyCopy = new Uint8Array(rawKey);
    const rawHex = Buffer.from(rawKey).toString('hex');

    const rawEncrypted = await encryptBackup(snapshot, { mode: 'raw_key', key: rawKey });
    expect(rawKey).toEqual(rawKeyCopy);
    expect(rawEncrypted.header.keyMode).toBe('raw_key');
    expect(rawEncrypted.header.kdf).toEqual({ algorithm: 'none' });

    const decryptedViaHex = await decryptBackup(rawEncrypted.bytes, {
      mode: 'raw_key',
      key: rawHex,
    });
    expect(decryptedViaHex.snapshot).toEqual(snapshot);
  });

  it('uses fresh CSPRNG nonces and salts on every encryption so identical snapshots produce distinct ciphertexts', async () => {
    const snapshot = makeSampleSnapshot();
    const enc1 = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FAST_SCRYPT },
    );
    const enc2 = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FAST_SCRYPT },
    );

    expect(enc1.header.nonceBase64).not.toBe(enc2.header.nonceBase64);
    expect(enc1.header.kdf.algorithm).toBe('scrypt');
    expect(enc2.header.kdf.algorithm).toBe('scrypt');
    if (enc1.header.kdf.algorithm === 'scrypt' && enc2.header.kdf.algorithm === 'scrypt') {
      expect(enc1.header.kdf.saltBase64).not.toBe(enc2.header.kdf.saltBase64);
    }
    expect(Buffer.from(enc1.bytes).equals(Buffer.from(enc2.bytes))).toBe(false);
  });

  it('rejects wrong passphrase, wrong raw key, and mismatched credential modes', async () => {
    const snapshot = makeSampleSnapshot();
    const passEnc = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FAST_SCRYPT },
    );
    await expect(
      decryptBackup(passEnc.bytes, { mode: 'passphrase', passphrase: 'wrong-passphrase-123456' }),
    ).rejects.toThrow(BackupDecryptionError);

    await expect(
      decryptBackup(passEnc.bytes, { mode: 'raw_key', key: makeRawKeyBytes(0xaa) }),
    ).rejects.toThrow(BackupDecryptionError);

    const rawEnc = await encryptBackup(snapshot, { mode: 'raw_key', key: makeRawKeyBytes(0x22) });
    await expect(
      decryptBackup(rawEnc.bytes, { mode: 'raw_key', key: makeRawKeyBytes(0x33) }),
    ).rejects.toThrow(BackupDecryptionError);

    await expect(
      decryptBackup(rawEnc.bytes, { mode: 'passphrase', passphrase: strongPassphrase }),
    ).rejects.toThrow(BackupDecryptionError);
  });

  it('detects tampering of ciphertext body, GCM authentication tag, and header AAD', async () => {
    const snapshot = makeSampleSnapshot();
    const key = makeRawKeyBytes(0x55);
    const enc = await encryptBackup(snapshot, { mode: 'raw_key', key });
    const parsed = JSON.parse(Buffer.from(enc.bytes).toString('utf8')) as {
      magic: string;
      header: string;
      ciphertext: string;
    };

    // 1. Flip 1 bit in ciphertext body
    const ctBuf = Buffer.from(parsed.ciphertext, 'base64url');
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0x01;
    const tamperedBody = utf8ToBytes(
      JSON.stringify({ ...parsed, ciphertext: ctBuf.toString('base64url') }),
    );
    await expect(decryptBackup(tamperedBody, { mode: 'raw_key', key })).rejects.toThrow(
      BackupDecryptionError,
    );

    // 2. Flip 1 bit in final byte of 16-byte GCM auth tag
    const tagBuf = Buffer.from(parsed.ciphertext, 'base64url');
    tagBuf[tagBuf.length - 1] = (tagBuf[tagBuf.length - 1] ?? 0) ^ 0x80;
    const tamperedTag = utf8ToBytes(
      JSON.stringify({ ...parsed, ciphertext: tagBuf.toString('base64url') }),
    );
    await expect(decryptBackup(tamperedTag, { mode: 'raw_key', key })).rejects.toThrow(
      BackupDecryptionError,
    );

    // 3. Tamper authenticated header metadata (createdAt changed, re-encoded base64url) -> AAD mismatch!
    const hdrObj = JSON.parse(Buffer.from(parsed.header, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    hdrObj.createdAt = '2099-01-01T00:00:00.000Z';
    const tamperedHeaderB64 = Buffer.from(JSON.stringify(hdrObj), 'utf8').toString('base64url');
    const tamperedAad = utf8ToBytes(JSON.stringify({ ...parsed, header: tamperedHeaderB64 }));
    await expect(decryptBackup(tamperedAad, { mode: 'raw_key', key })).rejects.toThrow(
      BackupDecryptionError,
    );
  });

  it('detects inner SHA-256 checksum mismatch and unsupported inner payloadVersion', async () => {
    const key = makeRawKeyBytes(0x77);
    const nonce = new Uint8Array(12).fill(9);
    const header = {
      magic: PFOS_BACKUP_MAGIC,
      formatVersion: 1,
      schemaVersion: 3,
      createdAt: '2026-12-11T07:45:00.000Z',
      cipher: 'aes-256-gcm',
      compression: 'none',
      keyMode: 'raw_key',
      kdf: { algorithm: 'none' },
      nonceBase64: Buffer.from(nonce).toString('base64url'),
    };
    const headerB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');

    // Forged inner payload with wrong SHA-256 checksum
    const badChecksumInner = utf8ToBytes(
      JSON.stringify({
        payloadVersion: 1,
        plaintextSha256: '0'.repeat(64),
        dataJson: JSON.stringify(makeSampleSnapshot()),
      }),
    );
    const ctBadChecksum = gcm(key, nonce, utf8ToBytes(headerB64)).encrypt(badChecksumInner);
    const envBadChecksum = utf8ToBytes(
      JSON.stringify({
        magic: PFOS_BACKUP_MAGIC,
        header: headerB64,
        ciphertext: Buffer.from(ctBadChecksum).toString('base64url'),
      }),
    );
    await expect(decryptBackup(envBadChecksum, { mode: 'raw_key', key })).rejects.toThrow(
      BackupIntegrityError,
    );

    // Forged inner payload with unsupported payloadVersion = 2
    const futurePayloadInner = utf8ToBytes(
      JSON.stringify({
        payloadVersion: 2,
        plaintextSha256: '0'.repeat(64),
        dataJson: JSON.stringify(makeSampleSnapshot()),
      }),
    );
    const ctFuturePayload = gcm(key, nonce, utf8ToBytes(headerB64)).encrypt(futurePayloadInner);
    const envFuturePayload = utf8ToBytes(
      JSON.stringify({
        magic: PFOS_BACKUP_MAGIC,
        header: headerB64,
        ciphertext: Buffer.from(ctFuturePayload).toString('base64url'),
      }),
    );
    await expect(decryptBackup(envFuturePayload, { mode: 'raw_key', key })).rejects.toThrow(
      BackupUnsupportedVersionError,
    );
  });

  it('rejects corrupted, truncated, oversized, and malformed backup files', async () => {
    const creds = { mode: 'raw_key' as const, key: makeRawKeyBytes() };

    await expect(decryptBackup(new Uint8Array(0), creds)).rejects.toThrow(BackupFormatError);
    await expect(decryptBackup(new Uint8Array([0xff, 0xfe, 0xfd]), creds)).rejects.toThrow(
      BackupFormatError,
    );
    await expect(decryptBackup(utf8ToBytes('not-json'), creds)).rejects.toThrow(BackupFormatError);
    await expect(decryptBackup(utf8ToBytes('[]'), creds)).rejects.toThrow(BackupFormatError);
    await expect(
      decryptBackup(utf8ToBytes(JSON.stringify({ magic: 'RANDOM_FILE' })), creds),
    ).rejects.toThrow(BackupFormatError);
    await expect(
      decryptBackup(
        utf8ToBytes(JSON.stringify({ magic: PFOS_BACKUP_MAGIC, header: '!!!', ciphertext: 'abc' })),
        creds,
      ),
    ).rejects.toThrow(BackupFormatError);

    // Oversized envelope cap
    const valid = await encryptBackup(makeSampleSnapshot(), creds);
    await expect(decryptBackup(valid.bytes, creds, { maxEnvelopeBytes: 64 })).rejects.toThrow(
      BackupFormatError,
    );
  });

  it('rejects unsupported backup formatVersion, future schemaVersion, unsupported cipher/KDF, and KDF downgrade attacks', async () => {
    const creds = { mode: 'raw_key' as const, key: makeRawKeyBytes(0x99) };
    const valid = await encryptBackup(makeSampleSnapshot(), creds);
    const baseEnv = JSON.parse(Buffer.from(valid.bytes).toString('utf8')) as {
      magic: string;
      header: string;
      ciphertext: string;
    };
    const baseHeader = JSON.parse(
      Buffer.from(baseEnv.header, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;

    const rebuildWithHeader = (patch: Record<string, unknown>, magic: string = PFOS_BACKUP_MAGIC) =>
      utf8ToBytes(
        JSON.stringify({
          magic,
          header: Buffer.from(JSON.stringify({ ...baseHeader, ...patch }), 'utf8').toString(
            'base64url',
          ),
          ciphertext: baseEnv.ciphertext,
        }),
      );

    // Future outer magic
    await expect(decryptBackup(rebuildWithHeader({}, 'PFOS_BACKUP_V99'), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );

    // Unsupported formatVersion = 2
    await expect(decryptBackup(rebuildWithHeader({ formatVersion: 2 }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );

    // Future incompatible schemaVersion = 99
    await expect(decryptBackup(rebuildWithHeader({ schemaVersion: 99 }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );

    // Unsupported cipher
    await expect(
      decryptBackup(rebuildWithHeader({ cipher: 'aes-128-cbc' }), creds),
    ).rejects.toThrow(BackupUnsupportedVersionError);

    // Unsupported compression
    await expect(decryptBackup(rebuildWithHeader({ compression: 'zstd' }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );

    // Unsupported KDF algorithm
    await expect(
      decryptBackup(
        rebuildWithHeader({ keyMode: 'passphrase', kdf: { algorithm: 'pbkdf2-md5' } }),
        { mode: 'passphrase', passphrase: strongPassphrase },
      ),
    ).rejects.toThrow(BackupUnsupportedVersionError);

    // KDF downgrade attack (scrypt N=16 below security floor MIN_SCRYPT_N=1024)
    const fakeSalt = Buffer.from(new Uint8Array(16).fill(1)).toString('base64url');
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'scrypt', N: 16, r: 8, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        { mode: 'passphrase', passphrase: strongPassphrase },
      ),
    ).rejects.toThrow(BackupValidationError);
  });

  it('enforces passphrase strength, raw key validation, and snapshot financial/schema invariants', async () => {
    const snapshot = makeSampleSnapshot();

    await expect(
      encryptBackup(snapshot, { mode: 'passphrase', passphrase: 'too-short' }),
    ).rejects.toThrow(BackupValidationError);

    await expect(
      encryptBackup(snapshot, { mode: 'raw_key', key: new Uint8Array(16) }),
    ).rejects.toThrow(BackupValidationError);

    await expect(
      encryptBackup(snapshot, { mode: 'raw_key', key: 'not-valid-hex' }),
    ).rejects.toThrow(BackupValidationError);

    // Reject float minor unit in snapshot
    const floatSnap = makeSampleSnapshot();
    const mutatedTx = {
      ...floatSnap.transactions[0]!,
      lines: [
        {
          ...floatSnap.transactions[0]!.lines[0]!,
          amountMinor: '-279.50',
        },
      ],
    };
    expect(() => validateBackupSnapshot({ ...floatSnap, transactions: [mutatedTx] })).toThrow(
      BackupValidationError,
    );

    // Reject unknown currency code
    expect(() =>
      validateBackupSnapshot({
        ...floatSnap,
        ledger: { ...floatSnap.ledger, reportingCurrency: 'XYZ' as unknown as 'PKR' },
      }),
    ).toThrow(BackupValidationError);

    // Reject prototype pollution key parsed from untrusted JSON
    const polluted = JSON.parse(`{"snapshotVersion":1,"__proto__":{"polluted":true}}`) as unknown;
    expect(() => validateBackupSnapshot(polluted)).toThrow(BackupValidationError);

    // Reject implied_transfer on non-transfer transaction inside backup payload
    const badImpliedSnap = makeSampleSnapshot();
    const badExpense = {
      ...badImpliedSnap.transactions[0]!,
      type: 'expense' as const,
      lines: [
        {
          ...badImpliedSnap.transactions[0]!.lines[1]!,
          role: 'primary' as const,
          categoryId: '44444444-4444-7444-8444-444444444444',
          amountMinor: '-1000',
          reportingAmountMinor: '-279500',
        },
      ],
    };
    expect(() => validateBackupSnapshot({ ...badImpliedSnap, transactions: [badExpense] })).toThrow(
      BackupValidationError,
    );
  });
});
