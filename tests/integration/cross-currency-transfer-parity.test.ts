import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { convertMoney, createFxRate, createIdentityFxRate } from '@/core/currency';
import { defaultSecureRandomBytes, deterministicCategoryId, uuidv7 } from '@/core/ids';
import { createMoney } from '@/core/money';
import { TransactionInvariantError } from '@/domain/transactions';
import { openEncryptedDatabase } from '@/data/db';
import {
  AccountRepository,
  CategoryRepository,
  LedgerRepository,
  OutboxRepository,
  TransactionRepository,
  createRepositoryContext,
} from '@/data/repositories';

import {
  CROSS_CURRENCY_TRANSFER_VECTORS,
  HALF_EVEN_PARITY_VECTORS,
} from '../fixtures/crossCurrencyTransferVectors';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

describe('M4-A Cross-currency transfer & banker rounding parity (TypeScript + SQLite)', () => {
  let tmpDir: string;
  let keyStore: InMemorySecureKeyStore;
  let fileInspector: FsDatabaseFileInspector;
  let keyRegistry: Map<string, string>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m4a-fx-'));
    keyStore = new InMemorySecureKeyStore();
    fileInspector = new FsDatabaseFileInspector(tmpDir);
    keyRegistry = new Map<string, string>();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('matches all shared banker rounding (half-even) parity vectors in TypeScript', () => {
    for (const v of HALF_EVEN_PARITY_VECTORS) {
      const rate = createFxRate({
        base: v.lineCurrency,
        quote: v.reportingCurrency,
        rate: v.fxRate,
        source: v.lineCurrency === v.reportingCurrency ? 'identity' : 'provider_open_er_api',
        date: '2026-12-11',
      });
      const converted = convertMoney(createMoney(v.amountMinor, v.lineCurrency), rate, 'half_even');
      expect(converted.amountMinor).toBe(v.expectedReportingMinor);
      expect(converted.currency).toBe(v.reportingCurrency);
    }
  });

  it('persists PKR -> USD, USD -> PKR, and USD -> EUR transfers identically in TS + SQLite and excludes them from cash flow', async () => {
    const handle = await openEncryptedDatabase({
      identity: { mode: 'local' },
      driverFactory: (dbFileName) =>
        new NodeSqliteTestDriver(dbFileName, {
          baseDir: tmpDir,
          simulateSqlCipher: true,
          keyRegistry,
        }),
      keyStore,
      fileInspector,
      randomBytes: defaultSecureRandomBytes,
    });

    const ctx = createRepositoryContext({ driver: handle.driver, actorUserId: 'local' });
    const outbox = new OutboxRepository(ctx);
    const ledger = new LedgerRepository(ctx, outbox).bootstrapPersonalLedger({
      reportingCurrency: 'PKR',
    });
    const categories = new CategoryRepository(ctx, outbox);
    categories.seedDefaults(ledger.id);
    const accounts = new AccountRepository(ctx, outbox);
    const txs = new TransactionRepository(ctx, { accounts, categories, outbox });

    const pkrAcc = accounts.create({
      ledgerId: ledger.id,
      name: 'PKR Bank',
      kind: 'bank',
      currency: 'PKR',
    });
    const usdAcc = accounts.create({
      ledgerId: ledger.id,
      name: 'USD Wallet',
      kind: 'savings',
      currency: 'USD',
    });
    const eurAcc = accounts.create({
      ledgerId: ledger.id,
      name: 'EUR Wallet',
      kind: 'savings',
      currency: 'EUR',
    });
    const accByCurrency = { PKR: pkrAcc.id, USD: usdAcc.id, EUR: eurAcc.id } as const;

    for (const vec of CROSS_CURRENCY_TRANSFER_VECTORS) {
      const outFx =
        vec.outFxSource === 'identity'
          ? createIdentityFxRate(vec.outCurrency, vec.rateDate)
          : createFxRate({
              base: vec.outCurrency,
              quote: vec.reportingCurrency,
              rate: vec.outFxRate,
              source: vec.outFxSource,
              date: vec.rateDate,
            });
      const inFx =
        vec.inFxSource === 'identity'
          ? createIdentityFxRate(vec.inCurrency, vec.rateDate)
          : createFxRate({
              base: vec.inCurrency,
              quote: vec.reportingCurrency,
              rate: vec.inFxRate,
              source: vec.inFxSource,
              date: vec.rateDate,
            });

      const stored = txs.createTransfer({
        ledgerId: ledger.id,
        occurredAt: '2026-12-11T10:00:00.000Z',
        localDate: vec.rateDate,
        timezone: 'Asia/Karachi',
        fromAccountId: accByCurrency[vec.outCurrency as keyof typeof accByCurrency],
        toAccountId: accByCurrency[vec.inCurrency as keyof typeof accByCurrency],
        outAmount: createMoney(vec.outAmountMinor, vec.outCurrency),
        inAmount: createMoney(vec.inAmountMinor, vec.inCurrency),
        outFxRate: outFx,
        inFxRate: inFx,
        description: vec.name,
      });

      const outLine = stored.aggregate.lines.find((l) => l.role === 'transfer_out')!;
      const inLine = stored.aggregate.lines.find((l) => l.role === 'transfer_in')!;
      expect(outLine.reportingAmountMinor).toBe(vec.expectedOutReportingMinor);
      expect(inLine.reportingAmountMinor).toBe(vec.expectedInReportingMinor);
      expect(outLine.fxRateSource).toBe(vec.outFxSource);
      expect(inLine.fxRateSource).toBe(vec.inFxSource);
    }

    // All 3 cross-currency transfers are excluded from income/expense cash flow
    const cf = txs.deriveCashFlow(ledger.id, 'PKR');
    expect(cf.totalIncome.amountMinor).toBe(0n);
    expect(cf.totalExpense.amountMinor).toBe(0n);
    expect(cf.excludedTransferCount).toBe(3);

    // Negative parity checks:
    // 1. implied_transfer is forbidden on non-transfer (expense) in TypeScript
    const groceriesId = deterministicCategoryId(ledger.id, 'expense.groceries');
    expect(() =>
      txs.createCategorized({
        ledgerId: ledger.id,
        type: 'expense',
        occurredAt: '2026-12-11T11:00:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        accountId: usdAcc.id,
        fxRate: createFxRate({
          base: 'USD',
          quote: 'PKR',
          rate: '279.5',
          source: 'implied_transfer',
          date: '2026-12-11',
        }),
        lines: [{ categoryId: groceriesId, amountMinor: -10_00n }],
      }),
    ).toThrow(TransactionInvariantError);

    // 2. implied_transfer is forbidden on same-currency transfer (USD -> USD)
    const usdAcc2 = accounts.create({
      ledgerId: ledger.id,
      name: 'USD Checking',
      kind: 'bank',
      currency: 'USD',
    });
    expect(() =>
      txs.createTransfer({
        ledgerId: ledger.id,
        occurredAt: '2026-12-11T11:05:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        fromAccountId: usdAcc.id,
        toAccountId: usdAcc2.id,
        outAmount: createMoney(50_00n, 'USD'),
        inAmount: createMoney(50_00n, 'USD'),
        outFxRate: createFxRate({
          base: 'USD',
          quote: 'PKR',
          rate: '279.5',
          source: 'provider_open_er_api',
          date: '2026-12-11',
        }),
        inFxRate: createFxRate({
          base: 'USD',
          quote: 'PKR',
          rate: '279.5',
          source: 'implied_transfer',
          date: '2026-12-11',
        }),
      }),
    ).toThrow(TransactionInvariantError);

    // 3. implied_transfer on PKR -> PKR (reporting currency) violates identity bi-conditional
    expect(() =>
      createFxRate({
        base: 'PKR',
        quote: 'PKR',
        rate: '1',
        source: 'implied_transfer',
        date: '2026-12-11',
      }),
    ).toThrow(/identity/i);

    // 4. Raw SQLite trigger blocks implied_transfer on an expense row even if TS is bypassed!
    const rawTxId = uuidv7();
    const now = Date.now();
    handle.driver.run(
      `INSERT INTO transactions (id, ledger_id, type, status, occurred_at, local_date, timezone, created_at, updated_at, origin_device_id)
       VALUES (?, ?, 'expense', 'cleared', ?, '2026-12-11', 'Asia/Karachi', ?, ?, ?);`,
      [rawTxId, ledger.id, now, now, now, ctx.deviceId],
    );
    expect(() =>
      handle.driver.run(
        `INSERT INTO transaction_lines (id, ledger_id, transaction_id, position, role, account_id, category_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor)
         VALUES (?, ?, ?, 0, 'primary', ?, ?, -1000, 'USD', 'PKR', '279.5', 'implied_transfer', '2026-12-11', -279500);`,
        [uuidv7(), ledger.id, rawTxId, usdAcc.id, groceriesId],
      ),
    ).toThrow(/implied_transfer/i);

    // 5. Reporting-currency line with non-identity source & non-1 rate is rejected in BOTH TS and SQLite!
    expect(() =>
      createFxRate({
        base: 'PKR',
        quote: 'PKR',
        rate: '2',
        source: 'manual',
        date: '2026-12-11',
      }),
    ).toThrow(/identity/i);

    expect(() =>
      handle.driver.run(
        `INSERT INTO transaction_lines (id, ledger_id, transaction_id, position, role, account_id, category_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor)
         VALUES (?, ?, ?, 0, 'primary', ?, ?, -1000, 'PKR', 'PKR', '2', 'manual', '2026-12-11', -2000);`,
        [uuidv7(), ledger.id, rawTxId, pkrAcc.id, groceriesId],
      ),
    ).toThrow(/identity/i);

    handle.close();
  });
});
