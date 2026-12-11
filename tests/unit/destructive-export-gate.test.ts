import {
  DestructiveOperationBlockedError,
  MIN_SCRYPT_N,
  decryptBackup,
  requireDestructiveExportGate,
  runWithDestructiveExportGate,
  type BackupSnapshotV1,
  type DestructiveOperationKind,
  type PersistedBackupReceipt,
} from '@/services/backup';

const FLOOR_SCRYPT = { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 };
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

function makeGoodPersist(location = '/exports/backup.pfosbackup') {
  let saved: Uint8Array | null = null;
  const persistBackup = async (bytes: Uint8Array): Promise<PersistedBackupReceipt> => {
    saved = new Uint8Array(bytes);
    return {
      location,
      bytesWritten: saved.length,
      // Independent freshly allocated buffer simulating reading back from disk
      readBackBytes: new Uint8Array(saved),
    };
  };
  return { persistBackup, getSaved: () => saved };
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
      encryptOptions: { kdf: FLOOR_SCRYPT },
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
    const { persistBackup } = makeGoodPersist();

    const cancelled = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'cancel',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(cancelled).toMatchObject({ executed: false, blockedReason: 'USER_CANCELLED' });

    const threw = await runWithDestructiveExportGate({
      operation: 'delete_cloud_account',
      requestExportConsent: async () => {
        throw new Error('Dialog dismissed unexpectedly');
      },
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(threw).toMatchObject({ executed: false, blockedReason: 'USER_CANCELLED' });
    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('BLOCKS destructive operation when snapshot build, encryption, or persistence fails', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');
    const { persistBackup } = makeGoodPersist();

    const snapFail = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => {
        throw new Error('SQLite read failed');
      },
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(snapFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'UNEXPECTED_ERROR',
    });

    const encFail = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: 'short' }),
      persistBackup,
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(encFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'BACKUP_VALIDATION_FAILED',
    });

    const ioFail = await runWithDestructiveExportGate({
      operation: 'reset_corrupted_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(ioFail).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_FAILED',
      errorCode: 'UNEXPECTED_ERROR',
    });

    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('BLOCKS destructive operation on missing readBackBytes, aliased buffer ref, partial/interrupted write, or corrupted read-back', async () => {
    const executeDestructive = jest.fn(async () => 'WIPED');

    // 1. Missing readBackBytes (bypass attempt via unverified adapter)
    const missingReadBack = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) =>
        ({
          location: '/exports/pfos.pfosbackup',
          bytesWritten: bytes.length,
        }) as unknown as PersistedBackupReceipt,
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(missingReadBack).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
    });

    // 2. Aliased buffer reference (adapter echoed input `bytes` instead of reading back from storage)
    const aliasedRef = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({
        location: '/exports/pfos.pfosbackup',
        bytesWritten: bytes.length,
        readBackBytes: bytes,
      }),
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(aliasedRef).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
    });

    // 3. Interrupted partial write on disk
    const partialWrite = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => ({
        location: '/exports/pfos.pfosbackup',
        bytesWritten: bytes.length,
        readBackBytes: bytes.slice(0, Math.floor(bytes.length / 2)),
      }),
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(partialWrite).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
    });

    // 4. Corrupted read-back byte on disk (even if writer mutated its copy in-place)
    const corruptedReadBack = await runWithDestructiveExportGate({
      operation: 'delete_cloud_account',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup: async (bytes) => {
        bytes[0] = (bytes[0] ?? 0) ^ 0xff; // attempt in-place mutation of passed copy
        return {
          location: '/exports/pfos.pfosbackup',
          bytesWritten: bytes.length,
          readBackBytes: new Uint8Array(bytes),
        };
      },
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(corruptedReadBack).toMatchObject({
      executed: false,
      blockedReason: 'EXPORT_VERIFICATION_FAILED',
    });

    expect(executeDestructive).not.toHaveBeenCalled();
  });

  it('BLOCKS concurrent/overlapping destructive gate calls (single-flight lock) and releases lock on failure', async () => {
    let releaseFirstConsent!: (d: 'export_and_proceed') => void;
    const firstConsentPromise = new Promise<'export_and_proceed'>((resolve) => {
      releaseFirstConsent = resolve;
    });

    const firstExec = jest.fn(async () => {
      throw new Error('Simulated destructive step error');
    });
    const secondExec = jest.fn(async () => 'SHOULD_NOT_RUN');
    const { persistBackup } = makeGoodPersist();

    const firstRun = runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: () => firstConsentPromise,
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive: firstExec,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });

    // Concurrent second call while first is still awaiting consent must be immediately blocked
    const secondOutcome = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive: secondExec,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });

    expect(secondOutcome).toMatchObject({
      executed: false,
      blockedReason: 'OPERATION_IN_PROGRESS',
    });
    expect(secondExec).not.toHaveBeenCalled();

    // Unblock first run (whose destructive step throws) and verify lock is released afterwards
    releaseFirstConsent('export_and_proceed');
    await expect(firstRun).rejects.toThrow('Simulated destructive step error');
    expect(firstExec).toHaveBeenCalledTimes(1);

    // Subsequent sequential call succeeds because the lock was released in `finally`
    const thirdExec = jest.fn(async () => 'OK_AFTER_RELEASE');
    const thirdOutcome = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
      persistBackup,
      executeDestructive: thirdExec,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });
    expect(thirdOutcome).toMatchObject({ executed: true, result: 'OK_AFTER_RELEASE' });
    expect(thirdExec).toHaveBeenCalledTimes(1);
  });

  it('executes destructive operation ONCE only after verified encrypted backup succeeds across all 4 operation kinds', async () => {
    const operations: DestructiveOperationKind[] = [
      'replace_local_with_cloud',
      'wipe_local_database',
      'delete_cloud_account',
      'reset_corrupted_database',
    ];
    const snapshot = makeSnapshot();

    for (const operation of operations) {
      const { persistBackup, getSaved } = makeGoodPersist(`/exports/${operation}.pfosbackup`);
      const executeDestructive = jest.fn(async () => ({ completed: operation }));

      const outcome = await requireDestructiveExportGate({
        operation,
        requestExportConsent: async () => 'export_and_proceed',
        buildSnapshot: async () => snapshot,
        getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
        persistBackup,
        executeDestructive,
        encryptOptions: { kdf: FLOOR_SCRYPT },
      });

      expect(outcome.executed).toBe(true);
      expect(outcome.result).toEqual({ completed: operation });
      expect(executeDestructive).toHaveBeenCalledTimes(1);

      const restored = await decryptBackup(getSaved()!, {
        mode: 'passphrase',
        passphrase: TEST_PASSPHRASE,
      });
      expect(restored.snapshot).toEqual(snapshot);
    }
  });

  it('requireDestructiveExportGate throws DestructiveOperationBlockedError when blocked', async () => {
    const executeDestructive = jest.fn(async () => 'NEVER');
    const { persistBackup } = makeGoodPersist();

    await expect(
      requireDestructiveExportGate({
        operation: 'wipe_local_database',
        requestExportConsent: async () => 'decline_export',
        buildSnapshot: async () => makeSnapshot(),
        getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASSPHRASE }),
        persistBackup,
        executeDestructive,
        encryptOptions: { kdf: FLOOR_SCRYPT },
      }),
    ).rejects.toThrow(DestructiveOperationBlockedError);

    expect(executeDestructive).not.toHaveBeenCalled();
  });
});
