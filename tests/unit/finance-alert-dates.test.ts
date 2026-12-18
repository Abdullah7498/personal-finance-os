import { nextPaymentDate } from '@/features/alerts/financeAlerts';

describe('payment reminder dates', () => {
  it('uses this month until the due day passes', () => {
    expect(nextPaymentDate(20, '2026-12-15')).toBe('2026-12-20');
    expect(nextPaymentDate(20, '2026-12-20')).toBe('2026-12-20');
    expect(nextPaymentDate(20, '2026-12-21')).toBe('2027-01-20');
  });

  it('uses the last day of shorter months', () => {
    expect(nextPaymentDate(31, '2027-02-25')).toBe('2027-02-28');
    expect(nextPaymentDate(31, '2027-03-01')).toBe('2027-03-31');
  });
});
