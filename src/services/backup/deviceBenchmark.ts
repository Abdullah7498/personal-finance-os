/**
 * __DEV__-only physical Android hardware verification & KDF benchmark for M4-A backup service.
 * Benchmarks scrypt & Argon2id elapsed time and exercises atomic persistence, destructive gate,
 * wrong-password, tampered-header, and corrupted-ciphertext paths on real Hermes hardware.
 * Logs ONLY scrubbed non-PII metrics.
 */
import { Directory, Paths } from 'expo-file-system';

import {
  BackupDecryptionError,
  DEFAULT_ARGON2ID_M_KIB,
  DEFAULT_ARGON2ID_T,
  DEFAULT_SCRYPT_N,
  ExpoBackupFileSystemAdapter,
  MIN_ARGON2ID_M_KIB,
  MIN_ARGON2ID_T,
  MIN_SCRYPT_N,
  decryptBackup,
  encryptBackup,
  runWithDestructiveExportGate,
  writeBackupAtomically,
  type BackupSnapshotV1,
} from '@/services/backup';
import { expoRandomBytes } from '@/services/security';

export interface KdfBenchmarkRow {
  readonly label: string;
  readonly encryptMs: number;
  readonly decryptMs: number;
  readonly roundTripOk: boolean;
}

export interface BackupDeviceBenchmarkReport {
  readonly kdfBenchmarks: readonly KdfBenchmarkRow[];
  readonly atomicPersistenceAndGateOk: boolean;
  readonly wrongPasswordRejected: boolean;
  readonly tamperedHeaderRejected: boolean;
  readonly corruptedCiphertextRejected: boolean;
  readonly cleanupOk: boolean;
}

function makeDeviceTestSnapshot(): BackupSnapshotV1 {
  return {
    snapshotVersion: 1,
    exportedAt: '2026-12-11T10:00:00.000Z',
    appVersion: '0.1.0',
    schemaVersion: 3,
    ledger: {
      id: '11111111-1111-7111-8111-111111111111',
      name: 'Device Benchmark Ledger',
      reportingCurrency: 'PKR',
      timezone: 'Asia/Karachi',
      monthStartDay: 1,
      weekStart: 1,
    },
    accounts: [
      {
        id: '22222222-2222-7222-8222-222222222222',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'PKR Bank',
        kind: 'bank',
        currency: 'PKR',
        includeInNetWorth: true,
        archivedAt: null,
        deletedAt: null,
      },
    ],
    categories: [
      {
        id: '33333333-3333-7333-8333-333333333333',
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
        id: '44444444-4444-7444-8444-444444444444',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        type: 'expense',
        status: 'cleared',
        occurredAt: '2026-12-11T09:30:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        description: 'Synthetic Benchmark Expense',
        merchantId: null,
        notes: null,
        source: 'manual',
        tagIds: [],
        lines: [
          {
            id: '55555555-5555-7555-8555-555555555555',
            position: 0,
            role: 'primary',
            accountId: '22222222-2222-7222-8222-222222222222',
            categoryId: '33333333-3333-7333-8333-333333333333',
            amountMinor: '-150000',
            currency: 'PKR',
            reportingCurrency: 'PKR',
            fxRate: '1',
            fxRateSource: 'identity',
            fxRateDate: '2026-12-11',
            reportingAmountMinor: '-150000',
            memo: null,
          },
        ],
        deletedAt: null,
      },
    ],
  };
}

