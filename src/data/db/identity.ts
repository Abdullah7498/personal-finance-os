/**
 * Per-user local database isolation descriptor (docs/specs/security-model.md §2, ADR-0017).
 *
 * - Local-only mode: dbSlug = "local", file = "pfos_local.db", key = "pfos.dbkey.local"
 * - Signed-in user U: dbSlug = sha256("pfos-db:" || lowercase(U))[0..16]
 */
import { assertUuid, type Uuid } from '@/core/ids';
import { sha256Hex } from '@/data/db/sha256';

export type DbIdentity =
  { readonly mode: 'local' } | { readonly mode: 'user'; readonly userId: Uuid };

export interface DbDescriptor {
  readonly identity: DbIdentity;
  readonly dbSlug: string;
  readonly dbFileName: string;
  readonly dbKeyAlias: string;
  readonly receiptKeyAlias: string;
  /** Stored in sync_state['owner_user_id'] to guard against cross-user DB misuse. */
  readonly ownerTag: string;
}

export function resolveDbDescriptor(identity: DbIdentity): DbDescriptor {
  if (identity.mode === 'local') {
    return Object.freeze({
      identity,
      dbSlug: 'local',
      dbFileName: 'pfos_local.db',
      dbKeyAlias: 'pfos.dbkey.local',
      receiptKeyAlias: 'pfos.rcptkey.local',
      ownerTag: 'local',
    });
  }

  const canonicalUserId = assertUuid(identity.userId);
  const dbSlug = sha256Hex(`pfos-db:${canonicalUserId}`).slice(0, 16);

  return Object.freeze({
    identity: { mode: 'user' as const, userId: canonicalUserId },
    dbSlug,
    dbFileName: `pfos_${dbSlug}.db`,
    dbKeyAlias: `pfos.dbkey.${dbSlug}`,
    receiptKeyAlias: `pfos.rcptkey.${dbSlug}`,
    ownerTag: canonicalUserId,
  });
}
