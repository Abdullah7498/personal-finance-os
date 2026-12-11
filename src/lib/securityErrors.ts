/**
 * Shared security storage error types usable across both `src/services/` and `src/data/`
 * without violating layer import boundaries (ADR-0004).
 * Error messages NEVER include raw key material or sensitive financial values.
 */

export class SecureStoreUnavailableError extends Error {
  constructor(reason = 'Platform secure key storage is unavailable on this device.') {
    super(reason);
    this.name = 'SecureStoreUnavailableError';
  }
}

export class KeystoreInvalidatedError extends Error {
  readonly keyAlias: string;

  constructor(keyAlias: string) {
    super(
      `Hardware keystore entry "${keyAlias}" could not be decrypted or was invalidated. Refusing to overwrite existing database.`,
    );
    this.name = 'KeystoreInvalidatedError';
    this.keyAlias = keyAlias;
  }
}
