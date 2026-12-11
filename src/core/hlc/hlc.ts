/**
 * Hybrid Logical Clock (docs/specs/sync-protocol.md §14, ADR-0015).
 *
 * Canonical wire format (lexicographic order === causal/time order):
 *   TTTTTTTTTTTTTTT-CCCCC-NNNNNNNNNNNNNNNN
 *   - T: 15-digit zero-padded UTC epoch milliseconds
 *   - C: 5-digit zero-padded logical counter (00000..99999)
 *   - N: 16 lowercase hex chars (last 16 hex digits of device_id; server = 0000000000000000)
 */

export const MAX_HLC_COUNTER = 99_999;
export const MAX_HLC_WALL_MS = 999_999_999_999_999;
/** Server future clock skew tolerance: 5 minutes (sync-protocol.md §14, PF206). */
export const MAX_HLC_FUTURE_SKEW_MS = 300_000;
export const SERVER_HLC_NODE_ID = '0000000000000000';

const HLC_NODE_REGEX = /^[0-9a-f]{16}$/;
const HLC_STRING_REGEX = /^(\d{15})-(\d{5})-([0-9a-f]{16})$/;

export type HlcString = string & { readonly __brand: 'HlcString' };

export interface Hlc {
  readonly wallMs: number;
  readonly counter: number;
  readonly nodeId: string;
}

export class InvalidHlcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidHlcError';
  }
}

export class HlcCounterOverflowError extends Error {
  constructor(wallMs: number) {
    super(`HLC logical counter exceeded ${MAX_HLC_COUNTER} at wallMs=${wallMs}`);
    this.name = 'HlcCounterOverflowError';
  }
}

export class HlcClockSkewError extends Error {
  readonly skewMs: number;
  readonly maxSkewMs: number;

  constructor(skewMs: number, maxSkewMs: number) {
    super(`Remote HLC is ${skewMs}ms ahead of physical clock (max allowed: ${maxSkewMs}ms)`);
    this.name = 'HlcClockSkewError';
    this.skewMs = skewMs;
    this.maxSkewMs = maxSkewMs;
  }
}

/**
 * Extracts the 16-hex-char HLC node ID from the random tail of a canonical UUIDv7 device_id
 * (sync-protocol.md §14).
 */
export function extractHlcNodeId(deviceId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) {
    throw new InvalidHlcError(`Cannot extract HLC node ID from invalid UUID "${deviceId}"`);
  }
  return deviceId.toLowerCase().replace(/-/g, '').slice(16);
}

export function assertValidHlcNodeId(nodeId: string): string {
  const normalized = nodeId.toLowerCase();
  if (!HLC_NODE_REGEX.test(normalized)) {
    throw new InvalidHlcError(`Invalid HLC node ID "${nodeId}": expected 16 lowercase hex chars`);
  }
  return normalized;
}

export function createHlc(wallMs: number, counter: number, nodeId: string): Hlc {
  if (!Number.isSafeInteger(wallMs) || wallMs < 0 || wallMs > MAX_HLC_WALL_MS) {
    throw new InvalidHlcError(
      `Invalid HLC wallMs "${wallMs}": expected integer in [0, ${MAX_HLC_WALL_MS}]`,
    );
  }
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > MAX_HLC_COUNTER) {
    throw new InvalidHlcError(
      `Invalid HLC counter "${counter}": expected integer in [0, ${MAX_HLC_COUNTER}]`,
    );
  }
  const validNode = assertValidHlcNodeId(nodeId);
  return Object.freeze({ wallMs, counter, nodeId: validNode });
}

export function serializeHlc(hlc: Hlc): HlcString {
  const t = String(hlc.wallMs).padStart(15, '0');
  const c = String(hlc.counter).padStart(5, '0');
  return `${t}-${c}-${hlc.nodeId}` as HlcString;
}

export function isValidHlcString(raw: string): raw is HlcString {
  return HLC_STRING_REGEX.test(raw);
}

