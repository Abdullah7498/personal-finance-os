import { gcm } from '@noble/ciphers/aes';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import {
  BackupDecryptionError,
  BackupFormatError,
  BackupIntegrityError,
  BackupUnsupportedVersionError,
  BackupValidationError,
  DEFAULT_SCRYPT_N,
  MIN_ARGON2ID_M_KIB,
  MIN_ARGON2ID_T,
  MIN_SCRYPT_N,
  PFOS_BACKUP_FORMAT_VERSION,
  PFOS_BACKUP_MAGIC,
  decryptBackup,
  encryptBackup,
  inspectBackupEnvelope,
  validateBackupSnapshot,
  type BackupSnapshotV1,
} from '@/services/backup';

const FLOOR_SCRYPT = { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 };
const FLOOR_ARGON2 = {
  algorithm: 'argon2id' as const,
  t: MIN_ARGON2ID_T,
  m: MIN_ARGON2ID_M_KIB,
  p: 1,
};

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
      {
        id: '44444444-4444-7444-8444-444444444445',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'Salary',
        kind: 'income',
        parentId: null,
        slug: 'income.salary',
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
        description: 'Confidential PKR to USD transfer — پاکستانی روپیہ 🇵🇰',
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

  it('encrypts and decrypts a snapshot with production default scrypt (N=32768) and preserves Unicode with zero plaintext leakage', async () => {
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

    const wireText = Buffer.from(encrypted.bytes).toString('utf8');
    expect(wireText).not.toContain('Meezan Savings Secret Account');
    expect(wireText).not.toContain('Confidential PKR to USD transfer');
    expect(wireText).not.toContain('Private memo 987654321');
    expect(wireText).not.toContain('-2795000');
    expect(wireText).not.toContain(strongPassphrase);

    expect(inspectBackupEnvelope(encrypted.bytes)).toEqual(encrypted.header);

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

  it('supports RFC 9106 Argon2id (16 MiB, t=2) and raw 256-bit SecureStore keys without mutating caller buffers', async () => {
    const snapshot = makeSampleSnapshot();

    const argonEncrypted = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FLOOR_ARGON2 },
    );
    expect(argonEncrypted.header.kdf).toMatchObject({
      algorithm: 'argon2id',
      t: MIN_ARGON2ID_T,
      m: MIN_ARGON2ID_M_KIB,
      p: 1,
      dkLen: 32,
    });
    const argonDecrypted = await decryptBackup(argonEncrypted.bytes, {
      mode: 'passphrase',
      passphrase: strongPassphrase,
    });
    expect(argonDecrypted.snapshot).toEqual(snapshot);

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
  }, 30_000);

  it('uses fresh CSPRNG nonces and salts, rejects all-zero RNG output, and blocks repeated nonces', async () => {
    const snapshot = makeSampleSnapshot();
    const enc1 = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FLOOR_SCRYPT },
    );
    const enc2 = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FLOOR_SCRYPT },
    );

    expect(enc1.header.nonceBase64).not.toBe(enc2.header.nonceBase64);
    expect(Buffer.from(enc1.bytes).equals(Buffer.from(enc2.bytes))).toBe(false);

    // All-zero CSPRNG output must fail closed
    await expect(
      encryptBackup(
        snapshot,
        { mode: 'raw_key', key: makeRawKeyBytes(0x21) },
        { randomBytes: (len) => new Uint8Array(len) },
      ),
    ).rejects.toThrow(BackupValidationError);

    // Stuck CSPRNG repeating the exact same nonce twice must fail closed on the 2nd encryption
    const fixedNonce = new Uint8Array(12).fill(0x5a);
    const stuckRng = (len: number) =>
      len === 12 ? new Uint8Array(fixedNonce) : new Uint8Array(len).fill(0x3c);

    await encryptBackup(
      snapshot,
      { mode: 'raw_key', key: makeRawKeyBytes(0x21) },
      { randomBytes: stuckRng },
    );
    await expect(
      encryptBackup(
        snapshot,
        { mode: 'raw_key', key: makeRawKeyBytes(0x21) },
        { randomBytes: stuckRng },
      ),
    ).rejects.toThrow(BackupValidationError);
  });

  it('rejects wrong passphrase, wrong raw key, and mismatched credential modes', async () => {
    const snapshot = makeSampleSnapshot();
    const passEnc = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase: strongPassphrase },
      { kdf: FLOOR_SCRYPT },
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

  it('detects tampering of ciphertext body, GCM auth tag, header AAD, and unauthenticated outer fields', async () => {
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
    await expect(
      decryptBackup(
        utf8ToBytes(JSON.stringify({ ...parsed, ciphertext: ctBuf.toString('base64url') })),
        { mode: 'raw_key', key },
      ),
    ).rejects.toThrow(BackupDecryptionError);

    // 2. Flip 1 bit in final byte of 16-byte GCM auth tag
    const tagBuf = Buffer.from(parsed.ciphertext, 'base64url');
    tagBuf[tagBuf.length - 1] = (tagBuf[tagBuf.length - 1] ?? 0) ^ 0x80;
    await expect(
      decryptBackup(
        utf8ToBytes(JSON.stringify({ ...parsed, ciphertext: tagBuf.toString('base64url') })),
        { mode: 'raw_key', key },
      ),
    ).rejects.toThrow(BackupDecryptionError);

    // 3. Tamper authenticated header metadata (createdAt changed) -> AAD mismatch
    const hdrObj = JSON.parse(Buffer.from(parsed.header, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    hdrObj.createdAt = '2099-01-01T00:00:00.000Z';
    const tamperedHeaderB64 = Buffer.from(JSON.stringify(hdrObj), 'utf8').toString('base64url');
    await expect(
      decryptBackup(utf8ToBytes(JSON.stringify({ ...parsed, header: tamperedHeaderB64 })), {
        mode: 'raw_key',
        key,
      }),
    ).rejects.toThrow(BackupDecryptionError);

    // 4. Extra unauthenticated outer key rejected
    await expect(
      decryptBackup(utf8ToBytes(JSON.stringify({ ...parsed, extraSmuggled: true })), {
        mode: 'raw_key',
        key,
      }),
    ).rejects.toThrow(BackupFormatError);

    // 5. Prototype pollution in outer envelope rejected
    const pollutedOuter = utf8ToBytes(
      `{"magic":"${PFOS_BACKUP_MAGIC}","header":"${parsed.header}","ciphertext":"${parsed.ciphertext}","__proto__":{"pwn":true}}`,
    );
    await expect(decryptBackup(pollutedOuter, { mode: 'raw_key', key })).rejects.toThrow(
      BackupValidationError,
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

    const badChecksumInner = utf8ToBytes(
      JSON.stringify({
        payloadVersion: 1,
        plaintextSha256: '0'.repeat(64),
        dataJson: JSON.stringify(makeSampleSnapshot()),
      }),
    );
    const ctBadChecksum = gcm(key, nonce, utf8ToBytes(headerB64)).encrypt(badChecksumInner);
    await expect(
      decryptBackup(
        utf8ToBytes(
          JSON.stringify({
            magic: PFOS_BACKUP_MAGIC,
            header: headerB64,
            ciphertext: Buffer.from(ctBadChecksum).toString('base64url'),
          }),
        ),
        { mode: 'raw_key', key },
      ),
    ).rejects.toThrow(BackupIntegrityError);

    const futurePayloadInner = utf8ToBytes(
      JSON.stringify({
        payloadVersion: 2,
        plaintextSha256: '0'.repeat(64),
        dataJson: JSON.stringify(makeSampleSnapshot()),
      }),
    );
    const ctFuturePayload = gcm(key, nonce, utf8ToBytes(headerB64)).encrypt(futurePayloadInner);
    await expect(
      decryptBackup(
        utf8ToBytes(
          JSON.stringify({
            magic: PFOS_BACKUP_MAGIC,
            header: headerB64,
            ciphertext: Buffer.from(ctFuturePayload).toString('base64url'),
          }),
        ),
        { mode: 'raw_key', key },
      ),
    ).rejects.toThrow(BackupUnsupportedVersionError);
  });

  it('rejects corrupted, truncated, invalid UTF-8 (overlong/surrogate), and oversized backup files', async () => {
    const creds = { mode: 'raw_key' as const, key: makeRawKeyBytes() };

    await expect(decryptBackup(new Uint8Array(0), creds)).rejects.toThrow(BackupFormatError);
    await expect(decryptBackup(new Uint8Array([0xff, 0xfe, 0xfd]), creds)).rejects.toThrow(
      BackupFormatError,
    );
    // Overlong UTF-8 encoding of '/' (0xC0 0xAF) and UTF-16 surrogate (0xED 0xA0 0x80)
    await expect(decryptBackup(new Uint8Array([0xc0, 0xaf]), creds)).rejects.toThrow(
      BackupFormatError,
    );
    await expect(decryptBackup(new Uint8Array([0xed, 0xa0, 0x80]), creds)).rejects.toThrow(
      BackupFormatError,
    );
    await expect(decryptBackup(new Uint8Array([0xe2, 0x82]), creds)).rejects.toThrow(
      BackupFormatError,
    );
    await expect(decryptBackup(utf8ToBytes('not-json'), creds)).rejects.toThrow(BackupFormatError);
    await expect(decryptBackup(utf8ToBytes('[]'), creds)).rejects.toThrow(BackupFormatError);
    await expect(
      decryptBackup(utf8ToBytes(JSON.stringify({ magic: 'RANDOM_FILE' })), creds),
    ).rejects.toThrow(BackupFormatError);

    const valid = await encryptBackup(makeSampleSnapshot(), creds);
    await expect(decryptBackup(valid.bytes, creds, { maxEnvelopeBytes: 64 })).rejects.toThrow(
      BackupFormatError,
    );
  });

  it('rejects unsupported versions, KDF downgrades, and mobile OOM / CPU-freeze DoS parameters', async () => {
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

    await expect(decryptBackup(rebuildWithHeader({}, 'PFOS_BACKUP_V99'), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );
    await expect(decryptBackup(rebuildWithHeader({ formatVersion: 2 }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );
    await expect(decryptBackup(rebuildWithHeader({ schemaVersion: 99 }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );
    await expect(
      decryptBackup(rebuildWithHeader({ cipher: 'aes-128-cbc' }), creds),
    ).rejects.toThrow(BackupUnsupportedVersionError);
    await expect(decryptBackup(rebuildWithHeader({ compression: 'zstd' }), creds)).rejects.toThrow(
      BackupUnsupportedVersionError,
    );
    await expect(
      decryptBackup(rebuildWithHeader({ createdAt: 'not-a-date' }), creds),
    ).rejects.toThrow(BackupFormatError);

    const fakeSalt = Buffer.from(new Uint8Array(16).fill(1)).toString('base64url');
    const passCreds = { mode: 'passphrase' as const, passphrase: strongPassphrase };

    // Unsupported KDF algorithm
    await expect(
      decryptBackup(
        rebuildWithHeader({ keyMode: 'passphrase', kdf: { algorithm: 'pbkdf2-md5' } }),
        passCreds,
      ),
    ).rejects.toThrow(BackupUnsupportedVersionError);

    // Scrypt downgrade (N=1024 < MIN_SCRYPT_N=16384; or r=1 < MIN_SCRYPT_R=8)
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'scrypt', N: 1024, r: 8, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        passCreds,
      ),
    ).rejects.toThrow(BackupValidationError);
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'scrypt', N: 16384, r: 1, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        passCreds,
      ),
    ).rejects.toThrow(BackupValidationError);

    // Scrypt mobile OOM DoS (N=262144, r=8 -> ~268 MiB > 128 MiB ceiling) rejected BEFORE allocation!
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'scrypt', N: 262144, r: 8, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        passCreds,
      ),
    ).rejects.toThrow(BackupValidationError);

    // Argon2id downgrade (t=1 or m=4096) & CPU-freeze DoS (t=6, m=65536 -> t*m=393216 > 262144)
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'argon2id', t: 1, m: 16384, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        passCreds,
      ),
    ).rejects.toThrow(BackupValidationError);
    await expect(
      decryptBackup(
        rebuildWithHeader({
          keyMode: 'passphrase',
          kdf: { algorithm: 'argon2id', t: 6, m: 65536, p: 1, dkLen: 32, saltBase64: fakeSalt },
        }),
        passCreds,
      ),
    ).rejects.toThrow(BackupValidationError);
  });

  it('enforces full financial, referential, duplicate, non-canonical integer, and FX parity validation on import', async () => {
    const base = makeSampleSnapshot();

    // Weak passphrase & invalid raw key
    await expect(
      encryptBackup(base, { mode: 'passphrase', passphrase: 'too-short' }),
    ).rejects.toThrow(BackupValidationError);
    await expect(encryptBackup(base, { mode: 'raw_key', key: new Uint8Array(16) })).rejects.toThrow(
      BackupValidationError,
    );
    await expect(encryptBackup(base, { mode: 'raw_key', key: 'not-valid-hex' })).rejects.toThrow(
      BackupValidationError,
    );

    // Float & non-canonical integers ("-0", "00100") rejected
    for (const badAmount of ['-279.50', '-0', '00100']) {
      const badTx = {
        ...base.transactions[0]!,
        lines: [
          { ...base.transactions[0]!.lines[0]!, amountMinor: badAmount },
          base.transactions[0]!.lines[1]!,
        ],
      };
      expect(() => validateBackupSnapshot({ ...base, transactions: [badTx] })).toThrow(
        BackupValidationError,
      );
    }

    // Tampered reportingAmountMinor (fails exact half-even FX verification)
    const tamperedFxTx = {
      ...base.transactions[0]!,
      lines: [
        base.transactions[0]!.lines[0]!,
        { ...base.transactions[0]!.lines[1]!, reportingAmountMinor: '2795001' },
      ],
    };
    expect(() => validateBackupSnapshot({ ...base, transactions: [tamperedFxTx] })).toThrow(
      BackupValidationError,
    );

    // Duplicate account ID rejected
    expect(() =>
      validateBackupSnapshot({ ...base, accounts: [base.accounts[0]!, base.accounts[0]!] }),
    ).toThrow(BackupValidationError);

    // Dangling accountId reference rejected
    const danglingAccTx = {
      ...base.transactions[0]!,
      lines: [
        { ...base.transactions[0]!.lines[0]!, accountId: '99999999-9999-7999-8999-999999999999' },
        base.transactions[0]!.lines[1]!,
      ],
    };
    expect(() => validateBackupSnapshot({ ...base, transactions: [danglingAccTx] })).toThrow(
      BackupValidationError,
    );

    // Unbalanced same-currency transfer rejected
    const pkrAcc2 = {
      ...base.accounts[0]!,
      id: '22222222-2222-7222-8222-222222222229',
      name: 'Second PKR Bank',
    };
    const unbalancedTransfer = {
      ...base.transactions[0]!,
      lines: [
        { ...base.transactions[0]!.lines[0]!, amountMinor: '-1000', reportingAmountMinor: '-1000' },
        {
          ...base.transactions[0]!.lines[0]!,
          id: '66666666-6666-7666-8666-666666666699',
          position: 1,
          role: 'transfer_in' as const,
          accountId: pkrAcc2.id,
          amountMinor: '999',
          reportingAmountMinor: '999',
        },
      ],
    };
    expect(() =>
      validateBackupSnapshot({
        ...base,
        accounts: [...base.accounts, pkrAcc2],
        transactions: [unbalancedTransfer],
      }),
    ).toThrow(BackupValidationError);

    // implied_transfer on non-transfer expense rejected
    const badExpense = {
      ...base.transactions[0]!,
      type: 'expense' as const,
      lines: [
        {
          ...base.transactions[0]!.lines[1]!,
          role: 'primary' as const,
          categoryId: '44444444-4444-7444-8444-444444444444',
          amountMinor: '-1000',
          reportingAmountMinor: '-279500',
        },
      ],
    };
    expect(() => validateBackupSnapshot({ ...base, transactions: [badExpense] })).toThrow(
      BackupValidationError,
    );

    // Prototype pollution rejected
    const polluted = JSON.parse(`{"snapshotVersion":1,"__proto__":{"polluted":true}}`) as unknown;
    expect(() => validateBackupSnapshot(polluted)).toThrow(BackupValidationError);
  });

  it('handles large multi-MB backups and older schemaVersion migration hooks safely', async () => {
    const key = makeRawKeyBytes(0x63);
    const base = makeSampleSnapshot({ schemaVersion: 1 });

    // Large payload (~1,500 transactions) tests chunked base64url + strict UTF-8 decoder
    const manyTxs = Array.from({ length: 1500 }, (_, idx) => ({
      id: `tx-${String(idx).padStart(6, '0')}`,
      ledgerId: base.ledger.id,
      type: 'expense' as const,
      status: 'cleared' as const,
      occurredAt: '2026-12-11T08:00:00.000Z',
      localDate: '2026-12-11',
      timezone: 'Asia/Karachi',
      description: `Expense item #${idx} — grocery receipt`,
      merchantId: null,
      notes: 'Synthetic bulk backup performance & integrity check payload',
      source: 'manual' as const,
      tagIds: [],
      lines: [
        {
          id: `line-${String(idx).padStart(6, '0')}`,
          position: 0,
          role: 'primary' as const,
          accountId: base.accounts[0]!.id,
          categoryId: base.categories[0]!.id,
          amountMinor: '-12500',
          currency: 'PKR' as const,
          reportingCurrency: 'PKR' as const,
          fxRate: '1',
          fxRateSource: 'identity' as const,
          fxRateDate: '2026-12-11',
          reportingAmountMinor: '-12500',
          memo: null,
        },
      ],
      deletedAt: null,
    }));

    const largeSnap = makeSampleSnapshot({ schemaVersion: 1, transactions: manyTxs });
    const encrypted = await encryptBackup(largeSnap, { mode: 'raw_key', key });
    expect(encrypted.byteLength).toBeGreaterThan(500_000);

    // Migrate older schemaVersion=1 backup up to schemaVersion=3 during decrypt
    const migrated = await decryptBackup(
      encrypted.bytes,
      { mode: 'raw_key', key },
      {
        maxSupportedSchemaVersion: 3,
        migrateSnapshot: (snap, fromVersion) => {
          expect(fromVersion).toBe(1);
          return { ...snap, schemaVersion: 3 };
        },
      },
    );
    expect(migrated.snapshot.schemaVersion).toBe(3);
    expect(migrated.snapshot.transactions).toHaveLength(1500);

    // Invalid migration output is caught by post-migration validateBackupSnapshot
    await expect(
      decryptBackup(
        encrypted.bytes,
        { mode: 'raw_key', key },
        {
          maxSupportedSchemaVersion: 3,
          migrateSnapshot: (snap) => ({
            ...snap,
            ledger: { ...snap.ledger, reportingCurrency: 'BAD' as unknown as 'PKR' },
          }),
        },
      ),
    ).rejects.toThrow(BackupValidationError);
  });
});
