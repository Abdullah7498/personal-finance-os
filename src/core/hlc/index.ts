export {
  HlcClockSkewError,
  HlcCounterOverflowError,
  InvalidHlcError,
  MAX_HLC_COUNTER,
  MAX_HLC_FUTURE_SKEW_MS,
  MAX_HLC_WALL_MS,
  SERVER_HLC_NODE_ID,
  assertValidHlcNodeId,
  compareHlc,
  createHlc,
  extractHlcNodeId,
  isValidHlcString,
  parseHlc,
  receiveHlc,
  serializeHlc,
  tickHlc,
} from './hlc';
export type { Hlc, HlcString } from './hlc';
