import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BACKUP_TEMP_INFIX,
  BackupIntegrityError,
  BackupUnsupportedVersionError,
  BackupUserCancelledError,
  BackupValidationError,
  MIN_SCRYPT_N,
  cleanupOrphanedTempBackups,
  decryptBackup,
  encryptBackup,
  runWithDestructiveExportGate,
  writeBackupAtomically,
  type AtomicFileSystemPort,
  type BackupSnapshotV1,
} from '@/services/backup';

const FLOOR_SCRYPT = { algorithm: 'scrypt' as const, N: MIN_SCRYPT_N, r: 8, p: 1 };
const TEST_PASS = 'atomic-integration-passphrase-2026!';

class NodeAtomicFileSystemAdapter implements AtomicFileSystemPort {
  async ensureDirectory(dirPath: string): Promise<void> {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  async writeBytes(dirPath: string, fileName: string, bytes: Uint8Array): Promise<void> {
    const fullPath = path.join(dirPath, fileName);
    const fd = fs.openSync(fullPath, 'w');
    try {
      fs.writeSync(fd, bytes, 0, bytes.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  async readBytes(dirPath: string, fileName: string): Promise<Uint8Array> {
    const buf = fs.readFileSync(path.join(dirPath, fileName));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }

  async atomicReplace(
    dirPath: string,
    tempFileName: string,
    targetFileName: string,
  ): Promise<string> {
    const targetPath = path.join(dirPath, targetFileName);
    fs.renameSync(path.join(dirPath, tempFileName), targetPath);
    return targetPath;
  }

  async deleteIfExists(dirPath: string, fileName: string): Promise<void> {
    const fullPath = path.join(dirPath, fileName);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  }

  async listFileNames(dirPath: string): Promise<readonly string[]> {
    if (!fs.existsSync(dirPath)) {
      return [];
    }
    return fs.readdirSync(dirPath);
  }
}

function makeSnapshot(schemaVersion = 3, note = 'v1-data'): BackupSnapshotV1 {
  return {
    snapshotVersion: 1,
    exportedAt: '2026-12-11T09:55:00.000Z',
    appVersion: '0.1.0',
    schemaVersion,
    ledger: {
      id: '11111111-1111-7111-8111-111111111111',
      name: 'Personal PKR',
      reportingCurrency: 'PKR',
      timezone: 'Asia/Karachi',
      monthStartDay: 1,
      weekStart: 1,
    },
    accounts: [
      {
        id: '22222222-2222-7222-8222-222222222222',
        ledgerId: '11111111-1111-7111-8111-111111111111',
        name: 'Bank',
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
        name: 'Food',
        kind: 'expense',
        parentId: null,
        slug: 'expense.food',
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
        occurredAt: '2026-12-11T09:00:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        description: note,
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
            amountMinor: '-50000',
            currency: 'PKR',
            reportingCurrency: 'PKR',
            fxRate: '1',
            fxRateSource: 'identity',
            fxRateDate: '2026-12-11',
            reportingAmountMinor: '-50000',
            memo: null,
          },
        ],
        deletedAt: null,
      },
    ],
  };
}

describe('M4-A Atomic Backup Persistence & Integration Audit Regression Tests', () => {
  let tmpDir: string;
  let fsPort: NodeAtomicFileSystemAdapter;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-atomic-backup-'));
    fsPort = new NodeAtomicFileSystemAdapter();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes atomically via temp->verify->rename->read-back and integrates end-to-end with destructiveGate', async () => {
    const snap = makeSnapshot(3, 'initial-backup');
    const executeDestructive = jest.fn(async () => 'REPLACED');

    const outcome = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => snap,
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASS }),
      persistBackup: (bytes, header) =>
        writeBackupAtomically(fsPort, tmpDir, 'latest.pfosbackup', bytes, {
          schemaVersion: header.schemaVersion,
        }),
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });

    expect(outcome.executed).toBe(true);
    expect(executeDestructive).toHaveBeenCalledTimes(1);

    // Zero leftover temp files; final file decrypts cleanly from disk
    const files = fs.readdirSync(tmpDir);
    expect(files).toEqual(['latest.pfosbackup']);
    const onDisk = await fsPort.readBytes(tmpDir, 'latest.pfosbackup');
    const restored = await decryptBackup(onDisk, { mode: 'passphrase', passphrase: TEST_PASS });
    expect(restored.snapshot).toEqual(snap);
  });

  it('preserves existing backup intact, cleans temp file, and blocks destructive op on ENOSPC or truncated write', async () => {
    // Seed an existing valid backup on disk first
    const originalSnap = makeSnapshot(3, 'precious-existing-backup');
    const originalEnc = await encryptBackup(
      originalSnap,
      { mode: 'passphrase', passphrase: TEST_PASS },
      { kdf: FLOOR_SCRYPT },
    );
    await writeBackupAtomically(fsPort, tmpDir, 'latest.pfosbackup', originalEnc.bytes);

    // 1. Simulated ENOSPC mid-write
    const enospcPort: AtomicFileSystemPort = {
      ...fsPort,
      ensureDirectory: (d) => fsPort.ensureDirectory(d),
      readBytes: (d, f) => fsPort.readBytes(d, f),
      atomicReplace: (d, t, target) => fsPort.atomicReplace(d, t, target),
      deleteIfExists: (d, f) => fsPort.deleteIfExists(d, f),
      listFileNames: (d) => fsPort.listFileNames(d),
      async writeBytes(dirPath, fileName, bytes) {
        // Write partial bytes before failing with ENOSPC
        await fsPort.writeBytes(dirPath, fileName, bytes.slice(0, 32));
        throw new Error('ENOSPC: no space left on device');
      },
    };

    const executeDestructive = jest.fn(async () => 'MUST_NOT_RUN');
    const enospcOutcome = await runWithDestructiveExportGate({
      operation: 'wipe_local_database',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => makeSnapshot(3, 'new-backup'),
      getBackupCredentials: async () => ({ mode: 'passphrase', passphrase: TEST_PASS }),
      persistBackup: (bytes) =>
        writeBackupAtomically(enospcPort, tmpDir, 'latest.pfosbackup', bytes),
      executeDestructive,
      encryptOptions: { kdf: FLOOR_SCRYPT },
    });

    expect(enospcOutcome).toMatchObject({ executed: false, blockedReason: 'EXPORT_FAILED' });
    expect(executeDestructive).not.toHaveBeenCalled();

    // Temp file cleaned up & original valid backup untouched!
    expect(fs.readdirSync(tmpDir)).toEqual(['latest.pfosbackup']);
    const untouched = await decryptBackup(await fsPort.readBytes(tmpDir, 'latest.pfosbackup'), {
      mode: 'passphrase',
      passphrase: TEST_PASS,
    });
    expect(untouched.snapshot).toEqual(originalSnap);

    // 2. Silent partial write (writeBytes succeeds but only flushes half the bytes)
    const truncatedPort: AtomicFileSystemPort = {
      ...fsPort,
      ensureDirectory: (d) => fsPort.ensureDirectory(d),
      readBytes: (d, f) => fsPort.readBytes(d, f),
      atomicReplace: (d, t, target) => fsPort.atomicReplace(d, t, target),
      deleteIfExists: (d, f) => fsPort.deleteIfExists(d, f),
      listFileNames: (d) => fsPort.listFileNames(d),
      async writeBytes(dirPath, fileName, bytes) {
        await fsPort.writeBytes(dirPath, fileName, bytes.slice(0, Math.floor(bytes.length / 2)));
      },
    };

    await expect(
      writeBackupAtomically(truncatedPort, tmpDir, 'latest.pfosbackup', originalEnc.bytes),
    ).rejects.toThrow(BackupIntegrityError);
    expect(fs.readdirSync(tmpDir)).toEqual(['latest.pfosbackup']);
  });

  it('sweeps orphaned .pfos-tmp-* files left after abrupt app kill and blocks unsafe filenames', async () => {
    fs.writeFileSync(path.join(tmpDir, `a.pfosbackup${BACKUP_TEMP_INFIX}dead1`), 'partial');
    fs.writeFileSync(path.join(tmpDir, `b.pfosbackup${BACKUP_TEMP_INFIX}dead2`), 'partial');
    fs.writeFileSync(path.join(tmpDir, 'good.pfosbackup'), 'keep');

    const cleaned = await cleanupOrphanedTempBackups(fsPort, tmpDir);
    expect(cleaned).toBe(2);
    expect(fs.readdirSync(tmpDir)).toEqual(['good.pfosbackup']);

    await expect(
      writeBackupAtomically(fsPort, tmpDir, '../escape.pfosbackup', new Uint8Array([1, 2, 3])),
    ).rejects.toThrow(BackupValidationError);
    await expect(
      writeBackupAtomically(fsPort, tmpDir, 'dir/file.pfosbackup', new Uint8Array([1, 2, 3])),
    ).rejects.toThrow(BackupValidationError);
  });

  it('enforces migration hook schemaVersion bounds (no downgrade, no > maxSupported) and supports future schema in gate', async () => {
    const v2Snap = makeSnapshot(2, 'schema-v2');
    const key = new Uint8Array(32).fill(0x3a);
    const encV2 = await encryptBackup(v2Snap, { mode: 'raw_key', key });

    // Migration hook attempting silent downgrade (2 -> 1) must be rejected
    await expect(
      decryptBackup(
        encV2.bytes,
        { mode: 'raw_key', key },
        {
          maxSupportedSchemaVersion: 3,
          migrateSnapshot: (s) => ({ ...s, schemaVersion: 1 }),
        },
      ),
    ).rejects.toThrow(BackupValidationError);

    // Migration hook attempting unsupported target schema (2 -> 99) must be rejected
    await expect(
      decryptBackup(
        encV2.bytes,
        { mode: 'raw_key', key },
        {
          maxSupportedSchemaVersion: 3,
          migrateSnapshot: (s) => ({ ...s, schemaVersion: 99 }),
        },
      ),
    ).rejects.toThrow(BackupUnsupportedVersionError);

    // Future schemaVersion=4 snapshot passes through destructiveGate cleanly
    const v4Snap = makeSnapshot(4, 'future-v4');
    const executeDestructive = jest.fn(async () => 'OK_V4');
    const v4Outcome = await runWithDestructiveExportGate({
      operation: 'replace_local_with_cloud',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => v4Snap,
      getBackupCredentials: async () => ({ mode: 'raw_key', key }),
      persistBackup: (bytes, header) =>
        writeBackupAtomically(fsPort, tmpDir, 'future-v4.pfosbackup', bytes, {
          schemaVersion: header.schemaVersion,
        }),
      executeDestructive,
    });
    expect(v4Outcome).toMatchObject({ executed: true, result: 'OK_V4' });
    expect(executeDestructive).toHaveBeenCalledTimes(1);

    // Cancelling inside getBackupCredentials maps cleanly to USER_CANCELLED with 0 destructive calls
    const neverRun = jest.fn(async () => 'NEVER');
    const cancelOutcome = await runWithDestructiveExportGate({
      operation: 'delete_cloud_account',
      requestExportConsent: async () => 'export_and_proceed',
      buildSnapshot: async () => v2Snap,
      getBackupCredentials: async () => {
        throw new BackupUserCancelledError();
      },
      persistBackup: (bytes) => writeBackupAtomically(fsPort, tmpDir, 'never.pfosbackup', bytes),
      executeDestructive: neverRun,
    });
    expect(cancelOutcome).toMatchObject({ executed: false, blockedReason: 'USER_CANCELLED' });
    expect(neverRun).not.toHaveBeenCalled();
  });
});
