/**
 * Local mutation outbox repository (docs/specs/sync-protocol.md §9, ADR-0008).
 *
 * Guarantees:
 *  - Every financial mutation creates a durable outbox record inside the same SQLite transaction.
 *  - Financial entities (`transaction`, `goal_contribution`) NEVER coalesce and ALWAYS chain
 *    sequential offline edits via `parent_mutation_id`.
 *  - Non-financial entities coalesce while still `pending`, and insert+delete of a never-synced
 *    non-financial entity cancels out cleanly.
 *  - Payloads are canonically serialized JSON (money as decimal strings).
 *  - Never sends data over the network in M3 (local-only mode compatible).
 */
import type { HlcString } from '@/core/hlc';
import { utf8Encode, type Uuid } from '@/core/ids';
import { canonicalJsonStringify, type RepositoryContext } from '@/data/repositories/context';

export type OutboxScopeType = 'user' | 'ledger';
export type OutboxOp = 'upsert' | 'delete';
export type OutboxStatus = 'pending' | 'in_flight' | 'rejected';

export interface OutboxEntry {
  readonly seq: number;
  readonly mutationId: Uuid;
  readonly parentMutationId: Uuid | null;
  readonly scopeType: OutboxScopeType;
  readonly scopeId: string;
  readonly entity: string;
  readonly entityId: Uuid;
  readonly op: OutboxOp;
  readonly baseVersion: number | null;
  readonly hlc: HlcString;
  readonly changedFields: readonly string[];
  readonly fieldHlcs: Readonly<Record<string, HlcString>>;
  readonly data: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: number;
}

export interface EnqueueMutationInput {
  readonly mutationId?: Uuid;
  readonly scopeType: OutboxScopeType;
  readonly scopeId: string;
  readonly entity: string;
  readonly entityId: Uuid;
  readonly op: OutboxOp;
  readonly baseVersion: number | null;
  readonly hlc: HlcString;
  readonly changedFields: readonly string[];
  readonly payload: Record<string, unknown>;
}

const NON_COALESCING_ENTITIES = new Set(['transaction', 'goal_contribution']);
export const DEFAULT_OUTBOX_BATCH_LIMIT = 100;
export const DEFAULT_OUTBOX_BATCH_MAX_BYTES = 512 * 1024;
export const OUTBOX_BACKOFF_BASE_MS = 2_000;
export const OUTBOX_BACKOFF_CAP_MS = 300_000;

/**
 * Computes full-jitter exponential backoff (sync-protocol.md §9.4):
 * base 2 s, ×2 per attempt, capped at 5 min. `randomUnit` must be in [0, 1].
 */
export function computeOutboxBackoffMs(attempts: number, randomUnit: number): number {
  const safeAttempts = Math.max(1, Math.floor(attempts));
  const boundedUnit = Math.min(1, Math.max(0, randomUnit));
  const expCap = Math.min(OUTBOX_BACKOFF_CAP_MS, OUTBOX_BACKOFF_BASE_MS * 2 ** (safeAttempts - 1));
  return Math.floor(expCap * boundedUnit);
}

interface RawOutboxRow extends Record<string, unknown> {
  seq: number;
  mutation_id: string;
  parent_mutation_id: string | null;
  scope_type: string;
  scope_id: string;
  entity: string;
  entity_id: string;
  op: string;
  base_version: number | null;
  hlc: string;
  changed_fields: string;
  field_hlcs: string;
  data: string;
  status: string;
  attempts: number;
  next_attempt_at: number | null;
  last_error_code: string | null;
  created_at: number;
}

function mapOutboxRow(row: RawOutboxRow): OutboxEntry {
  return Object.freeze({
    seq: row.seq,
    mutationId: row.mutation_id as Uuid,
    parentMutationId: row.parent_mutation_id as Uuid | null,
    scopeType: row.scope_type as OutboxScopeType,
    scopeId: row.scope_id,
    entity: row.entity,
    entityId: row.entity_id as Uuid,
    op: row.op as OutboxOp,
    baseVersion: row.base_version,
    hlc: row.hlc as HlcString,
    changedFields: Object.freeze(JSON.parse(row.changed_fields) as string[]),
    fieldHlcs: Object.freeze(JSON.parse(row.field_hlcs) as Record<string, HlcString>),
    data: row.data,
    status: row.status as OutboxStatus,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
  });
}

