import {
  DestructiveOperationBlockedError,
  MIN_SCRYPT_N,
  decryptBackup,
  requireDestructiveExportGate,
  runWithDestructiveExportGate,
  type BackupSnapshotV1,
  type DestructiveOperationKind,
} from '@/services/backup';

const FAST_SCRYPT = { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 };
const TEST_PASSPHRASE = 'gate-test-passphrase-2026!';

function makeSnapshot(): BackupSnapshotV1 {
  return {
    snapshotVersion: 1,
    exportedAt: '2026-12-11T07:50:00.000Z',
    appVersion: '0.1.0',
    schemaVersion: 3,
    ledger: {
      id: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
      name: 'Primary Ledger',
      reportingCurrency: 'PKR',
      timezone: 'Asia/Karachi',
      monthStartDay: 1,
      weekStart: 1,
    },
    accounts: [
      {
        id: 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb',
        ledgerId: 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa',
        name: 'Cash Wallet',
        kind: 'cash',
        currency: 'PKR',
        includeInNetWorth: true,
        archivedAt: null,
        deletedAt: null,
      },
    ],
    categories: [],
    transactions: [],
  };
}

describe('M4-A Destructive-Operation Export Gate', () => {
  it('BLOCKS destructive operation when user declines backup export', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');
    const persistBackup = jest.fn();

    const outcome = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'decline_export',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });

    expect(outcome).toMatchObject({
      executed: false,
      operation: 'replace_local_with_cloud',
      blockedReason: 'USER_DECLINED_EXPORT',
    });
    expect(executeDestructive).not.toHaveBeenCalled();
    expect(persistBackup).not.toHaveBeenCalled();
  });

  it('BLOCKS destructive operation when user cancels or consent prompt throws', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');

    const cancelled = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'cancel',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({ location: 'mem://backup', bytesWritten: bytes.length }),
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(cancelled).toMatchObject({ executed: false, blockedReason: 'USER_CANCELLED' });

    const threw = await runWithDestructiveExportGate({
      operation: 'delete_cloud_account',
      requestExportConsent: async () => {
        throw new Error('Dialog dismissed unexpectedly');
      },
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({ location: 'mem://backup', bytesWritten: bytes.length }),
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(threw).toMatchObject({ executed: false, blockedReason: 'USER_CANCELLED' });
    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('BLOCKS destructive operation when snapshot build, encryption, or persistence fails', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');

    // 1. Snapshot build fails
    const snapFail = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => {
        throw new Error('SQLite read failed');
      },
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({ location: 'mem://backup', bytesWritten: bytes.length }),
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(snapFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'UNEXPECTED_ERROR',
    });

    // 2. Encryption fails (weak passphrase)
    const encFail = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: 'short' }),
      persistBackup: async (bytes) => ({ location: 'mem://backup', bytesWritten: bytes.length }),
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(encFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'BACKUP_VALIDATION_FAILED',
    });

    // 3. Persistence writer fails (e.g., disk full)
    const ioFail = await runWithDestructiveExportGate({
      operation: 'reset_corrupted_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(ioFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'UNEXPECTED_ERROR',
    });

    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('BLOCKS destructive operation when post-write verification fails (truncated or corrupted read-back)', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');

    // Truncated byte count
    const truncated = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({
        location: '/exports/pfos.pfosbackup',
        bytesWritten: bytes.length - 1,
      }),
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(truncated).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
      errorCode: 'BACKUP_INTEGRITY_FAILED',
    });

    // Corrupted read-back bytes on disk
    const corruptedReadBack = await runWithDestructiveExportGate({
      operation: 'delete_cloud_account',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => {
        const corrupted = new Uint8Array(bytes);
        corrupted[corrupted.length - 2] = (corrupted[corrupted.length - 2] ?? 0) ^ 0xff;
        return {
          location: '/exports/pfos.pfosbackup',
          bytesWritten: bytes.length,
          readBackBytes: corrupted,
        };
      },
      executeDestructive,
      encryptOptions: { kdf: FAST_SCRYPT },
    });
    expect(corruptedReadBack).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
      errorCode: 'BACKUP_INTEGRITY_FAILED',
    });

    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('executes destructive operation ONCE only after verified encrypted backup succeeds (and persisted file decrypts cleanly)', async () => {
    const operations: DestructiveOperationKind[] = [
      'replace_local_with_cloud',
      'wipe_local_database',
      'delete_cloud_account',
      'reset_corrupted_database',
    ];
    const snapshot = makeSnapshot();

    for (const operation of operations) {
      let persistedBytes: Uint8Array | null = null;
      const executeDestructive = jest.fn(async () => ({ completed: operation }));

      const outcome = await requireDestructiveExportGate({
        operation,
        requestExportConsent: async () => 'export_and_proceed',
        buildSnapshot: async () => snapshot,
        getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
        persistBackup: async (bytes) => {
          persistedBytes = new Uint8Array(bytes);
          return {
            location: `/exports/${operation}.pfosbackup`,
            bytesWritten: bytes.length,
            readBackBytes: persistedBytes,
          };
        },
        executeDestructive,
        encryptOptions: { kdf: FAST_SCRYPT },
      });

      expect(outcome.executed).toBe(true);
      expect(outcome.result).toEqual({ completed: operation });
      expect(outcome.backup.location).toBe(`/exports/${operation}.pfosbackup`);
      expect(executeDestructive).toHaveBeenCalledTimes(1);
      expect(persistedBytes).not.toBeNull();

      const restored = await decryptBackup(persistedBytes!, {
        mode: 'passphrase',
        passphrase: TEST_PASSPHRASE,
      });
      expect(restored.snapshot).toEqual(snapshot);
    }
  });

  it('requireDestructiveExportGate throws DestructiveOperationBlockedError when blocked', async () => {
    const executeDestructive = jest.fn(async () => 'NEVER');

    await expect(
      requireDestructiveExportGate({
        operation: 'wipe_local_database',
        requestExportConsent: async () => 'decline_export',
        buildSnapshot: async () => makeSnapshot(),
        getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
        persistBackup: async (bytes) => ({ location: 'mem://backup', bytesWritten: bytes.length }),
        executeDestructive,
        encryptOptions: { kdf: FAST_SCRYPT },
      }),
    ).rejects.toThrow(DestructiveOperationBlockedError);

    expect(executeDestructive).not.toHaveBeenCalled();
  });
});
