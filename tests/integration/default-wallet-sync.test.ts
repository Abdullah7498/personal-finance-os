import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertUuid } from '@/core/ids';
import { openLocalFinanceRuntime } from '@/data/localRuntime';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

it('does not create a second wallet before a signed-in ledger is synced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-wallet-'));
  const options = {
    driverFactory: (name: string) =>
      new NodeSqliteTestDriver(name, {
        baseDir: dir,
        simulateSqlCipher: true,
        keyRegistry: new Map(),
      }),
    keyStore: new InMemorySecureKeyStore(),
    fileInspector: new FsDatabaseFileInspector(dir),
    randomBytes: (n: number) => new Uint8Array(crypto.randomBytes(n)),
    requireSqlCipher: true,
  };
  const runtime = await openLocalFinanceRuntime({
    ...options,
    identity: { mode: 'user', userId: assertUuid('11111111-1111-7111-8111-111111111111') },
  });
  try {
    expect(runtime.getSnapshot().accounts).toHaveLength(0);
    runtime.ensureDefaultCashAccount();
    runtime.ensureDefaultCashAccount();
    expect(runtime.getSnapshot().accounts.map((a) => a.account.name)).toEqual(['Cash Wallet']);
  } finally {
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
