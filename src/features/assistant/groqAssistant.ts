import { fetch as expoFetch } from 'expo/fetch';
import {
  createSecureStoreStorage,
  getSupabaseClient,
  getSupabaseEnvConfig,
} from '@/services/auth/supabaseClient';
import { readAssistantStream } from './assistantStream';
import { parseMoneyInput } from '@/core/money';
import type { Uuid } from '@/core/ids';
import type { LedgerSnapshot } from '@/data/localRuntime';
import type { FinanceContextValue } from '@/features/finance/FinanceProvider';

const historyStorage = createSecureStoreStorage();
const historyKey = (ledgerId: string) => 'pfos.assistant.history.' + ledgerId;
let historyWrites = Promise.resolve();
function writeHistory(operation: () => Promise<void>) {
  const next = historyWrites.then(operation);
  historyWrites = next.catch(() => undefined);
  return next;
}
export type ChatMessage = { role: 'user' | 'assistant'; content: string };
export async function loadAssistantHistory(ledgerId: string): Promise<ChatMessage[]> {
  await historyWrites;
  const raw = await historyStorage.getItem(historyKey(ledgerId));
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter(
            (m): m is ChatMessage =>
              !!m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string',
          )
          .slice(-20)
      : [];
  } catch {
    return [];
  }
}
export function saveAssistantHistory(ledgerId: string, messages: readonly ChatMessage[]) {
  const value = JSON.stringify(messages.slice(-20));
  return writeHistory(() => historyStorage.setItem(historyKey(ledgerId), value));
}
export function clearAssistantHistory(ledgerId: string) {
  return writeHistory(() => historyStorage.removeItem(historyKey(ledgerId)));
}
export async function hasAssistantConsent(ledgerId: string) {
  return (await historyStorage.getItem('pfos.assistant.consent.' + ledgerId)) === '1';
}
export function saveAssistantConsent(ledgerId: string) {
  return historyStorage.setItem('pfos.assistant.consent.' + ledgerId, '1');
}

export type AssistantAction = {
  readonly type: 'expense' | 'budget' | 'goal' | 'reserve';
  readonly amount: string;
  readonly name: string;
  readonly account: number;
  readonly category: number;
};
export type AssistantReply = { readonly reply: string; readonly action: AssistantAction | null };

function contextFor(snapshot: LedgerSnapshot) {
  const currency = snapshot.ledger.reportingCurrency;
  return {
    currency,
    accounts: snapshot.accounts.map((a, index) => ({
      index,
      name: a.account.name,
      currency: a.account.currency,
      balanceMinor: a.balance.totalBalance.amountMinor.toString(),
      reservedMinor: snapshot.reservations
        .filter((r) => r.accountId === a.account.id)
        .reduce((n, r) => n + r.amountMinor, 0n)
        .toString(),
    })),
    categories: snapshot.categories.map((c, index) => ({ index, name: c.name, kind: c.kind })),
    month: snapshot.currentMonthKey,
    incomeMinor: snapshot.thisMonthCashFlow.totalIncome.amountMinor.toString(),
    expenseMinor: snapshot.thisMonthCashFlow.totalExpense.amountMinor.toString(),
    budgetMinor: snapshot.monthlyBudget?.overallLimitMinor?.toString() ?? null,
    goals: snapshot.savingsGoals.map((g) => ({
      name: g.name,
      targetMinor: g.targetAmountMinor.toString(),
      currency: g.currency,
      date: g.targetDate,
    })),
    reservations: snapshot.reservations.map((r) => ({
      name: r.name,
      account: snapshot.accounts.findIndex((a) => a.account.id === r.accountId),
      amountMinor: r.amountMinor.toString(),
    })),
  };
}

export function parseAssistantReply(raw: string): AssistantReply {
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || !('reply' in data) || typeof data.reply !== 'string')
    throw new Error('The assistant returned an invalid response.');
  let action: AssistantAction | null = null;
  if ('action' in data && data.action !== null && data.action !== undefined) {
    const a = data.action as Record<string, unknown>;
    if (
      typeof a !== 'object' ||
      !['expense', 'budget', 'goal', 'reserve'].includes(String(a.type)) ||
      typeof a.amount !== 'string' ||
      !/^\d+(\.\d{1,3})?$/.test(a.amount) ||
      typeof a.name !== 'string' ||
      a.name.length > 60 ||
      !Number.isInteger(a.account) ||
      !Number.isInteger(a.category)
    ) {
      throw new Error('The assistant proposed an invalid action. Please try again.');
    }
    action = a as AssistantAction;
  }
  return { reply: data.reply.slice(0, 4000), action };
}

export async function askGroq(
  snapshot: LedgerSnapshot,
  messages: readonly ChatMessage[],
  onPartial?: (text: string) => void,
): Promise<AssistantReply> {
  const client = getSupabaseClient();
  const env = getSupabaseEnvConfig();
  if (!client || !env) throw new Error('Cloud assistant is not configured.');
  const { data } = await client.auth.getSession();
  if (!data.session) throw new Error('Sign in to your app account to use the assistant.');
  const response = await expoFetch(env.url + '/functions/v1/finance-assistant', {
    method: 'POST',
    headers: {
      apikey: env.key,
      Authorization: 'Bearer ' + data.session.access_token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      context: contextFor(snapshot),
      messages: messages.slice(-12),
      stream: true,
    }),
  });
  if (response.status === 429) throw new Error('Assistant usage limit reached. Try again later.');
  if (!response.ok)
    throw new Error('Assistant unavailable. Check your sign-in and try again later.');
  if (response.headers.get('content-type')?.includes('text/event-stream') && response.body) {
    return parseAssistantReply(
      await readAssistantStream(response.body, onPartial ?? (() => undefined)),
    );
  }
  // Older deployed functions return a complete JSON response.
  const result = (await response.json()) as { content?: string };
  if (typeof result.content !== 'string')
    throw new Error('The assistant returned an empty response.');
  return parseAssistantReply(result.content);
}

export function applyAssistantAction(
  action: AssistantAction,
  snapshot: LedgerSnapshot,
  finance: FinanceContextValue,
): void {
  const currency = snapshot.ledger.reportingCurrency;
  const amount = parseMoneyInput(action.amount, currency).amountMinor;
  if (amount <= 0n) throw new Error('Amount must be positive.');
  const name = action.name.trim();
  if (!name) throw new Error('A name is required.');
  if (action.type === 'budget') {
    finance.setMonthlyOverallBudget(amount);
    return;
  }
  if (action.type === 'goal') {
    finance.createSavingsGoal({ name, targetAmountMinor: amount, currency });
    return;
  }
  const account = snapshot.accounts[action.account];
  if (!account || account.account.currency !== currency)
    throw new Error('Choose an account in the ledger currency.');
  if (action.type === 'reserve') {
    finance.createReservation({ accountId: account.account.id as Uuid, name, amountMinor: amount });
    return;
  }
  const category = snapshot.categories[action.category];
  if (!category || category.kind !== 'expense') throw new Error('Choose an expense category.');
  const date = new Date();
  const localDate = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
  finance.createCategorizedTransaction({
    type: 'expense',
    accountId: account.account.id,
    categoryId: category.id,
    amountMinorPositive: amount,
    localDate,
    description: name,
  });
}
