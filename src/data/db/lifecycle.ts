/**
 * Encrypted SQLite database lifecycle manager (docs/specs/security-model.md §2–3, ADR-0008, ADR-0017).
 *
 * Fail-closed guarantees:
 *  - Supplies 256-bit SQLCipher key FIRST via PRAGMA key = "x'...'".
 *  - Verifies PRAGMA cipher_version is non-empty (refuses unencrypted fallback when requireSqlCipher=true).
 *  - Verifies decryption by reading sqlite_master immediately.
 *  - Enforces PRAGMA foreign_keys = ON and verifies it is active.
 *  - Runs PRAGMA quick_check (and provides full PRAGMA integrity_check).
 *  - Runs versioned transactional migrations.
 *  - Verifies owner_user_id identity isolation guard in sync_state.
 *  - Recovers any outbox rows left 'in_flight' after a crash.
 */
import type {
  DatabaseFileInspector,
  RandomBytesSource,
  SecureKeyStore,
  SqlDriver,
  SqlDriverFactory,
} from '@/data/db/driver';
import {
  DatabaseCorruptionError,
  DatabaseDecryptionError,
  DatabaseIdentityMismatchError,
  SqlCipherUnavailableError,
} from '@/data/db/errors';
import { resolveDbDescriptor, type DbDescriptor, type DbIdentity } from '@/data/db/identity';
import { buildSqlCipherKeyPragma, DatabaseKeyManager } from '@/data/db/keyManager';
import { runMigrations, type LocalMigration } from '@/data/migrations';
import { logger } from '@/lib/logger';

export interface OpenEncryptedDatabaseOptions {
  readonly identity: DbIdentity;
  readonly driverFactory: SqlDriverFactory;
  readonly keyStore: SecureKeyStore;
  readonly fileInspector: DatabaseFileInspector;
  readonly randomBytes: RandomBytesSource;
  /**
   * Default true: refuses to open if PRAGMA cipher_version is empty (no silent plaintext fallback).
   * Must ALWAYS remain true in production/device runtimes.
   */
  readonly requireSqlCipher?: boolean;
  /** Optional custom migrations list (primarily for migration rollback/upgrade testing). */
  readonly migrations?: readonly LocalMigration[];
  readonly nowMs?: () => number;
}

export interface IntegrityCheckResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export interface EncryptedDatabaseHandle {
  readonly descriptor: DbDescriptor;
  readonly driver: SqlDriver;
  readonly cipherVersion: string | null;
  readonly recoveredInFlightCount: number;
  runIntegrityCheck(): IntegrityCheckResult;
  close(): void;
  isClosed(): boolean;
}

function readSinglePragmaString(driver: SqlDriver, pragmaSql: string): string | null {
  const row = driver.getFirst<Record<string, unknown>>(pragmaSql);
  if (!row) {
    return null;
  }
  const firstValue = Object.values(row)[0];
  if (firstValue === null || firstValue === undefined) {
    return null;
  }
  const str = String(firstValue).trim();
  return str.length > 0 ? str : null;
}

export async function openEncryptedDatabase(
  options: OpenEncryptedDatabaseOptions,
): Promise<EncryptedDatabaseHandle> {
  const descriptor = resolveDbDescriptor(options.identity);
  const requireSqlCipher = options.requireSqlCipher ?? true;

  const keyManager = new DatabaseKeyManager({
    keyStore: options.keyStore,
    fileInspector: options.fileInspector,
    randomBytes: options.randomBytes,
  });

  const hexKey = await keyManager.getOrCreateKey(descriptor);
  const driver = options.driverFactory(descriptor.dbFileName);

  try {
    // 1. Supply SQLCipher key BEFORE any other query (never logged).
    driver.exec(buildSqlCipherKeyPragma(hexKey));

    // 2. Verify SQLCipher engine is genuinely active (no silent unencrypted fallback!).
    const cipherVersion = readSinglePragmaString(driver, 'PRAGMA cipher_version;');
    if (requireSqlCipher && !cipherVersion) {
      throw new SqlCipherUnavailableError();
    }

    // 3. Probe database header/decryption immediately.
    try {
      driver.getFirst<Record<string, unknown>>('SELECT count(*) AS cnt FROM sqlite_master;');
    } catch {
      throw new DatabaseDecryptionError(descriptor.dbSlug);
    }

    // 4. Configure WAL, busy timeout, and strictly verify foreign_keys enforcement.
    driver.exec('PRAGMA journal_mode = WAL;');
    driver.exec('PRAGMA busy_timeout = 5000;');
    driver.exec('PRAGMA foreign_keys = ON;');

    const fkEnabled = readSinglePragmaString(driver, 'PRAGMA foreign_keys;');
    if (fkEnabled !== '1') {
      throw new DatabaseCorruptionError('Failed to enable SQLite foreign_keys enforcement.');
    }

    // 5. Quick structural integrity check.
    const quickCheck = readSinglePragmaString(driver, 'PRAGMA quick_check;');
    if (quickCheck !== 'ok') {
      throw new DatabaseCorruptionError(`PRAGMA quick_check returned "${quickCheck ?? 'null'}"`);
    }

    // 6. Execute versioned transactional migrations.
    runMigrations(driver, options.migrations, options.nowMs);

    // 7. Enforce per-user identity isolation guard inside sync_state.
    const existingOwner = driver.getFirst<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'owner_user_id';",
    );
    if (!existingOwner) {
      driver.run("INSERT INTO sync_state (key, value) VALUES ('owner_user_id', ?);", [
        descriptor.ownerTag,
      ]);
    } else if (existingOwner.value !== descriptor.ownerTag) {
      throw new DatabaseIdentityMismatchError(descriptor.ownerTag, existingOwner.value);
    }

    // 8. Startup crash recovery: reset any outbox entries stuck in 'in_flight' back to 'pending'.
    const recovery = driver.run(
      "UPDATE sync_outbox SET status = 'pending' WHERE status = 'in_flight';",
    );

    logger.info('db.lifecycle', 'db_opened', {
      dbSlug: descriptor.dbSlug,
      cipherActive: Boolean(cipherVersion),
      recoveredInFlightCount: recovery.changes,
    });

    return {
      descriptor,
      driver,
      cipherVersion,
      recoveredInFlightCount: recovery.changes,
      runIntegrityCheck(): IntegrityCheckResult {
        const rows = driver.getAll<Record<string, unknown>>('PRAGMA integrity_check;');
        const messages = rows.map((r) => String(Object.values(r)[0] ?? ''));
        return {
          ok: messages.length === 1 && messages[0] === 'ok',
          messages,
        };
      },
      close(): void {
        driver.close();
        logger.info('db.lifecycle', 'db_closed', { dbSlug: descriptor.dbSlug });
      },
      isClosed(): boolean {
        return driver.isClosed();
      },
    };
  } catch (err) {
    try {
      driver.close();
    } catch {
      // Best-effort close on open failure
    }
    throw err;
  }
}