export class OutboxRepository {
  private readonly ctx: RepositoryContext;

  constructor(ctx: RepositoryContext) {
    this.ctx = ctx;
  }

  /**
   * Appends (or coalesces for non-financial pending entities) a mutation into `sync_outbox`.
   * Must be called inside the caller's atomic `BEGIN IMMEDIATE` transaction.
   */
  enqueue(input: EnqueueMutationInput): OutboxEntry | null {
    const { driver } = this.ctx;
    const sortedFields = [...new Set(input.changedFields)].sort();
    const fieldHlcs: Record<string, HlcString> = {};
    for (const f of sortedFields) {
      fieldHlcs[f] = input.hlc;
    }
    const serializedData = canonicalJsonStringify(input.payload);
    const createdAt = this.ctx.nowMs();

    const latestRow = driver.getFirst<RawOutboxRow>(
      `SELECT * FROM sync_outbox
       WHERE entity = ? AND entity_id = ? AND status IN ('pending', 'in_flight')
       ORDER BY seq DESC LIMIT 1;`,
      [input.entity, input.entityId],
    );

    const canCoalesce =
      !NON_COALESCING_ENTITIES.has(input.entity) &&
      latestRow !== null &&
      latestRow.status === 'pending';

    if (canCoalesce && latestRow) {
      // Insert + delete of a never-synced non-financial entity cancels out ONLY when
      // there is no earlier in_flight/chained parent mutation still pending on the server.
      if (
        latestRow.base_version === null &&
        latestRow.parent_mutation_id === null &&
        input.op === 'delete'
      ) {
        driver.run('DELETE FROM sync_outbox WHERE seq = ?;', [latestRow.seq]);
        return null;
      }

      const prevFields = JSON.parse(latestRow.changed_fields) as string[];
      const mergedFields = [...new Set([...prevFields, ...sortedFields])].sort();
      const prevFieldHlcs = JSON.parse(latestRow.field_hlcs) as Record<string, HlcString>;
      const mergedFieldHlcs: Record<string, HlcString> = { ...prevFieldHlcs, ...fieldHlcs };

      driver.run(
        `UPDATE sync_outbox
         SET op = ?, hlc = ?, changed_fields = ?, field_hlcs = ?, data = ?
         WHERE seq = ?;`,
        [
          input.op,
          input.hlc,
          canonicalJsonStringify(mergedFields),
          canonicalJsonStringify(mergedFieldHlcs),
          serializedData,
          latestRow.seq,
        ],
      );

      const updated = driver.getFirst<RawOutboxRow>('SELECT * FROM sync_outbox WHERE seq = ?;', [
        latestRow.seq,
      ]);
      return updated ? mapOutboxRow(updated) : null;
    }

    const mutationId = input.mutationId ?? this.ctx.nextUuid();
    const parentMutationId = latestRow ? (latestRow.mutation_id as Uuid) : null;

    const result = driver.run(
      `INSERT INTO sync_outbox (
         mutation_id, parent_mutation_id, scope_type, scope_id,
         entity, entity_id, op, base_version, hlc,
         changed_fields, field_hlcs, data, status, attempts, next_attempt_at, last_error_code, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?);`,
      [
        mutationId,
        parentMutationId,
        input.scopeType,
        input.scopeId,
        input.entity,
        input.entityId,
        input.op,
        input.baseVersion,
        input.hlc,
        canonicalJsonStringify(sortedFields),
        canonicalJsonStringify(fieldHlcs),
        serializedData,
        createdAt,
      ],
    );

    const inserted = driver.getFirst<RawOutboxRow>('SELECT * FROM sync_outbox WHERE seq = ?;', [
      result.lastInsertRowid,
    ]);
    if (!inserted) {
      throw new Error('Failed to reload newly enqueued outbox entry.');
    }
    return mapOutboxRow(inserted);
  }

