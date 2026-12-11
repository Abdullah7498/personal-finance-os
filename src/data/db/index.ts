export { minorUnitsToSqliteInt, sqliteIntToMinorUnits } from './driver';
export type {
  DatabaseFileInspector,
  RandomBytesSource,
  SecureKeyStore,
  SqlBindValue,
  SqlDriver,
  SqlDriverFactory,
  SqlRunResult,
} from './driver';
export {
  DatabaseClosedError,
  DatabaseCorruptionError,
  DatabaseDecryptionError,
  DatabaseIdentityMismatchError,
  ForeignKeyViolationError,
  InvalidDatabaseKeyError,
  KeystoreInvalidatedError,
  MigrationError,
  MissingDatabaseKeyError,
  SecureStoreUnavailableError,
  SqlCipherUnavailableError,
} from './errors';
export { resolveDbDescriptor } from './identity';
export type { DbDescriptor, DbIdentity } from './identity';
export {
  DB_KEY_BYTES,
  DatabaseKeyManager,
  assertValidHexKey,
  buildSqlCipherKeyPragma,
  generateHexKey,
} from './keyManager';
export { openEncryptedDatabase } from './lifecycle';
export type {
  EncryptedDatabaseHandle,
  IntegrityCheckResult,
  OpenEncryptedDatabaseOptions,
} from './lifecycle';
export { sha256Bytes, sha256Hex } from './sha256';
