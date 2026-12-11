/**
 * M3.6 physical-device verification runner (synthetic test data only — never real financial data).
 * Exercises real SQLCipher encryption, SecureStore keys, migrations, atomic rollbacks,
 * outbox parent_mutation_id chaining, wrong-key failure, per-user isolation, and restart persistence.
 */
import { createIdentityFxRate } from '@/core/currency';
import { deterministicCategoryId, type Uuid } from '@/core/ids';
import { createMoney } from '@/core/money';
import { TransactionInvariantError } from '@/domain/transactions';
import {
  buildSqlCipherKeyPragma,
  openEncryptedDatabase,
  type DatabaseFileInspector,
  type RandomBytesSource,
  type SecureKeyStore,
} from '@/data/db';
import { createExpoSqliteDriver } from '@/data/db/expoDriver';
import { getAppliedMigrations } from '@/data/migrations';
import {
  AccountRepository,
  CategoryRepository,
  LedgerRepository,
  OutboxRepository,
  TransactionRepository,
  createRepositoryContext,
} from '@/data/repositories';

export interface DeviceSelfCheckReport {
  readonly phase: 'first_run' | 'restart_verified';
  readonly cipherVersion: string | null;
  readonly integrityOk: boolean;
  readonly appliedMigrationVersions: readonly number[];
  readonly dbFileName: string;
  readonly bankBalanceMinor: string;
  readonly walletBalanceMinor: string;
  readonly cashFlowIncomeMinor: string;
  readonly cashFlowExpenseMinor: string;
  readonly excludedTransfers: number;
  readonly outboxPendingCount: number;
  readonly parentChainVerified: boolean;
  readonly atomicRollbackVerified: boolean;
  readonly wrongKeyRejected: boolean;
  readonly userIsolationVerified: boolean;
}

const SYNTHETIC_USER_B = '0193b19f-0000-7000-8000-0000000000bb' as Uuid;