  /**
   * Selects up to `maxCount` (default 100) / `maxBytes` (default 512 KiB) pending entries in causal `seq` order,
   * skipping any entity blocked by an earlier `rejected` or backoff-deferred mutation (sync-protocol.md §9.4).
   */
  listPendingBatch(options?: {
    readonly maxCount?: number;
    readonly maxBytes?: number;
    readonly nowMs?: number;
    readonly ignoreBackoff?: boolean;
  }): OutboxEntry[] {
    const maxCount = options?.maxCount ?? DEFAULT_OUTBOX_BATCH_LIMIT;
    const maxBytes = options?.maxBytes ?? DEFAULT_OUTBOX_BATCH_MAX_BYTES;
    const now = options?.nowMs ?? this.ctx.nowMs();
    const ignoreBackoff = options?.ignoreBackoff ?? false;
    if (maxCount <= 0 || maxBytes <= 0) {
      return [];
    }

    const rows = this.ctx.driver.getAll<RawOutboxRow>(
      'SELECT * FROM sync_outbox ORDER BY seq ASC;',
    );

    const blockedEntityIds = new Set<string>();
    const batch: OutboxEntry[] = [];
    let accumulatedBytes = 0;

    for (const row of rows) {
      const isDeferred =
        row.status !== 'pending' ||
        (!ignoreBackoff && row.next_attempt_at !== null && row.next_attempt_at > now);

      if (isDeferred) {
        blockedEntityIds.add(row.entity_id);
        continue;
      }

      if (blockedEntityIds.has(row.entity_id)) {
        continue;
      }

      // Check if payload references any blocked entity ID.
      let referencesBlocked = false;
      for (const blockedId of blockedEntityIds) {
        if (row.data.includes(blockedId)) {
          referencesBlocked = true;
          break;
        }
      }
      if (referencesBlocked) {
        blockedEntityIds.add(row.entity_id);
        continue;
      }

      const estimatedBytes = utf8Encode(row.data).length + 256;
      if (batch.length > 0 && accumulatedBytes + estimatedBytes > maxBytes) {
        break;
      }

      batch.push(mapOutboxRow(row));
      accumulatedBytes += estimatedBytes;

      if (batch.length >= maxCount) {
        break;
      }
    }

    return batch;
  }

  markInFlight(mutationIds: readonly Uuid[]): number {
    if (mutationIds.length === 0) {
      return 0;
    }
    return this.ctx.driver.withImmediateTransaction(() => {
      let updated = 0;
      for (const id of mutationIds) {
        const res = this.ctx.driver.run(
          "UPDATE sync_outbox SET status = 'in_flight' WHERE mutation_id = ? AND status = 'pending';",
          [id],
        );
        updated += res.changes;
      }
      return updated;
    });
  }

  markDone(mutationIds: readonly Uuid[]): number {
    if (mutationIds.length === 0) {
      return 0;
    }
    return this.ctx.driver.withImmediateTransaction(() => {
      let deleted = 0;
      for (const id of mutationIds) {
        const res = this.ctx.driver.run('DELETE FROM sync_outbox WHERE mutation_id = ?;', [id]);
        deleted += res.changes;
      }
      return deleted;
    });
  }

  markRetryableFailure(mutationId: Uuid, errorCode: string, nextAttemptAt: number): number {
    return this.ctx.driver.run(
      `UPDATE sync_outbox
       SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?, last_error_code = ?
       WHERE mutation_id = ? AND status IN ('pending', 'in_flight');`,
      [nextAttemptAt, errorCode, mutationId],
    ).changes;
  }

  markRejected(mutationId: Uuid, errorCode: string): number {
    return this.ctx.driver.run(
      `UPDATE sync_outbox
       SET status = 'rejected', attempts = attempts + 1, next_attempt_at = NULL, last_error_code = ?
       WHERE mutation_id = ? AND status IN ('pending', 'in_flight');`,
      [errorCode, mutationId],
    ).changes;
  }

  recoverStuckInFlight(): number {
    return this.ctx.driver.run(
      "UPDATE sync_outbox SET status = 'pending' WHERE status = 'in_flight';",
    ).changes;
  }

  getByMutationId(mutationId: Uuid): OutboxEntry | null {
    const row = this.ctx.driver.getFirst<RawOutboxRow>(
      'SELECT * FROM sync_outbox WHERE mutation_id = ?;',
      [mutationId],
    );
    return row ? mapOutboxRow(row) : null;
  }

  listAll(): OutboxEntry[] {
    return this.ctx.driver
      .getAll<RawOutboxRow>('SELECT * FROM sync_outbox ORDER BY seq ASC;')
      .map(mapOutboxRow);
  }

  countPending(): number {
    const row = this.ctx.driver.getFirst<{ cnt: number }>(
      "SELECT count(*) AS cnt FROM sync_outbox WHERE status IN ('pending', 'in_flight');",
    );
    return row?.cnt ?? 0;
  }
}
