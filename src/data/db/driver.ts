/**
 * Storage driver, key store, and safe SQLite integer <-> bigint minor-unit boundary helpers.
 * Decouples repositories from Expo runtime so Jest tests run against real SQLite (node:sqlite).
 */
import { absBigInt, MAX_AMOUNT_MINOR, MoneyBoundsError } from '@/core/money';

export type SqlBindValue = string | number | null | Uint8Array;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
}

export interface SqlDriver {
  /** Execute raw DDL / PRAGMA / multi-statement SQL script. */
  exec(sql: string): void;
  /** Execute a parameterized write statement (INSERT/UPDATE/DELETE). */
  run(sql: string, params?: readonly SqlBindValue[]): SqlRunResult;
  /** Fetch first matching row or null. */
  getFirst<T extends Record<string, unknown>>(
    sql: string,
    params?: readonly SqlBindValue[],
  ): T | null;
  /** Fetch all matching rows. */
  getAll<T extends Record<string, unknown>>(sql: string, params?: readonly SqlBindValue[]): T[];
  /**
   * Execute `fn` inside an exclusive `BEGIN IMMEDIATE ... COMMIT` transaction.
   * Rolls back atomically if `fn` throws. Supports nested calls via SAVEPOINT.
   */
  withImmediateTransaction<T>(fn: () => T): T;
  /** Whether currently inside an active transaction. */
  isInTransaction(): boolean;
  /** Close the underlying SQLite connection safely. */
  close(): void;
  /** Whether this driver has been closed. */
  isClosed(): boolean;
}

export type SqlDriverFactory = (dbFileName: string) => SqlDriver;

export interface SecureKeyStore {
  getItem(alias: string): Promise<string | null>;
  setItem(alias: string, value: string): Promise<void>;
  deleteItem(alias: string): Promise<void>;
}

export interface DatabaseFileInspector {
  exists(dbFileName: string): Promise<boolean>;
}

export type RandomBytesSource = (byteLength: number) => Uint8Array;

/**
 * Safely converts a bounded bigint minor-unit amount (|x| <= 10^15 < 2^53) into an exact
 * SQLite INTEGER bind parameter without any floating-point precision loss.
 */
export function minorUnitsToSqliteInt(amountMinor: bigint): number {
  if (absBigInt(amountMinor) > MAX_AMOUNT_MINOR) {
    throw new MoneyBoundsError(amountMinor);
  }
  const asInt = Number(amountMinor);
  if (!Number.isSafeInteger(asInt)) {
    throw new MoneyBoundsError(amountMinor);
  }
  return asInt;
}

/**
 * Restores an exact bigint minor-unit amount from a SQLite INTEGER column.
 */
export function sqliteIntToMinorUnits(value: unknown): bigint {
  if (typeof value === 'bigint') {
    if (absBigInt(value) > MAX_AMOUNT_MINOR) {
      throw new MoneyBoundsError(value);
    }
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    const asBig = BigInt(value);
    if (absBigInt(asBig) > MAX_AMOUNT_MINOR) {
      throw new MoneyBoundsError(asBig);
    }
    return asBig;
  }
  if (typeof value === 'string' && /^(0|-?[1-9]\d*)$/.test(value)) {
    const asBig = BigInt(value);
    if (absBigInt(asBig) > MAX_AMOUNT_MINOR) {
      throw new MoneyBoundsError(asBig);
    }
    return asBig;
  }
  throw new Error(`Invalid SQLite integer value for minor units: ${typeof value}`);
}