export async function runM3DeviceSelfCheck(deps: {
  readonly keyStore: SecureKeyStore;
  readonly fileInspector: DatabaseFileInspector;
  readonly randomBytes: RandomBytesSource;
}): Promise<DeviceSelfCheckReport> {
  const handle = await openEncryptedDatabase({
    identity: { mode: 'local' },
    driverFactory: createExpoSqliteDriver,
    keyStore: deps.keyStore,
    fileInspector: deps.fileInspector,
    randomBytes: deps.randomBytes,
    requireSqlCipher: true,
  });

  try {
    const integrity = handle.runIntegrityCheck();
    const migrations = getAppliedMigrations(handle.driver).map((m) => m.version);
    const ctx = createRepositoryContext({
      driver: handle.driver,
      actorUserId: 'local',
      randomBytes: deps.randomBytes,
    });
    const outbox = new OutboxRepository(ctx);
    const ledgers = new LedgerRepository(ctx, outbox);
    const accounts = new AccountRepository(ctx, outbox);
    const categories = new CategoryRepository(ctx, outbox);
    const transactions = new TransactionRepository(ctx, { accounts, categories, outbox });

    const existingLedger = ledgers.getPersonalLedger();
    let phase: 'first_run' | 'restart_verified' = 'restart_verified';
    let ledgerId: Uuid;

    if (!existingLedger) {
      phase = 'first_run';
      const ledger = ledgers.bootstrapPersonalLedger({ name: 'Synthetic M3 Test' });
      ledgerId = ledger.id;
      categories.seedDefaults(ledgerId);

      const bank = accounts.create({
        ledgerId,
        name: 'Test Bank',
        kind: 'bank',
        currency: 'PKR',
      });
      const wallet = accounts.create({
        ledgerId,
        name: 'Test Wallet',
        kind: 'mobile_wallet',
        currency: 'PKR',
      });

      const pkrFx = createIdentityFxRate('PKR', '2026-12-11');
      const salaryId = deterministicCategoryId(ledgerId, 'income.salary');
      const groceriesId = deterministicCategoryId(ledgerId, 'expense.groceries');

      transactions.createUncategorized({
        ledgerId,
        type: 'opening_balance',
        occurredAt: '2026-12-01T00:00:00.000Z',
        localDate: '2026-12-01',
        timezone: 'Asia/Karachi',
        accountId: bank.id,
        amount: createMoney(50_000_00n, 'PKR'),
        fxRate: pkrFx,
      });

      transactions.createCategorized({
        ledgerId,
        type: 'income',
        occurredAt: '2026-12-02T09:00:00.000Z',
        localDate: '2026-12-02',
        timezone: 'Asia/Karachi',
        accountId: bank.id,
        fxRate: pkrFx,
        lines: [{ categoryId: salaryId, amountMinor: 100_000_00n }],
      });

      const exp = transactions.createCategorized({
        ledgerId,
        type: 'expense',
        occurredAt: '2026-12-03T12:00:00.000Z',
        localDate: '2026-12-03',
        timezone: 'Asia/Karachi',
        accountId: bank.id,
        fxRate: pkrFx,
        description: 'Synthetic Groceries',
        lines: [{ categoryId: groceriesId, amountMinor: -5_000_00n }],
      });

      // Second offline edit on the same transaction -> must chain parent_mutation_id
      transactions.update(ledgerId, exp.aggregate.id, (cur) => ({
        ...cur,
        description: 'Synthetic Groceries Edited',
      }));

      transactions.createTransfer({
        ledgerId,
        occurredAt: '2026-12-04T12:00:00.000Z',
        localDate: '2026-12-04',
        timezone: 'Asia/Karachi',
        fromAccountId: bank.id,
        toAccountId: wallet.id,
        outAmount: createMoney(20_000_00n, 'PKR'),
        inAmount: createMoney(20_000_00n, 'PKR'),
        outFxRate: pkrFx,
        inFxRate: pkrFx,
      });
    } else {
      ledgerId = existingLedger.id;
    }

    // Verify atomic rollback leaves zero partial rows
    const txCountBefore = transactions.listByLedger(ledgerId, { includeDeleted: true }).length;
    const outboxBefore = outbox.countPending();
    let atomicRollbackVerified = false;
    try {
      const bankAcc = accounts.listByLedger(ledgerId).find((a) => a.name === 'Test Bank')!;
      transactions.createCategorized({
        ledgerId,
        type: 'expense',
        occurredAt: '2026-12-11T10:00:00.000Z',
        localDate: '2026-12-11',
        timezone: 'Asia/Karachi',
        accountId: bankAcc.id,
        fxRate: createIdentityFxRate('PKR', '2026-12-11'),
        lines: [
          {
            categoryId: deterministicCategoryId(ledgerId, 'income.salary'),
            amountMinor: -100n,
          },
        ],
      });
    } catch (err) {
      if (err instanceof TransactionInvariantError) {
        const txCountAfter = transactions.listByLedger(ledgerId, { includeDeleted: true }).length;
        const outboxAfter = outbox.countPending();
        atomicRollbackVerified = txCountAfter === txCountBefore && outboxAfter === outboxBefore;
      }
    }

    // Verify parent_mutation_id chain on edited expense
    const editedTx = transactions
      .listByLedger(ledgerId)
      .find((t) => t.aggregate.description === 'Synthetic Groceries Edited');
    const chain = editedTx
      ? outbox
          .listAll()
          .filter((e) => e.entity === 'transaction' && e.entityId === editedTx.aggregate.id)
      : [];
    const parentChainVerified =
      chain.length === 2 &&
      chain[0]!.parentMutationId === null &&
      chain[1]!.parentMutationId === chain[0]!.mutationId;

    const accList = accounts.listByLedger(ledgerId);
    const bankAcc = accList.find((a) => a.name === 'Test Bank')!;
    const walletAcc = accList.find((a) => a.name === 'Test Wallet')!;
    const balances = transactions.deriveBalances(ledgerId);
    const cashFlow = transactions.deriveCashFlow(ledgerId, 'PKR');

    const dbFileName = handle.descriptor.dbFileName;
    const outboxPendingCount = outbox.countPending();
    handle.close();

    // Verify wrong-key rejection against the REAL SQLCipher file on disk!
    let wrongKeyRejected = false;
    const wrongDriver = createExpoSqliteDriver(dbFileName);
    try {
      wrongDriver.exec(buildSqlCipherKeyPragma('0'.repeat(64)));
      wrongDriver.getFirst('SELECT count(*) FROM sqlite_master;');
    } catch {
      wrongKeyRejected = true;
    } finally {
      wrongDriver.close();
    }

    // Verify per-user isolation: synthetic user B cannot see local ledger
    const handleB = await openEncryptedDatabase({
      identity: { mode: 'user', userId: SYNTHETIC_USER_B },
      driverFactory: createExpoSqliteDriver,
      keyStore: deps.keyStore,
      fileInspector: deps.fileInspector,
      randomBytes: deps.randomBytes,
      requireSqlCipher: true,
    });
    const ctxB = createRepositoryContext({
      driver: handleB.driver,
      actorUserId: SYNTHETIC_USER_B,
      randomBytes: deps.randomBytes,
    });
    const userIsolationVerified =
      handleB.descriptor.dbFileName !== dbFileName &&
      new LedgerRepository(ctxB).getPersonalLedger() === null;
    handleB.close();

    return {
      phase,
      cipherVersion: handle.cipherVersion,
      integrityOk: integrity.ok,
      appliedMigrationVersions: migrations,
      dbFileName,
      bankBalanceMinor: (balances.get(bankAcc.id)?.totalBalance.amountMinor ?? 0n).toString(),
      walletBalanceMinor: (balances.get(walletAcc.id)?.totalBalance.amountMinor ?? 0n).toString(),
      cashFlowIncomeMinor: cashFlow.totalIncome.amountMinor.toString(),
      cashFlowExpenseMinor: cashFlow.totalExpense.amountMinor.toString(),
      excludedTransfers: cashFlow.excludedTransferCount,
      outboxPendingCount,
      parentChainVerified,
      atomicRollbackVerified,
      wrongKeyRejected,
      userIsolationVerified,
    };
  } finally {
    if (!handle.isClosed()) {
      handle.close();
    }
  }
}
