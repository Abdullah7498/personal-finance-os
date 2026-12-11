import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultSecureRandomBytes, uuidv7 } from '@/core/ids';
import {
  DatabaseClosedError,
  DatabaseDecryptionError,
  DatabaseIdentityMismatchError,
  InvalidDatabaseKeyError,
  MigrationError,
  MissingDatabaseKeyError,
  SqlCipherUnavailableError,
  openEncryptedDatabase,
  resolveDbDescriptor,
  sha256Hex,
} from '@/data/db';
import { LOCAL_MIGRATIONS, getAppliedMigrations, type LocalMigration } from '@/data/migrations';
import { AccountRepository, LedgerRepository, createRepositoryContext } from '@/data/repositories';
import { clearLocalLogs, getLocalLogs } from '@/lib/logger';

import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

describe('M3.1 / M3.2 / M3.5: Encrypted DB lifecycle, isolation, security & migrations', () => {
  let tmpDir: string;
  let keyStore: InMemorySecureKeyStore;
  let fileInspector: FsDatabaseFileInspector;
  let keyRegistry: Map<string, string>;

  beforeEach(() => {
    clearLocalLogs();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m3-sec-'));
    keyStore = new InMemorySecureKeyStore();
    fileInspector = new FsDatabaseFileInspector(tmpDir);
    keyRegistry = new Map<string, string>();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeFactory =
    (simulateSqlCipher = true) =>
    (dbFileName: string) =>
      new NodeSqliteTestDriver(dbFileName, {
        baseDir: tmpDir,
        simulateSqlCipher,
        keyRegistry,
      });

  it('computes RFC/FIPS 180-4 SHA-256 accurately for opaque per-user DB slugs', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('isolates User A, User B, and local-only into separate DB files and keys with zero cross-access', async () => {
    const userA = uuidv7();
    const userB = uuidv7();
    const descA = resolveDbDescriptor({ mode: 'user', userId: userA });
    const descB = resolveDbDescriptor({ mode: 'user', userId: userB });
    const descLocal = resolveDbDescriptor({ mode: 'local' });

    expect(descA.dbFileName).not.toBe(descB.dbFileName);
    expect(descA.dbFileName).not.toBe(descLocal.dbFileName);
    expect(descA.dbKeyAlias).not.toBe(descB.dbKeyAlias);

    const handleA = await openEncryptedDatabase({
      identity: { mode: 'user', userId: userA },
      driverFactory: makeFactory(true),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
    });
    const ctxA = createRepositoryContext({ driver: handleA.driver, actorUserId: userA });
    const ledgerA = new LedgerRepository(ctxA).bootstrapPersonalLedger({ name: 'User A Personal' });
    new AccountRepository(ctxA).create({
      ledgerId: ledgerA.id,
      name: 'User A Secret Vault',
      kind: 'bank',
      currency: 'PKR',
    });

    const handleB = await openEncryptedDatabase({
      identity: { mode: 'user', userId: userB },
      driverFactory: makeFactory(true),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
    });
    const ctxB = createRepositoryContext({ driver: handleB.driver, actorUserId: userB });

    // User B cannot see User A's ledger or accounts
    expect(new LedgerRepository(ctxB).getPersonalLedger()).toBeNull();
    expect(new AccountRepository(ctxB).listByLedger(ledgerA.id)).toHaveLength(0);

    // Distinct 256-bit keys stored per user
    const keyA = await keyStore.getItem(descA.dbKeyAlias);
    const keyB = await keyStore.getItem(descB.dbKeyAlias);
    expect(keyA).toMatch(/^[0-9a-f]{64}$/);
    expect(keyB).toMatch(/^[0-9a-f]{64}$/);
    expect(keyA).not.toBe(keyB);

    // Verify neither key appears anywhere in local logs
    const dumpedLogs = JSON.stringify(getLocalLogs());
    expect(dumpedLogs).not.toContain(keyA!);
    expect(dumpedLogs).not.toContain(keyB!);
    expect(dumpedLogs).not.toContain('User A Secret Vault');

    handleA.close();
    handleB.close();

    // Even if DB files were swapped on disk (with matching key), owner_user_id guard blocks access!
    const swappedKey = await keyStore.getItem(descA.dbKeyAlias);
    fs.copyFileSync(path.join(tmpDir, descA.dbFileName), path.join(tmpDir, descB.dbFileName));
    await keyStore.setItem(descB.dbKeyAlias, swappedKey!);
    keyRegistry.set(path.join(tmpDir, descB.dbFileName), swappedKey!);

    await expect(
      openEncryptedDatabase({
        identity: { mode: 'user', userId: userB },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
      }),
    ).rejects.toThrow(DatabaseIdentityMismatchError);
  });

  it('fails closed if SQLCipher is unavailable (never silently falls back to unencrypted SQLite)', async () => {
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(false), // PRAGMA cipher_version returns empty
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
        requireSqlCipher: true,
      }),
    ).rejects.toThrow(SqlCipherUnavailableError);
  });

  it('fails closed on missing key for existing DB, invalid key format, wrong key, or corrupted DB file', async () => {
    const desc = resolveDbDescriptor({ mode: 'local' });

    const handle = await openEncryptedDatabase({
      identity: { mode: 'local' },
      driverFactory: makeFactory(true),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
    });
    expect(handle.runIntegrityCheck().ok).toBe(true);
    handle.close();

    // Closed handle rejects further queries
    expect(() => handle.driver.getFirst('SELECT 1;')).toThrow(DatabaseClosedError);

    // 1. Missing key for existing DB -> MissingDatabaseKeyError (never overwrites!)
    await keyStore.deleteItem(desc.dbKeyAlias);
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
      }),
    ).rejects.toThrow(MissingDatabaseKeyError);

    // 2. Malformed key -> InvalidDatabaseKeyError
    await keyStore.setItem(desc.dbKeyAlias, 'not-a-valid-hex-key');
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
      }),
    ).rejects.toThrow(InvalidDatabaseKeyError);

    // 3. Wrong 256-bit key -> DatabaseDecryptionError
    await keyStore.setItem(desc.dbKeyAlias, '0'.repeat(64));
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
      }),
    ).rejects.toThrow(DatabaseDecryptionError);

    // 4. Corrupted database file bytes -> DatabaseDecryptionError
    const realKey = keyRegistry.get(path.join(tmpDir, desc.dbFileName))!;
    await keyStore.setItem(desc.dbKeyAlias, realKey);
    fs.writeFileSync(path.join(tmpDir, desc.dbFileName), Buffer.from('CORRUPTED_GARBAGE_BYTES'));
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
      }),
    ).rejects.toThrow(DatabaseDecryptionError);
  });

  it('rolls back an interrupted/failing migration atomically and recovers cleanly on retry', async () => {
    const failingMigration: LocalMigration = {
      version: 3,
      name: '0003_interrupted_test',
      checksumInput: 'v3_fail',
      up(driver) {
        driver.exec('CREATE TABLE temp_partial_table (id TEXT PRIMARY KEY) STRICT;');
        throw new Error('Simulated crash mid-migration');
      },
    };

    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
        migrations: [...LOCAL_MIGRATIONS, failingMigration],
      }),
    ).rejects.toThrow(MigrationError);

    // Reopen with fixed migration v3: temp_partial_table must NOT exist from the failed run!
    let sawPartialTable = false;
    const fixedMigration: LocalMigration = {
      version: 3,
      name: '0003_interrupted_test',
      checksumInput: 'v3_fixed',
      up(driver) {
        const check = driver.getFirst<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='temp_partial_table';",
        );
        sawPartialTable = check !== null;
        driver.exec('CREATE TABLE temp_clean_table (id TEXT PRIMARY KEY) STRICT;');
      },
    };

    const recovered = await openEncryptedDatabase({
      identity: { mode: 'local' },
      driverFactory: makeFactory(true),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
      migrations: [...LOCAL_MIGRATIONS, fixedMigration],
    });

    expect(sawPartialTable).toBe(false);
    expect(getAppliedMigrations(recovered.driver).map((m) => m.version)).toEqual([1, 2, 3]);
    recovered.close();

    // Checksum drift detection if an already-applied migration is altered later
    const driftedMigration: LocalMigration = {
      ...fixedMigration,
      checksumInput: 'v3_tampered',
    };
    await expect(
      openEncryptedDatabase({
        identity: { mode: 'local' },
        driverFactory: makeFactory(true),
        keyStore,
        fileInspector,
        randomBytes: defaultSecureRandomBytes,
        migrations: [...LOCAL_MIGRATIONS, driftedMigration],
      }),
    ).rejects.toThrow(MigrationError);
  });

  it('enforces foreign keys and canonical transaction_revisions immutability triggers', async () => {
    const handle = await openEncryptedDatabase({
      identity: { mode: 'local' },
      driverFactory: makeFactory(true),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
    });

    // Inserting an account referencing a nonexistent ledger_id must fail due to PRAGMA foreign_keys = ON
    expect(() =>
      handle.driver.run(
        `INSERT INTO accounts (id, ledger_id, name, kind, currency_code, created_at, updated_at, origin_device_id)
         VALUES (?, ?, 'Orphan', 'cash', 'PKR', 1000, 1000, ?);`,
        [uuidv7(), uuidv7(), uuidv7()],
      ),
    ).toThrow(/FOREIGN KEY/i);

    // Canonical (is_provisional = 0) revision rows cannot be updated or deleted
    const ctx = createRepositoryContext({ driver: handle.driver, actorUserId: 'local' });
    const ledger = new LedgerRepository(ctx).bootstrapPersonalLedger();
    const txId = uuidv7();
    const now = Date.now();
    handle.driver.run(
      `INSERT INTO transactions (id, ledger_id, type, status, occurred_at, local_date, timezone, created_at, updated_at, origin_device_id)
       VALUES (?, ?, 'expense', 'cleared', ?, '2026-12-11', 'Asia/Karachi', ?, ?, ?);`,
      [txId, ledger.id, now, now, now, ctx.deviceId],
    );
    const revId = uuidv7();
    handle.driver.run(
      `INSERT INTO transaction_revisions (id, ledger_id, transaction_id, revision, reason, snapshot, changed_fields, actor_user_id, hlc, created_at, version, is_provisional)
       VALUES (?, ?, ?, 1, 'create', '{}', '[]', 'local', '001765428710123-00000-0000000000000000', ?, 1, 0);`,
      [revId, ledger.id, txId, now],
    );

    expect(() =>
      handle.driver.run("UPDATE transaction_revisions SET reason = 'edit' WHERE id = ?;", [revId]),
    ).toThrow(/immutable/i);
    expect(() =>
      handle.driver.run('DELETE FROM transaction_revisions WHERE id = ?;', [revId]),
    ).toThrow(/cannot be deleted/i);

    handle.close();
  });
});
