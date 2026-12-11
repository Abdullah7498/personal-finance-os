import { clearLocalLogs, getLocalLogs, logger, scrubString, scrubValue } from '@/lib/logger';

describe('local PII-scrubbing logger', () => {
  beforeEach(() => {
    clearLocalLogs();
  });

  it('redacts sensitive financial and credential keys', () => {
    const entry = logger.info('sync', 'push_completed', {
      entity: 'transaction',
      count: 3,
      amount_minor: -125000,
      description: 'Imtiaz Super Market',
      notes: 'Family groceries',
      access_token: 'eyJhbGciOiJIUzI1NiJ9.secret',
      email: 'user@example.com',
      db_key: 'deadbeef',
    });

    expect(entry.meta).toEqual({
      entity: 'transaction',
      count: 3,
      amount_minor: '[REDACTED]',
      description: '[REDACTED]',
      notes: '[REDACTED]',
      access_token: '[REDACTED]',
      email: '[REDACTED]',
      db_key: '[REDACTED]',
    });
  });

  it('redacts emails, Bearer tokens, and PRAGMA keys inside freeform strings', () => {
    const raw = "PRAGMA key = 'secret123'; Bearer abc.def.ghi sent by user@example.com";
    const scrubbed = scrubString(raw);

    expect(scrubbed).not.toContain('secret123');
    expect(scrubbed).not.toContain('abc.def.ghi');
    expect(scrubbed).not.toContain('user@example.com');
  });

  it('redacts bigint values unconditionally', () => {
    expect(scrubValue({ total: 500000n })).toEqual({ total: '[REDACTED]' });
  });

  it('caps the local ring buffer at 500 entries', () => {
    for (let i = 0; i < 520; i += 1) {
      logger.debug('test', `evt_${i}`);
    }
    const logs = getLocalLogs();
    expect(logs).toHaveLength(500);
    expect(logs[0]?.event).toBe('evt_20');
    expect(logs[499]?.event).toBe('evt_519');
  });
});
