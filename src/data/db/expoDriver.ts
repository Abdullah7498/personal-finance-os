/**
 * Native expo-sqlite driver implementing SqlDriver with strict BEGIN IMMEDIATE transactions
 * and SAVEPOINT nesting (docs/specs/sync-protocol.md §9.1).
 */
import { openDatabaseSync, type SQLiteBindParams, type SQLiteDatabase } from 'expo-sqlite';

import type { SqlBindValue, SqlDriver, SqlRunResult } from '@/data/db/driver';
import { DatabaseClosedError } from '@/data/db/errors';

export class ExpoSqliteDriver implements SqlDriver {
  private readonly db: SQLiteDatabase;
  private closed = false;
  private txDepth = 0;

  constructor(dbFileName: string) {
    // Always request a dedicated native SQLite handle (useNewConnection: true) so
    // expo-sqlite never hands back an already-keyed cached connection across closes or reloads.
    this.db = openDatabaseSync(dbFileName, {
      enableChangeListener: true,
      useNewConnection: true,
    });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new DatabaseClosedError();
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    this.db.execSync(sql);
  }

  run(sql: string, params: readonly SqlBindValue[] = []): SqlRunResult {
    this.assertOpen();
    const res = this.db.runSync(sql, [...params] as SQLiteBindParams);
    return {
      changes: res.changes,
      lastInsertRowid: res.lastInsertRowId,
    };
  }

  getFirst<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlBindValue[] = [],
  ): T | null {
    this.assertOpen();
    const row = this.db.getFirstSync<T>(sql, [...params] as SQLiteBindParams);
    return row ?? null;
  }

  getAll<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlBindValue[] = [],
  ): T[] {
    this.assertOpen();
    return this.db.getAllSync<T>(sql, [...params] as SQLiteBindParams);
  }

  withImmediateTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth === 0) {
      this.db.execSync('BEGIN IMMEDIATE;');
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.execSync('COMMIT;');
        return result;
      } catch (err) {
        try {
          this.db.execSync('ROLLBACK;');
        } catch {
          // Ignore rollback failure if SQLite already aborted transaction
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const sp = `pfos_sp_${this.txDepth}`;
    this.txDepth += 1;
    this.db.execSync(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      this.db.execSync(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        this.db.execSync(`ROLLBACK TO SAVEPOINT ${sp};`);
        this.db.execSync(`RELEASE SAVEPOINT ${sp};`);
      } catch {
        // Ignore nested savepoint cleanup failure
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
      this.db.closeSync();
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

export function createExpoSqliteDriver(dbFileName: string): SqlDriver {
  return new ExpoSqliteDriver(dbFileName);
}
