/**
 * Real SQLite (Node 22 built-in node:sqlite) test driver for M3 integration tests.
 * Supports real disk persistence, STRICT tables, CHECK constraints, foreign keys,
 * BEGIN IMMEDIATE transactions, and deterministic SQLCipher PRAGMA key verification.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import type {
  DatabaseFileInspector,
  SecureKeyStore,
  SqlBindValue,
  SqlDriver,
  SqlRunResult,
} from '@/data/db';
import { DatabaseClosedError } from '@/data/db';

const KEY_PRAGMA_REGEX = /^PRAGMA\s+key\s*=\s*"x'([0-9a-f]{64})'";?$/i;

export interface NodeSqliteDriverOptions {
  readonly baseDir: string;
  readonly simulateSqlCipher?: boolean;
  /** Shared registry mapping dbPath -> registered hex key to simulate SQLCipher key validation. */
  readonly keyRegistry?: Map<string, string>;
}

export class NodeSqliteTestDriver implements SqlDriver {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly simulateSqlCipher: boolean;
  private readonly keyRegistry: Map<string, string>;
  private suppliedKey: string | null = null;
  private closed = false;
  private txDepth = 0;
  readonly executedStatements: string[] = [];

  constructor(dbFileName: string, options: NodeSqliteDriverOptions) {
    fs.mkdirSync(options.baseDir, { recursive: true });
    this.dbPath = path.join(options.baseDir, dbFileName);
    this.simulateSqlCipher = options.simulateSqlCipher ?? true;
    this.keyRegistry = options.keyRegistry ?? new Map<string, string>();
    this.db = new DatabaseSync(this.dbPath);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new DatabaseClosedError();
    }
  }

  private assertKeyMatchesIfCipherActive(): void {
    if (!this.simulateSqlCipher) {
      return;
    }
    if (this.suppliedKey === null) {
      throw new Error('SQLCipher key pragma was not executed before database access');
    }
    const expected = this.keyRegistry.get(this.dbPath);
    if (expected === undefined) {
      this.keyRegistry.set(this.dbPath, this.suppliedKey);
      return;
    }
    if (this.suppliedKey !== expected) {
      throw new Error('file is not a database');
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    const trimmed = sql.trim();
    const keyMatch = KEY_PRAGMA_REGEX.exec(trimmed);
    if (keyMatch) {
      this.executedStatements.push('PRAGMA key = <redacted>');
      this.suppliedKey = keyMatch[1]!.toLowerCase();
      return;
    }
    this.executedStatements.push(trimmed);
    this.assertKeyMatchesIfCipherActive();
    this.db.exec(sql);
  }

  run(sql: string, params: readonly SqlBindValue[] = []): SqlRunResult {
    this.assertOpen();
    this.assertKeyMatchesIfCipherActive();
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...(params as SQLInputValue[]));
    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    };
  }

  getFirst<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlBindValue[] = [],
  ): T | null {
    this.assertOpen();
    this.executedStatements.push(sql.trim());
    if (/^PRAGMA\s+cipher_version;?\s*$/i.test(sql.trim())) {
      return this.simulateSqlCipher
        ? ({ cipher_version: '4.6.1 community (test)' } as unknown as T)
        : null;
    }
    this.assertKeyMatchesIfCipherActive();
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...(params as SQLInputValue[]));
    return row ? (row as unknown as T) : null;
  }

  getAll<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlBindValue[] = [],
  ): T[] {
    this.assertOpen();
    this.assertKeyMatchesIfCipherActive();
    const stmt = this.db.prepare(sql);
    return stmt.all(...(params as SQLInputValue[])) as unknown as T[];
  }

  withImmediateTransaction<T>(fn: () => T): T {
    this.assertOpen();
    this.assertKeyMatchesIfCipherActive();
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE;');
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const sp = `pfos_sp_${this.txDepth}`;
    this.txDepth += 1;
    this.db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  isInTransaction(): boolean {
    return this.txDepth > 0;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

export class InMemorySecureKeyStore implements SecureKeyStore {
  private readonly store = new Map<string, string>();

  async getItem(alias: string): Promise<string | null> {
    return this.store.get(alias) ?? null;
  }

  async setItem(alias: string, value: string): Promise<void> {
    this.store.set(alias, value);
  }

  async deleteItem(alias: string): Promise<void> {
    this.store.delete(alias);
  }

  keys(): string[] {
    return [...this.store.keys()];
  }
}

export class FsDatabaseFileInspector implements DatabaseFileInspector {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  async exists(dbFileName: string): Promise<boolean> {
    for (const suffix of ['', '-wal', '-journal']) {
      if (fs.existsSync(path.join(this.baseDir, `${dbFileName}${suffix}`))) {
        return true;
      }
    }
    return false;
  }
}
