import {
  deriveSnapshotBudgetSummary,
  formatUtcDateToIso,
  shiftIsoDate,
  type LedgerSnapshot,
} from '@/data/localRuntime';

export interface FinanceAlert {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly route: '/plan' | '/reservations' | '/accounts';
}

export function nextPaymentDate(day: number, today: string): string {
  const [year, month, date] = today.split('-').map(Number);
  const inMonth = (offset: number) => {
    const last = new Date(year!, month! + offset, 0).getDate();
    return new Date(year!, month! - 1 + offset, Math.min(day, last));
  };
  const current = inMonth(0);
  return formatUtcDateToIso(date! > current.getDate() ? inMonth(1).getTime() : current.getTime());
}

export function deriveFinanceAlerts(
  snapshot: LedgerSnapshot,
  today = formatUtcDateToIso(Date.now()),
): FinanceAlert[] {
  const alerts: FinanceAlert[] = [];
  const soon = shiftIsoDate(today, 7);
  const budget = deriveSnapshotBudgetSummary(snapshot, today.slice(0, 7));
  if (budget.overallStatus && budget.overallStatus !== 'on_track') {
    alerts.push({
      id: 'budget-' + today.slice(0, 7),
      title:
        budget.overallStatus === 'over_budget'
          ? 'Monthly budget exceeded'
          : 'Monthly budget is nearly used',
      detail: 'Review your spending in Plan.',
      route: '/plan',
    });
  }
  for (const item of budget.categories) {
    if (item.status === 'on_track') continue;
    const name = snapshot.categoriesById.get(item.categoryId)?.name ?? 'Category';
    alerts.push({
      id: 'category-' + item.budgetItemId,
      title: name + (item.status === 'over_budget' ? ' is over budget' : ' is near its budget'),
      detail: 'Review this category budget.',
      route: '/plan',
    });
  }
  for (const goal of snapshot.savingsGoals) {
    if (goal.status === 'active' && goal.targetDate && goal.targetDate <= soon) {
      alerts.push({
        id: 'goal-' + goal.id,
        title: goal.name + (goal.targetDate < today ? ' is overdue' : ' is due soon'),
        detail: 'Review your savings goal.',
        route: '/plan',
      });
    }
  }
  for (const reservation of snapshot.reservations) {
    if (reservation.remindOn && reservation.remindOn <= soon) {
      alerts.push({
        id: 'reservation-' + reservation.id,
        title: 'Review ' + reservation.name,
        detail:
          reservation.remindOn < today
            ? 'Your reminder date has passed.'
            : 'Your reservation reminder is due soon.',
        route: '/reservations',
      });
    }
  }
  for (const account of snapshot.assetAccounts) {
    if (account.balance.totalBalance.amountMinor < 0n) {
      alerts.push({
        id: 'balance-' + account.account.id,
        title: account.account.name + ' has a negative balance',
        detail: 'Review the account balance.',
        route: '/accounts',
      });
    }
    const reserved = snapshot.reservations
      .filter((r) => r.accountId === account.account.id)
      .reduce((n, r) => n + r.amountMinor, 0n);
    if (reserved > 0n && account.balance.totalBalance.amountMinor < reserved) {
      alerts.push({
        id: 'reserved-balance-' + account.account.id,
        title: account.account.name + ' is below its reserved balance',
        detail: 'Review this account and its reservations.',
        route: '/reservations',
      });
    }
  }
  for (const account of snapshot.liabilityAccounts) {
    const day = account.account.paymentDueDay;
    if (!day || !account.creditCard || account.creditCard.amountOwed.amountMinor <= 0n) continue;
    const due = nextPaymentDate(day, today);
    if (due <= soon)
      alerts.push({
        id: 'payment-' + account.account.id + '-' + due,
        title: account.account.name + ' payment is due soon',
        detail: 'Payment date ' + due,
        route: '/accounts',
      });
  }
  return alerts;
}