export async function runBackupDeviceBenchmark(options?: {
  readonly skipFullKdfMatrix?: boolean;
}): Promise<BackupDeviceBenchmarkReport> {
  const snapshot = makeDeviceTestSnapshot();
  const passphrase = 'device-benchmark-passphrase-2026!';
  const kdfBenchmarks: KdfBenchmarkRow[] = [];

  const profiles = options?.skipFullKdfMatrix
    ? []
    : [
        {
          label: 'scrypt_floor_N16384_r8_p1_16MiB',
          kdf: { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 },
        },
        {
          label: 'scrypt_default_N32768_r8_p1_32MiB',
          kdf: { algorithm: 'scrypt' as const, N: DEFAULT_SCRYPT_N, r: 8, p: 1 },
        },
        {
          label: 'argon2id_floor_t2_m16384_p1_16MiB',
          kdf: {
            algorithm: 'argon2id' as const,
            t: MIN_ARGON2ID_T,
            m: MIN_ARGON2ID_M_KIB,
            p: 1,
          },
        },
        {
          label: 'argon2id_default_t2_m32768_p1_32MiB',
          kdf: {
            algorithm: 'argon2id' as const,
            t: DEFAULT_ARGON2ID_T,
            m: DEFAULT_ARGON2ID_M_KIB,
            p: 1,
          },
        },
      ];

  for (const profile of profiles) {
    const t0 = Date.now();
    const enc = await encryptBackup(
      snapshot,
      { mode: 'passphrase', passphrase },
      { kdf: profile.kdf, randomBytes: expoRandomBytes },
    );
    const t1 = Date.now();
    const dec = await decryptBackup(enc.bytes, { mode: 'passphrase', passphrase });
    const t2 = Date.now();

    const row: KdfBenchmarkRow = {
      label: profile.label,
      encryptMs: t1 - t0,
      decryptMs: t2 - t1,
      roundTripOk: dec.plaintextSha256 === enc.plaintextSha256,
    };
    kdfBenchmarks.push(row);
    console.info(`PFOS_M4A_KDF_PROFILE:${JSON.stringify(row)}`);
  }

  // Test real Expo FileSystem atomic persistence + destructive gate + adversarial checks on device
  const testDir = new Directory(Paths.cache, 'pfos_m4a_backup_verify');
  const fsAdapter = new ExpoBackupFileSystemAdapter();
  let atomicPersistenceAndGateOk = false;
  let wrongPasswordRejected = false;
  let tamperedHeaderRejected = false;
  let corruptedCiphertextRejected = false;
  let cleanupOk = false;

  try {
    const gateRes = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => snapshot,
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase }),
      persistBackup: (bytes, header) =>
        writeBackupAtomically(fsAdapter, testDir.uri, 'verify.pfosbackup', bytes, {
          schemaVersion: header.schemaVersion,
          randomBytes: expoRandomBytes,
        }),
      executeDestructive: async () => 'SIMULATED_OK',
      encryptOptions: {
        kdf: { algorithm: 'scrypt', N: MIN_SCRYPT_N, r: 8, p: 1 },
        randomBytes: expoRandomBytes,
      },
    });
    if (!gateRes.executed) {
      throw new Error(
        `Gate blocked unexpectedly: ${gateRes.blockedReason} (${gateRes.errorCode ?? 'none'})`,
      );
    }
    const onDisk = await fsAdapter.readBytes(testDir.uri, 'verify.pfosbackup');
    const restored = await decryptBackup(onDisk, { mode: 'passphrase', passphrase });
    atomicPersistenceAndGateOk =
      gateRes.executed && restored.snapshot.ledger.id === snapshot.ledger.id;

    // Wrong password
    try {
      await decryptBackup(onDisk, { mode: 'passphrase', passphrase: 'wrong-device-password-123!' });
    } catch (err) {
      wrongPasswordRejected = err instanceof BackupDecryptionError;
    }

    // Tampered header AAD & corrupted ciphertext
    const decodedText = Array.from(onDisk, (b) => String.fromCharCode(b)).join('');
    const env = JSON.parse(decodedText) as { magic: string; header: string; ciphertext: string };
    const tamperedCt = `${env.ciphertext.slice(0, -2)}${env.ciphertext.endsWith('AA') ? 'BB' : 'AA'}`;
    try {
      await decryptBackup(
        new Uint8Array(
          Array.from(JSON.stringify({ ...env, ciphertext: tamperedCt }), (c) => c.charCodeAt(0)),
        ),
        { mode: 'passphrase', passphrase },
      );
    } catch (err) {
      corruptedCiphertextRejected = err instanceof BackupDecryptionError;
    }

    const tamperedHdr = `${env.header.slice(0, 10)}${env.header[10] === 'A' ? 'B' : 'A'}${env.header.slice(11)}`;
    try {
      await decryptBackup(
        new Uint8Array(
          Array.from(JSON.stringify({ ...env, header: tamperedHdr }), (c) => c.charCodeAt(0)),
        ),
        { mode: 'passphrase', passphrase },
      );
    } catch {
      tamperedHeaderRejected = true;
    }
  } finally {
    if (testDir.exists) {
      testDir.delete();
    }
    cleanupOk = !testDir.exists;
  }

  const report: BackupDeviceBenchmarkReport = {
    kdfBenchmarks,
    atomicPersistenceAndGateOk,
    wrongPasswordRejected,
    tamperedHeaderRejected,
    corruptedCiphertextRejected,
    cleanupOk,
  };
  console.info(`PFOS_M4A_BACKUP_DEVICE_VERIFY:${JSON.stringify(report)}`);
  return report;
}