export function parseHlc(raw: string): Hlc {
  const match = HLC_STRING_REGEX.exec(raw);
  if (!match) {
    throw new InvalidHlcError(`Malformed HLC string "${raw}"`);
  }
  const wallMs = parseInt(match[1]!, 10);
  const counter = parseInt(match[2]!, 10);
  const nodeId = match[3]!;
  return createHlc(wallMs, counter, nodeId);
}

/**
 * Total deterministic ordering over HLCs. Matches lexicographic order of serializeHlc().
 */
export function compareHlc(a: Hlc | string, b: Hlc | string): -1 | 0 | 1 {
  const sa = typeof a === 'string' ? serializeHlc(parseHlc(a)) : serializeHlc(a);
  const sb = typeof b === 'string' ? serializeHlc(parseHlc(b)) : serializeHlc(b);
  if (sa < sb) {
    return -1;
  }
  if (sa > sb) {
    return 1;
  }
  return 0;
}

/**
 * Advances the local HLC for a local write event.
 * Guarantees strict monotonicity even when physicalNowMs <= last.wallMs (clock moving backwards).
 */
export function tickHlc(last: Hlc | null, physicalNowMs: number, nodeId: string): Hlc {
  const validNode = assertValidHlcNodeId(nodeId);
  if (
    !Number.isSafeInteger(physicalNowMs) ||
    physicalNowMs < 0 ||
    physicalNowMs > MAX_HLC_WALL_MS
  ) {
    throw new InvalidHlcError(`Invalid physical timestamp "${physicalNowMs}"`);
  }

  if (last === null) {
    return createHlc(physicalNowMs, 0, validNode);
  }

  if (physicalNowMs > last.wallMs) {
    return createHlc(physicalNowMs, 0, validNode);
  }

  const nextCounter = last.counter + 1;
  if (nextCounter > MAX_HLC_COUNTER) {
    throw new HlcCounterOverflowError(last.wallMs);
  }
  return createHlc(last.wallMs, nextCounter, validNode);
}

/**
 * Merges a remote HLC (e.g. server_hlc from sync response) into the local HLC state.
 * Enforces future clock-skew tolerance and guarantees output > local AND output > remote.
 */
export function receiveHlc(
  local: Hlc | null,
  remote: Hlc,
  physicalNowMs: number,
  nodeId: string,
  maxFutureSkewMs: number = MAX_HLC_FUTURE_SKEW_MS,
): Hlc {
  const validNode = assertValidHlcNodeId(nodeId);
  if (
    !Number.isSafeInteger(physicalNowMs) ||
    physicalNowMs < 0 ||
    physicalNowMs > MAX_HLC_WALL_MS
  ) {
    throw new InvalidHlcError(`Invalid physical timestamp "${physicalNowMs}"`);
  }

  if (!Number.isSafeInteger(maxFutureSkewMs) || maxFutureSkewMs < 0) {
    throw new InvalidHlcError(
      `Invalid maxFutureSkewMs "${maxFutureSkewMs}": expected integer >= 0`,
    );
  }

  const skewMs = remote.wallMs - physicalNowMs;
  if (skewMs > maxFutureSkewMs) {
    throw new HlcClockSkewError(skewMs, maxFutureSkewMs);
  }

  const localWall = local ? local.wallMs : -1;
  const localCounter = local ? local.counter : 0;

  let nextWall = physicalNowMs;
  if (localWall > nextWall) {
    nextWall = localWall;
  }
  if (remote.wallMs > nextWall) {
    nextWall = remote.wallMs;
  }

  let nextCounter = 0;
  if (nextWall === localWall && nextWall === remote.wallMs) {
    nextCounter = (localCounter > remote.counter ? localCounter : remote.counter) + 1;
  } else if (nextWall === localWall) {
    nextCounter = localCounter + 1;
  } else if (nextWall === remote.wallMs) {
    nextCounter = remote.counter + 1;
  }

  if (nextCounter > MAX_HLC_COUNTER) {
    throw new HlcCounterOverflowError(nextWall);
  }

  return createHlc(nextWall, nextCounter, validNode);
}
