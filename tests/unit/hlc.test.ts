import {
  HlcClockSkewError,
  HlcCounterOverflowError,
  InvalidHlcError,
  MAX_HLC_COUNTER,
  MAX_HLC_FUTURE_SKEW_MS,
  SERVER_HLC_NODE_ID,
  compareHlc,
  createHlc,
  extractHlcNodeId,
  isValidHlcString,
  parseHlc,
  receiveHlc,
  serializeHlc,
  tickHlc,
} from '@/core/hlc';

describe('Hybrid Logical Clock (M2.4)', () => {
  const nodeA = '8f00b2c6d1e4f557';
  const nodeB = 'a1b2c3d4e5f60718';

  it('serializes and parses canonical HLC strings with lexicographic ordering', () => {
    const h = createHlc(1_765_428_710_123, 42, nodeA);
    const wire = serializeHlc(h);
    expect(wire).toBe('001765428710123-00042-8f00b2c6d1e4f557');
    expect(isValidHlcString(wire)).toBe(true);
    expect(parseHlc(wire)).toEqual(h);
    expect(extractHlcNodeId('0193b1a2-7c4e-7a10-8f00-b2c6d1e4f557')).toBe(nodeA);
  });

  it('preserves strict monotonicity when physical clock stays equal or moves backwards', () => {
    const t0 = tickHlc(null, 1_700_000_000_000, nodeA);
    expect(t0).toEqual(createHlc(1_700_000_000_000, 0, nodeA));

    // Equal physical timestamp -> counter increments
    const t1 = tickHlc(t0, 1_700_000_000_000, nodeA);
    expect(t1).toEqual(createHlc(1_700_000_000_000, 1, nodeA));

    // Physical clock jumps backwards by 1 hour -> keeps wallMs, increments counter
    const t2 = tickHlc(t1, 1_699_996_400_000, nodeA);
    expect(t2).toEqual(createHlc(1_700_000_000_000, 2, nodeA));

    // Physical clock catches up and advances -> resets counter to 0
    const t3 = tickHlc(t2, 1_700_000_000_500, nodeA);
    expect(t3).toEqual(createHlc(1_700_000_000_500, 0, nodeA));

    expect(compareHlc(t0, t1)).toBe(-1);
    expect(compareHlc(t1, t2)).toBe(-1);
    expect(compareHlc(t2, t3)).toBe(-1);
  });

  it('merges remote HLCs accurately across all clock-skew cases', () => {
    const local = createHlc(1_000_000, 5, nodeA);

    // Case 1: remote is ahead within tolerance -> adopt remote wallMs, counter = remote + 1
    const remoteAhead = createHlc(1_050_000, 3, nodeB);
    const merged1 = receiveHlc(local, remoteAhead, 1_000_000, nodeA);
    expect(merged1).toEqual(createHlc(1_050_000, 4, nodeA));
    expect(compareHlc(merged1, local)).toBe(1);
    expect(compareHlc(merged1, remoteAhead)).toBe(1);

    // Case 2: equal wallMs -> counter = max(local, remote) + 1
    const remoteEqual = createHlc(1_000_000, 9, nodeB);
    const merged2 = receiveHlc(local, remoteEqual, 999_000, nodeA);
    expect(merged2).toEqual(createHlc(1_000_000, 10, nodeA));

    // Case 3: local is ahead of both remote and physical now -> counter = local + 1
    const remoteBehind = createHlc(900_000, 50, nodeB);
    const merged3 = receiveHlc(local, remoteBehind, 950_000, nodeA);
    expect(merged3).toEqual(createHlc(1_000_000, 6, nodeA));

    // Case 4: physical now is strictly ahead of both -> counter resets to 0
    const merged4 = receiveHlc(local, remoteBehind, 1_100_000, nodeA);
    expect(merged4).toEqual(createHlc(1_100_000, 0, nodeA));
  });

  it('rejects excessive future clock skew (PF206 parity) and counter overflow', () => {
    const local = createHlc(1_000_000, 0, nodeA);
    const farFuture = createHlc(1_000_000 + MAX_HLC_FUTURE_SKEW_MS + 1, 0, nodeB);
    expect(() => receiveHlc(local, farFuture, 1_000_000, nodeA)).toThrow(HlcClockSkewError);

    const maxed = createHlc(1_000_000, MAX_HLC_COUNTER, nodeA);
    expect(() => tickHlc(maxed, 1_000_000, nodeA)).toThrow(HlcCounterOverflowError);
  });

  it('rejects malformed HLC strings, unhyphenated device IDs, and invalid skew bounds', () => {
    expect(isValidHlcString('not-an-hlc')).toBe(false);
    expect(() => parseHlc('123-0-abc')).toThrow(InvalidHlcError);
    expect(() => createHlc(-1, 0, SERVER_HLC_NODE_ID)).toThrow(InvalidHlcError);
    expect(() => createHlc(0, 0, 'short')).toThrow(InvalidHlcError);
    expect(() => extractHlcNodeId('a'.repeat(32))).toThrow(InvalidHlcError);
    expect(() => receiveHlc(null, createHlc(1_000, 0, nodeB), 1_000, nodeA, -1)).toThrow(
      InvalidHlcError,
    );
  });
});
