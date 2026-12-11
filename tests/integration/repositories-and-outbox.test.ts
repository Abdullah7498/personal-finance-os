import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFxRate, createIdentityFxRate } from '@/core/currency';
import { defaultSecureRandomBytes, deterministicCategoryId, uuidv7 } from '@/core/ids';
import { createMoney } from '@/core/money';
import { TransactionInvariantError } from '@/domain/transactions';
import { ForeignKeyViolationError, openEncryptedDatabase } from '@/data/db';
import {
  AccountRepository,
  CategoryRepository,
  LedgerRepository,
  OutboxRepository,
  TransactionRepository,
  canonicalJsonStringify,
  computeOutboxBackoffMs,
  createRepositoryContext,
} from '@/data/repositories';

import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

describe('M3.3 & M3.4: Repositories, atomic transactions, outbox chaining & restart persistence', () => {
  let tmpDir: string;
  let keyStore: InMemorySecureKeyStore;
  let fileInspector: FsDatabaseFileInspector;
  let keyRegistry: Map<string, string>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m3-repo-'));
    keyStore = new InMemorySecureKeyStore();
    fileInspector = new FsDatabaseFileInspector(tmpDir);
    keyRegistry = new Map<string, string>();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const openLocal = (nowMs = () => 1_765_428_710_000) =>
    openEncryptedDatabase({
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
      nowMs,
    });

  it('supports local-only workflows, M2 financial invariants, derived balances, and transfer exclusion', async () => {
    let clock = 1_765_428_710_000;
    const nextClock = () => {
      clock += 10;
      return clock;
    };

    const handle = await openLocal(nextClock);
    const ctx = createRepositoryContext({
      driver: handle.driver,
      actorUserId: 'local',
      nowMs: nextClock,
    });
    const outbox = new OutboxRepository(ctx);
    const ledgers = new LedgerRepository(ctx, outbox);
    const accounts = new AccountRepository(ctx, outbox);
    const categories = new CategoryRepository(ctx, outbox);
    const transactions = new TransactionRepository(ctx, { accounts, categories, outbox });

    const ledger = ledgers.bootstrapPersonalLedger();
    expect(ledger.reportingCurrency).toBe('PKR');

    // Deterministic default categories seeded once with is_unmodified_seed = 1
    const seeded = categories.seedDefaults(ledger.id);
    expect(seeded.length).toBeGreaterThanOrEqual(10);
    const salaryCatId = deterministicCategoryId(ledger.id, 'income.salary');
    const groceriesCatId = deterministicCategoryId(ledger.id, 'expense.groceries');
    expect(categories.getById(ledger.id, groceriesCatId)?.isUnmodifiedSeed).toBe(true);

    // Editing a default category clears is_unmodified_seed
    const renamedCat = categories.update(ledger.id, groceriesCatId, { name: 'Supermarket' });
    expect(renamedCat.isUnmodifiedSeed).toBe(false);

    const bank = accounts.create({
      ledgerId: ledger.id,
      name: 'Meezan Bank',
      kind: 'bank',
      currency: 'PKR',
    });
    const wallet = accounts.create({
      ledgerId: ledger.id,
      name: 'JazzCash',
      kind: 'mobile_wallet',
      currency: 'PKR',
    });
    const usdSavings = accounts.create({
      ledgerId: ledger.id,
      name: 'USD Savings',
      kind: 'savings',
      currency: 'USD',
    });

    const pkrFx = createIdentityFxRate('PKR', '2026-12-11');
    const usdToPkr = createFxRate({
      base: 'USD',
      quote: 'PKR',
      rate: '279.50',
      source: 'provider_open_er_api',
      date: '2026-12-11',
    });

    // Opening balance + Salary + Split Expense + Refund + Transfer + USD Expense
    transactions.createUncategorized({
      ledgerId: ledger.id,
      type: 'opening_balance',
      occurredAt: '2026-12-01T00:00:00.000Z',
      localDate: '2026-12-01',
      timezone: 'Asia/Karachi',
      accountId: bank.id,
      amount: createMoney(100_000_00n, 'PKR'),
      fxRate: pkrFx,
    });

    transactions.createCategorized({
      ledgerId: ledger.id,
      type: 'income',
      occurredAt: '2026-12-02T09:00:00.000Z',
      localDate: '2026-12-02',
      timezone: 'Asia/Karachi',
      accountId: bank.id,
      fxRate: pkrFx,
      lines: [{ categoryId: salaryCatId, amountMinor: 200_000_00n }],
    });

    transactions.createCategorized({
      ledgerId: ledger.id,
      type: 'expense',
      occurredAt: '2026-12-03T12:00:00.000Z',
      localDate: '2026-12-03',
      timezone: 'Asia/Karachi',
      accountId: bank.id,
      fxRate: pkrFx,
      lines: [{ categoryId: groceriesCatId, amountMinor: -10_000_00n }],
    });

    transactions.createCategorized({
      ledgerId: ledger.id,
      type: 'refund',
      occurredAt: '2026-12-04T12:00:00.000Z',
      localDate: '2026-12-04',
      timezone: 'Asia/Karachi',
      accountId: bank.id,
      fxRate: pkrFx,
      lines: [{ categoryId: groceriesCatId, amountMinor: 2_500_00n }],
    });

    transactions.createTransfer({
      ledgerId: ledger.id,
      occurredAt: '2026-12-05T12:00:00.000Z',
      localDate: '2026-12-05',
      timezone: 'Asia/Karachi',
      fromAccountId: bank.id,
      toAccountId: wallet.id,
      outAmount: createMoney(40_000_00n, 'PKR'),
      inAmount: createMoney(40_000_00n, 'PKR'),
      outFxRate: pkrFx,
      inFxRate: pkrFx,
    });

    transactions.createCategorized({
      ledgerId: ledger.id,
      type: 'expense',
      occurredAt: '2026-12-06T12:00:00.000Z',
      localDate: '2026-12-06',
      timezone: 'Asia/Karachi',
      accountId: usdSavings.id,
      fxRate: usdToPkr,
      lines: [{ categoryId: groceriesCatId, amountMinor: -10_00n }], // -Rs 2,795.00
    });

    const balances = transactions.deriveBalances(ledger.id);
    // Bank: +100k +200k -10k +2.5k -40k = 252,500 PKR
    expect(balances.get(bank.id)?.totalBalance.amountMinor).toBe(252_500_00n);
    expect(balances.get(wallet.id)?.totalBalance.amountMinor).toBe(40_000_00n);
    expect(balances.get(usdSavings.id)?.totalBalance.amountMinor).toBe(-10_00n);

    const cashFlow = transactions.deriveCashFlow(ledger.id, 'PKR');
    expect(cashFlow.totalIncome.amountMinor).toBe(200_000_00n);
    // Net expense = 10,000 - 2,500 + 2,795 = 10,295 PKR (transfer & opening_balance excluded!)
    expect(cashFlow.totalExpense.amountMinor).toBe(10_295_00n);
    expect(cashFlow.excludedTransferCount).toBe(1);

    // Referenced account cannot be soft-deleted or have currency changed
    expect(() => accounts.softDelete(ledger.id, bank.id)).toThrow(ForeignKeyViolationError);
    expect(() => accounts.update(ledger.id, bank.id, { currency: 'USD' })).toThrow(
      ForeignKeyViolationError,
    );

    handle.close();
  });

  it('chains parent_mutation_id for sequential offline edits, never coalesces transactions, and survives restart', async () => {
    let clock = 1_765_428_710_000;
    const nextClock = () => {
      clock += 10;
      return clock;
    };

    const handle1 = await openLocal(nextClock);
    const ctx1 = createRepositoryContext({
      driver: handle1.driver,
      actorUserId: 'local',
      nowMs: nextClock,
    });
    const outbox1 = new OutboxRepository(ctx1);
    const ledgers1 = new LedgerRepository(ctx1, outbox1);
    const accounts1 = new AccountRepository(ctx1, outbox1);
    const categories1 = new CategoryRepository(ctx1, outbox1);
    const txs1 = new TransactionRepository(ctx1, {
      accounts: accounts1,
      categories: categories1,
      outbox: outbox1,
    });

    const ledger = ledgers1.bootstrapPersonalLedger();
    categories1.seedDefaults(ledger.id);
    const groceriesId = deterministicCategoryId(ledger.id, 'expense.groceries');
    const bank = accounts1.create({
      ledgerId: ledger.id,
      name: 'Main Bank',
      kind: 'bank',
      currency: 'PKR',
    });

    // Non-financial coalescing check: updating pending account twice keeps 1 outbox entry
    accounts1.update(ledger.id, bank.id, { name: 'Main Bank Updated' });
    accounts1.update(ledger.id, bank.id, { notes: 'Salary account' });
    const accountEntries = outbox1
      .listAll()
      .filter((e) => e.entity === 'account' && e.entityId === bank.id);
    expect(accountEntries).toHaveLength(1);

    // Unreferenced never-synced account create + soft-delete cancels outbox entry completely
    const tempAcc = accounts1.create({
      ledgerId: ledger.id,
      name: 'Temp Wallet',
      kind: 'cash',
      currency: 'PKR',
    });
    accounts1.softDelete(ledger.id, tempAcc.id);
    expect(
      outbox1.listAll().filter((e) => e.entity === 'account' && e.entityId === tempAcc.id),
    ).toHaveLength(0);

    // Financial transaction: create -> edit #1 (description) -> edit #2 (amount) -> softDelete
    const pkrFx = createIdentityFxRate('PKR', '2026-12-11');
    const created = txs1.createCategorized({
      ledgerId: ledger.id,
      type: 'expense',
      occurredAt: '2026-12-11T10:00:00.000Z',
      localDate: '2026-12-11',
      timezone: 'Asia/Karachi',
      accountId: bank.id,
      fxRate: pkrFx,
      description: 'Groceries',
      lines: [{ categoryId: groceriesId, amountMinor: -1_500_00n }],
    });

    txs1.update(ledger.id, created.aggregate.id, (cur) => ({
      ...cur,
      description: 'Imtiaz Groceries',
    }));

    txs1.update(ledger.id, created.aggregate.id, (cur) => ({
      ...cur,
      lines: cur.lines.map((l) => ({
        ...l,
        amountMinor: -1_750_00n,
        reportingAmountMinor: -1_750_00n,
      })),
    }));

    txs1.softDelete(ledger.id, created.aggregate.id);

    const txOutbox = outbox1
      .listAll()
      .filter((e) => e.entity === 'transaction' && e.entityId === created.aggregate.id);

    // Must NOT coalesce: 4 distinct mutations chained via parent_mutation_id
    expect(txOutbox).toHaveLength(4);
    expect(txOutbox[0]!.parentMutationId).toBeNull();
    expect(txOutbox[1]!.parentMutationId).toBe(txOutbox[0]!.mutationId);
    expect(txOutbox[2]!.parentMutationId).toBe(txOutbox[1]!.mutationId);
    expect(txOutbox[3]!.parentMutationId).toBe(txOutbox[2]!.mutationId);
    expect(txOutbox[3]!.op).toBe('delete');

    // Money serialized as strings inside deterministic JSON payload
    expect(txOutbox[2]!.data).toContain('"amount_minor":"-175000"');

    // 4 provisional revisions preserved in order
    const revisions = txs1.listRevisions(ledger.id, created.aggregate.id);
    expect(revisions.map((r) => [r.revision, r.reason])).toEqual([
      [1, 'create'],
      [2, 'edit'],
      [3, 'edit'],
      [4, 'delete'],
    ]);

    // Mark first two outbox entries in_flight, then simulate app crash/restart!
    outbox1.markInFlight([txOutbox[0]!.mutationId, txOutbox[1]!.mutationId]);
    handle1.close();

    // App restarts and reopens encrypted DB
    const handle2 = await openLocal(nextClock);
    expect(handle2.recoveredInFlightCount).toBe(2);

    const ctx2 = createRepositoryContext({
      driver: handle2.driver,
      actorUserId: 'local',
      nowMs: nextClock,
    });
    const outbox2 = new OutboxRepository(ctx2);
    const txs2 = new TransactionRepository(ctx2, { outbox: outbox2 });

    // All 4 mutations survived restart and recovered to pending
    const afterRestart = outbox2
      .listAll()
      .filter((e) => e.entity === 'transaction' && e.entityId === created.aggregate.id);
    expect(afterRestart).toHaveLength(4);
    expect(afterRestart.every((e) => e.status === 'pending')).toBe(true);
    expect(txs2.listRevisions(ledger.id, created.aggregate.id)).toHaveLength(4);

    // Dependency-aware batching: marking m1 rejected blocks m2/m3/m4 on the same transaction
    outbox2.markRejected(afterRestart[0]!.mutationId, 'PF201');
    const batch = outbox2.listPendingBatch({ maxCount: 100 });
    expect(batch.some((e) => e.entityId === created.aggregate.id)).toBe(false);

    handle2.close();
  });

  it('rolls back completely on atomic financial write failure (no partial rows, revisions, or outbox entries)', async () => {
    const handle = await openLocal();
    const ctx = createRepositoryContext({ driver: handle.driver, actorUserId: 'local' });
    const outbox = new OutboxRepository(ctx);
    const ledger = new LedgerRepository(ctx, outbox).bootstrapPersonalLedger();
    const categories = new CategoryRepository(ctx, outbox);
    categories.seedDefaults(ledger.id);
    const bank = new AccountRepository(ctx, outbox).create({
      ledgerId: ledger.id,
      name: 'Bank',
      kind: 'bank',
      currency: 'PKR',
    });

    const outboxCountBefore = outbox.listAll().length;
    const hlcBefore = handle.driver.getFirst<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'hlc';",
    )?.value;

    const txs = new TransactionRepository(ctx, { outbox });
    const salaryCatId = deterministicCategoryId(ledger.id, 'income.salary');

    // Attempt invalid expense using an INCOME category -> M2 invariant throws
    expect(() =>
      txs.createCategorized({
        ledgerId: ledger.id,
        type: 'expense',
        occurredAt: '2026-12-11T10:00:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        accountId: bank.id,
        fxRate: createIdentityFxRate('PKR', '2026-12-11'),
        lines: [{ categoryId: salaryCatId, amountMinor: -5_000_00n }],
      }),
    ).toThrow(TransactionInvariantError);

    // Also test a mid-transaction SQL failure after inserting a row -> full rollback!
    expect(() =>
      handle.driver.withImmediateTransaction(() => {
        const fakeTxId = uuidv7();
        const now = Date.now();
        handle.driver.run(
          `INSERT INTO transactions (id, ledger_id, type, status, occurred_at, local_date, timezone, created_at, updated_at, origin_device_id)
           VALUES (?, ?, 'expense', 'cleared', ?, '2026-12-11', 'Asia/Karachi', ?, ?, ?);`,
          [fakeTxId, ledger.id, now, now, now, ctx.deviceId],
        );
        // Trigger FK failure on nonexistent accountId
        handle.driver.run(
          `INSERT INTO transaction_lines (id, ledger_id, transaction_id, position, role, account_id, category_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor)
           VALUES (?, ?, ?, 0, 'primary', ?, ?, -100, 'PKR', 'PKR', '1', 'identity', '2026-12-11', -100);`,
          [uuidv7(), ledger.id, fakeTxId, uuidv7(), salaryCatId],
        );
      }),
    ).toThrow();

    expect(txs.listByLedger(ledger.id, { includeDeleted: true })).toHaveLength(0);
    expect(outbox.listAll()).toHaveLength(outboxCountBefore);
    const hlcAfter = handle.driver.getFirst<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'hlc';",
    )?.value;
    expect(hlcAfter).toBe(hlcBefore);

    handle.close();
  });

  it('enforces audit regressions: creditLimit update guard, category softDelete & re-seed safety, tx update/restore/cache-stale guards, and outbox in_flight delete/backoff/UTF-8 bounds', async () => {
    let clock = 1_765_428_710_000;
    const nextClock = () => {
      clock += 10;
      return clock;
    };

    const handle = await openLocal(nextClock);
    const ctx = createRepositoryContext({
      driver: handle.driver,
      actorUserId: 'local',
      nowMs: nextClock,
    });
    const outbox = new OutboxRepository(ctx);
    const ledgers = new LedgerRepository(ctx, outbox);
    const accounts = new AccountRepository(ctx, outbox);
    const categories = new CategoryRepository(ctx, outbox);
    const txs = new TransactionRepository(ctx, { accounts, categories, outbox });

    const ledger = ledgers.bootstrapPersonalLedger();
    categories.seedDefaults(ledger.id);

    const cash = accounts.create({
      ledgerId: ledger.id,
      name: 'Cash',
      kind: 'cash',
      currency: 'PKR',
    });
    const card = accounts.create({
      ledgerId: ledger.id,
      name: 'Credit Card',
      kind: 'credit_card',
      currency: 'PKR',
      creditLimitMinor: 100_000_00n,
    });

    // Regression: creditLimitMinor update forbidden on non-credit_card or negative on credit_card
    expect(() => accounts.update(ledger.id, cash.id, { creditLimitMinor: 50_000_00n })).toThrow(
      /credit_card/i,
    );
    expect(() => accounts.update(ledger.id, card.id, { creditLimitMinor: -1n })).toThrow(
      RangeError,
    );

    // Regression: category softDelete guards + re-seeding after soft-deleting an unreferenced default
    const groceriesId = deterministicCategoryId(ledger.id, 'expense.groceries');
    const diningId = deterministicCategoryId(ledger.id, 'expense.dining');
    const subDining = categories.create({
      ledgerId: ledger.id,
      name: 'Cafes',
      kind: 'expense',
      parentId: diningId,
    });
    // Depth > 2 forbidden
    expect(() =>
      categories.create({
        ledgerId: ledger.id,
        name: 'Espresso',
        kind: 'expense',
        parentId: subDining.id,
      }),
    ).toThrow(/depth of 2/i);
    // Parent with active child cannot be soft-deleted
    expect(() => categories.softDelete(ledger.id, diningId)).toThrow(ForeignKeyViolationError);

    // Unreferenced default category can be soft-deleted, and subsequent seedDefaults() must not collide on PK
    const educationId = deterministicCategoryId(ledger.id, 'expense.education');
    categories.softDelete(ledger.id, educationId);
    expect(categories.getById(ledger.id, educationId)).toBeNull();
    expect(() => categories.seedDefaults(ledger.id)).not.toThrow();

    // Seed an account_balance_cache row with stale = 0 to verify transaction writes mark it stale
    handle.driver.run(
      'INSERT INTO account_balance_cache (account_id, balance_minor, cleared_balance_minor, computed_through_version, stale) VALUES (?, 0, 0, 0, 0);',
      [cash.id],
    );

    const pkrFx = createIdentityFxRate('PKR', '2026-12-11');
    const exp = txs.createCategorized({
      ledgerId: ledger.id,
      type: 'expense',
      occurredAt: '2026-12-11T10:00:00.000Z',
      localDate: '2026-12-11',
      timezone: 'Asia/Karachi',
      accountId: cash.id,
      fxRate: pkrFx,
      lines: [{ categoryId: groceriesId, amountMinor: -500_00n }],
    });

    // Referenced category cannot be soft-deleted
    expect(() => categories.softDelete(ledger.id, groceriesId)).toThrow(ForeignKeyViolationError);

    // Balance cache marked stale atomically on transaction create
    const cacheRow = handle.driver.getFirst<{ stale: number }>(
      'SELECT stale FROM account_balance_cache WHERE account_id = ?;',
      [cash.id],
    );
    expect(cacheRow?.stale).toBe(1);

    // Transaction update blocks immutable source mutation and invalid timestamps
    expect(() =>
      txs.update(ledger.id, exp.aggregate.id, (cur) => ({ ...cur, source: 'import' })),
    ).toThrow(/immutable/i);
    expect(() =>
      txs.update(ledger.id, exp.aggregate.id, (cur) => ({ ...cur, occurredAt: 'not-a-date' })),
    ).toThrow(/occurredAt/i);

    // Soft-delete is idempotent and blocks subsequent non-restore edits until explicitly restored
    const deleted1 = txs.softDelete(ledger.id, exp.aggregate.id);
    const revCountAfterDelete = txs.listRevisions(ledger.id, exp.aggregate.id).length;
    const deleted2 = txs.softDelete(ledger.id, exp.aggregate.id);
    expect(deleted2.revision).toBe(deleted1.revision);
    expect(txs.listRevisions(ledger.id, exp.aggregate.id)).toHaveLength(revCountAfterDelete);

    expect(() =>
      txs.update(ledger.id, exp.aggregate.id, (cur) => ({ ...cur, description: 'Illegal edit' })),
    ).toThrow(/soft-deleted/i);

    const restored = txs.update(
      ledger.id,
      exp.aggregate.id,
      (cur) => ({ ...cur, deletedAt: null }),
      'restore',
    );
    expect(restored.aggregate.deletedAt).toBeNull();

    // Regression: canonicalJsonStringify handles undefined inside arrays as valid RFC 8259 JSON
    expect(canonicalJsonStringify({ b: 1, a: [1, undefined, 3], c: undefined })).toBe(
      '{"a":[1,null,3],"b":1}',
    );
    expect(() => JSON.parse(canonicalJsonStringify([undefined]))).not.toThrow();

    // Regression: non-financial in_flight create + pending edit + pending delete MUST NOT cancel delete!
    const accInFlight = accounts.create({
      ledgerId: ledger.id,
      name: 'In-Flight Wallet',
      kind: 'mobile_wallet',
      currency: 'PKR',
    });
    const m1 = outbox
      .listAll()
      .find((e) => e.entity === 'account' && e.entityId === accInFlight.id)!;
    outbox.markInFlight([m1.mutationId]);

    // Pending edit while m1 is in_flight creates chained m2
    accounts.update(ledger.id, accInFlight.id, { name: 'In-Flight Renamed' });
    // Now delete while m1 is STILL in_flight -> must coalesce m2 into a delete, NEVER drop it!
    accounts.softDelete(ledger.id, accInFlight.id);

    const accOutbox = outbox
      .listAll()
      .filter((e) => e.entity === 'account' && e.entityId === accInFlight.id);
    expect(accOutbox).toHaveLength(2);
    expect(accOutbox[0]!.status).toBe('in_flight');
    expect(accOutbox[1]!.op).toBe('delete');
    expect(accOutbox[1]!.parentMutationId).toBe(m1.mutationId);

    // Regression: markRetryableFailure cannot resurrect rejected entries; backoff defers until nextAttemptAt
    const m2 = accOutbox[1]!;
    outbox.markRetryableFailure(m2.mutationId, 'PF299', clock + 60_000);
    expect(
      outbox.listPendingBatch({ nowMs: clock }).some((e) => e.mutationId === m2.mutationId),
    ).toBe(false);
    outbox.markRejected(m2.mutationId, 'PF201');
    expect(outbox.markRetryableFailure(m2.mutationId, 'PF299', clock + 1000)).toBe(0);
    expect(outbox.getByMutationId(m2.mutationId)?.status).toBe('rejected');

    // Backoff helper bounds (full jitter: 2s base, 5m cap)
    expect(computeOutboxBackoffMs(1, 1)).toBe(2_000);
    expect(computeOutboxBackoffMs(2, 0.5)).toBe(2_000);
    expect(computeOutboxBackoffMs(20, 1)).toBe(300_000);
    expect(computeOutboxBackoffMs(1, 0)).toBe(0);

    // UTF-8 byte cap in listPendingBatch (multi-byte Urdu/emoji strings)
    const unicodeTx = txs.createCategorized({
      ledgerId: ledger.id,
      type: 'expense',
      occurredAt: '2026-12-11T12:00:00.000Z',
      localDate: '2026-12-11',
      timezone: 'Asia/Karachi',
      accountId: cash.id,
      fxRate: pkrFx,
      notes: 'پاکستان روپے '.repeat(40), // multi-byte UTF-8 > UTF-16 length
      lines: [{ categoryId: groceriesId, amountMinor: -100_00n }],
    });
    const smallByteBatch = outbox.listPendingBatch({ maxCount: 100, maxBytes: 700, nowMs: clock });
    expect(smallByteBatch.length).toBeGreaterThanOrEqual(1);
    expect(smallByteBatch.length).toBeLessThan(outbox.countPending());
    expect(outbox.listPendingBatch({ maxCount: 0 })).toEqual([]);
    expect(unicodeTx.aggregate.notes).toContain('پاکستان');

    handle.close();
  });
});
