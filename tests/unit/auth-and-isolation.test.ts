import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertUuid } from '@/core/ids';
import { openLocalFinanceRuntime, type OpenLocalFinanceRuntimeOptions } from '@/data/localRuntime';
import {
  completeOAuthCallback,
  createSecureStoreStorage,
  fetchAuthProviderCapabilities,
  signInWithEmail,
  signOutPreservingLocalData,
  signUpWithEmail,
} from '@/services/auth';
import { claimLocalLedgerIntoRuntime, inspectUnclaimedLocalLedger } from '@/sync/claimLocalLedger';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

function makeInMemorySecureStore() {
  const map = new Map<string, string>();
  return {
    map,
    async getItemAsync(key: string) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      map.set(key, value);
    },
    async deleteItemAsync(key: string) {
      map.delete(key);
    },
  };
}

function makeTempDbInfra() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m5b-isolation-'));
  const keyRegistry = new Map<string, string>();
  const keyStore = new InMemorySecureKeyStore();
  const baseOptions: Omit<OpenLocalFinanceRuntimeOptions, 'identity'> = {
    driverFactory: (dbFileName) =>
      new NodeSqliteTestDriver(dbFileName, {
        baseDir: dir,
        simulateSqlCipher: true,
        keyRegistry,
      }),
    keyStore,
    fileInspector: new FsDatabaseFileInspector(dir),
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
    requireSqlCipher: true,
  };
  return { dir, baseOptions, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('M5-B Auth storage, capabilities, multi-user SQLCipher isolation & local claim', () => {
  it('exchanges a verification code and reports expired or missing codes', async () => {
    const exchangeCodeForSession = jest.fn(async () => ({
      data: { session: null, user: null },
      error: { message: 'Code expired' },
    }));
    const client = { auth: { exchangeCodeForSession } } as never;
    const missing = await completeOAuthCallback('pfos://auth/callback', client);
    expect(missing.ok).toBe(false);
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
    const expired = await completeOAuthCallback('pfos://auth/callback?code=test-code', client);
    expect(exchangeCodeForSession).toHaveBeenCalledWith('test-code');
    expect(expired).toEqual({ ok: false, errorMessage: 'Code expired' });
  });

  it('chunks large sessions in SecureStore and cleans tail chunks on shrink', async () => {
    const store = makeInMemorySecureStore();
    const adapter = createSecureStoreStorage(store);

    const bigSession = JSON.stringify({ access_token: 'x'.repeat(4200) });
    await adapter.setItem('pfos.auth.session', bigSession);
    expect(store.map.get('pfos.auth.session.__chunks')).toBe('3');
    expect(await adapter.getItem('pfos.auth.session')).toBe(bigSession);

    await adapter.setItem('pfos.auth.session', '{"small":true}');
    expect(store.map.has('pfos.auth.session.__chunks')).toBe(false);
    expect(store.map.has('pfos.auth.session.0')).toBe(false);
    expect(await adapter.getItem('pfos.auth.session')).toBe('{"small":true}');

    await adapter.removeItem('pfos.auth.session');
    expect(await adapter.getItem('pfos.auth.session')).toBeNull();
  });

  it('detects dynamic Google OAuth availability and falls back safely offline', async () => {
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://omrmdsabjhrtoqehiofi.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'anon-key-test';

    const disabledCaps = await fetchAuthProviderCapabilities(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            external: { google: false, email: true },
            mailer_autoconfirm: false,
          }),
        }) as unknown as Response,
    );
    expect(disabledCaps).toEqual({
      googleEnabled: false,
      emailEnabled: true,
      mailerAutoconfirm: false,
    });

    const offlineCaps = await fetchAuthProviderCapabilities(async () => {
      throw new Error('Network request failed');
    });
    expect(offlineCaps.googleEnabled).toBe(false);
    expect(offlineCaps.emailEnabled).toBe(true);
  });

  it('handles email confirmation requirement on signUp and offline error on signIn', async () => {
    const mockClient = {
      auth: {
        async signUp() {
          return {
            data: { user: { id: '11111111-1111-7111-8111-111111111111' }, session: null },
            error: null,
          };
        },
        async signInWithPassword() {
          throw new Error('offline');
        },
        async signOut() {
          return { error: null };
        },
      },
    } as never;

    const signUpRes = await signUpWithEmail(
      'user@example.com',
      'Password123!',
      'Abdullah',
      mockClient,
    );
    expect(signUpRes.ok).toBe(true);
    expect(signUpRes.needsEmailConfirmation).toBe(true);

    const signInRes = await signInWithEmail('user@example.com', 'Password123!', mockClient);
    expect(signInRes.ok).toBe(false);
    expect(signInRes.errorMessage).toContain('continue offline');
  });

  it('isolates User A, User B, and local-only SQLCipher databases and supports claiming local ledger', async () => {
    const { dir, baseOptions, cleanup } = makeTempDbInfra();
    try {
      const userA = assertUuid('11111111-1111-7111-8111-111111111111');
      const userB = assertUuid('22222222-2222-7222-8222-222222222222');

      // 1. User creates offline data in pfos_local.db
      const localRt = await openLocalFinanceRuntime({
        ...baseOptions,
        identity: { mode: 'local' },
      });
      const cashAcc = localRt.createAccountWithOpeningBalance({
        name: 'Offline Cash',
        kind: 'cash',
        currency: 'PKR',
        openingBalanceMinor: 50000n,
      });
      const bankAcc = localRt.createAccountWithOpeningBalance({
        name: 'Offline Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 100000n,
      });
      const expenseCat = localRt.getSnapshot().categories.find((c) => c.kind === 'expense');
      expect(expenseCat).toBeDefined();
      localRt.createCategorizedTransaction({
        type: 'expense',
        accountId: cashAcc.id,
        categoryId: expenseCat!.id,
        amountMinorPositive: 25000n,
        localDate: '2026-12-12',
        description: 'Split Grocery',
        splitLegs: [
          { accountId: cashAcc.id, amountMinorPositive: 15000n },
          { accountId: bankAcc.id, amountMinorPositive: 10000n },
        ],
      });
      const localLedgerId = localRt.getSnapshot().ledger.id;
      localRt.close();

      const summary = await inspectUnclaimedLocalLedger(baseOptions);
      expect(summary.hasUnclaimedData).toBe(true);
      expect(summary.accountCount).toBe(3);
      expect(summary.transactionCount).toBe(3); // 2 opening balances + 1 split expense

      // 2. Sign in as User A -> isolated DB & claim local ledger into User A
      const userARt = await openLocalFinanceRuntime({
        ...baseOptions,
        identity: { mode: 'user', userId: userA },
      });
      // Signed-in databases wait for cloud sync before creating a default wallet.
      expect(userARt.getSnapshot().accounts).toHaveLength(0);

      await claimLocalLedgerIntoRuntime({
        localRuntimeOptions: baseOptions,
        targetRuntime: userARt,
      });
      expect(userARt.getSnapshot().ledger.id).toBe(localLedgerId);
      expect(userARt.getSnapshot().accounts).toHaveLength(3);
      expect(userARt.getSnapshot().transactions).toHaveLength(3);
      expect(userARt.outboxRepo.countPending()).toBeGreaterThanOrEqual(5);
      userARt.close();

      // 3. Sign in as User B -> completely isolated DB, zero leakage from User A or local
      const userBRt = await openLocalFinanceRuntime({
        ...baseOptions,
        identity: { mode: 'user', userId: userB },
      });
      expect(userBRt.getSnapshot().accounts).toHaveLength(0);
      expect(userBRt.getSnapshot().transactions).toHaveLength(0);
      userBRt.close();

      expect(fs.existsSync(path.join(dir, 'pfos_local.db'))).toBe(true);
      const dbFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.db'));
      expect(dbFiles.length).toBe(3);

      // 4. Sign out preserves local DB files
      await signOutPreservingLocalData(null);
      expect(fs.existsSync(path.join(dir, 'pfos_local.db'))).toBe(true);
    } finally {
      cleanup();
    }
  });
});
