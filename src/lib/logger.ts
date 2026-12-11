/**
 * Local PII-scrubbing diagnostic logger (security-model.md §4.3 / ADR-0017).
 * Zero third-party analytics, zero Sentry/Crashlytics.
 * Never logs amounts, descriptions, notes, OCR text, emails, tokens, or DB keys.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'amount',
  'amount_minor',
  'amountminor',
  'reporting_amount_minor',
  'reportingamountminor',
  'balance',
  'balance_minor',
  'description',
  'notes',
  'note',
  'memo',
  'ocr_text',
  'ocrtext',
  'email',
  'password',
  'passphrase',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'id_token',
  'idtoken',
  'code',
  'code_verifier',
  'token',
  'authorization',
  'key',
  'db_key',
  'pragma',
  'secret',
]);

const SENSITIVE_STRING_PATTERNS: readonly RegExp[] = [
  /PRAGMA\s+key\s*=\s*[^;\s]+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

export function scrubString(input: string): string {
  let result = input;
  for (const pattern of SENSITIVE_STRING_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

export function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return '[TRUNCATED]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'bigint') {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, depth + 1));
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
    };
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = REDACTED;
      } else {
        out[k] = scrubValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface LogEntry {
  readonly at: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly event: string;
  readonly meta?: Record<string, unknown>;
}

const MAX_RING_ENTRIES = 500;
const ringBuffer: LogEntry[] = [];

export function getLocalLogs(): readonly LogEntry[] {
  return [...ringBuffer];
}

export function clearLocalLogs(): void {
  ringBuffer.length = 0;
}

export function logEvent(
  level: LogLevel,
  scope: string,
  event: string,
  meta?: Record<string, unknown>,
): LogEntry {
  const scrubbedMeta = meta ? (scrubValue(meta) as Record<string, unknown>) : undefined;
  const entry: LogEntry = {
    at: new Date().toISOString(),
    level,
    scope,
    event: scrubString(event),
    ...(scrubbedMeta ? { meta: scrubbedMeta } : {}),
  };

  ringBuffer.push(entry);
  if (ringBuffer.length > MAX_RING_ENTRIES) {
    ringBuffer.shift();
  }

  return entry;
}

export const logger = {
  debug: (scope: string, event: string, meta?: Record<string, unknown>) =>
    logEvent('debug', scope, event, meta),
  info: (scope: string, event: string, meta?: Record<string, unknown>) =>
    logEvent('info', scope, event, meta),
  warn: (scope: string, event: string, meta?: Record<string, unknown>) =>
    logEvent('warn', scope, event, meta),
  error: (scope: string, event: string, meta?: Record<string, unknown>) =>
    logEvent('error', scope, event, meta),
} as const;
