/**
 * Shared repository execution context: persisted HLC clock, per-DB device_id,
 * deterministic JSON serialization, and CSPRNG-backed monotonic UUIDv7 generator.
 */
import { extractHlcNodeId, parseHlc, serializeHlc, tickHlc, type HlcString } from '@/core/hlc';
import {
  assertUuid,
  createMonotonicUuidv7Generator,
  type RandomBytesProvider,
  type Uuid,
} from '@/core/ids';
import type { SqlDriver } from '@/data/db/driver';

export interface RepositoryContext {
  readonly driver: SqlDriver;
  readonly deviceId: Uuid;
  readonly actorUserId: string;
  readonly nowMs: () => number;
  readonly nextUuid: () => Uuid;
}

/**
 * Deterministic JSON serialization with lexicographically sorted object keys
 * so equivalent mutation payloads and revision snapshots produce byte-identical JSON.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item)))
      .join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(v)}`);
  }
  return `{${entries.join(',')}}`;
}

export function ensureDeviceId(driver: SqlDriver, nextUuid: () => Uuid): Uuid {
  const row = driver.getFirst<{ value: string }>(
    "SELECT value FROM sync_state WHERE key = 'device_id';",
  );
  if (row) {
    return assertUuid(row.value);
  }
  const fresh = nextUuid();
  driver.run("INSERT INTO sync_state (key, value) VALUES ('device_id', ?);", [fresh]);
  return fresh;
}

export function createRepositoryContext(params: {
  readonly driver: SqlDriver;
  readonly actorUserId: string;
  readonly randomBytes?: RandomBytesProvider;
  readonly nowMs?: () => number;
}): RepositoryContext {
  const nowMs = params.nowMs ?? (() => Date.now());
  const gen = createMonotonicUuidv7Generator(params.randomBytes);
  const nextUuid = () => gen(nowMs());
  const deviceId = ensureDeviceId(params.driver, nextUuid);

  return Object.freeze({
    driver: params.driver,
    deviceId,
    actorUserId: params.actorUserId,
    nowMs,
    nextUuid,
  });
}

/**
 * Advances and persists the local HLC inside the caller's active SQLite transaction.
 */
export function tickPersistedHlc(ctx: RepositoryContext): HlcString {
  const nodeId = extractHlcNodeId(ctx.deviceId);
  const row = ctx.driver.getFirst<{ value: string }>(
    "SELECT value FROM sync_state WHERE key = 'hlc';",
  );
  const last = row ? parseHlc(row.value) : null;
  const next = tickHlc(last, ctx.nowMs(), nodeId);
  const serialized = serializeHlc(next);

  ctx.driver.run(
    "INSERT INTO sync_state (key, value) VALUES ('hlc', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
    [serialized],
  );
  return serialized;
}
