import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertUuid } from '@/core/ids';
import { openLocalFinanceRuntime } from '@/data/localRuntime';
import {
  hydrateRemoteReceiptsFromR2,
  mapOutboxEntryToServerMutation,
  pullRemoteChanges,
  pushPendingOutbox,
  syncLocalReceiptsToR2,
  type ReceiptSyncFileIO,
} from '@/sync';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const USER_ID = '11111111-1111-7111-8111-111111111111';
const DEVICE_ID = 'dd111111-1111-7111-8111-111111111111';

async function openTestRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-m5b-sync-'));
  const keyRegistry = new Map<string, string>();
  const runtime = await openLocalFinanceRuntime({
    identity: { mode: 'user', userId: assertUuid(USER_ID) },
    driverFactory: (dbFileName) =>
      new NodeSqliteTestDriver(dbFileName, {
        baseDir: dir,
        simulateSqlCipher: true,
        keyRegistry,
      }),
    keyStore: new InMemorySecureKeyStore(),
    fileInspector: new FsDatabaseFileInspector(dir),
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
    requireSqlCipher: true,
  });
  return {
    runtime,
    cleanup: () => {
      try {
        runtime.close();
      } catch {
        // Ignore double close
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('M5-B Bidirectional outbox sync & R2 receipt sync', () => {
  it('pushes pending outbox batches, retries transient errors without dropping, and pulls split-tender rows', async () => {
    const { runtime: rt, cleanup } = await openTestRuntime();
    try {
      const acc = rt.createAccountWithOpeningBalance({
        name: 'Meezan Bank',
        kind: 'bank',
        currency: 'PKR',
        openingBalanceMinor: 100000n,
      });
      const cat = rt.getSnapshot().categories.find((c) => c.kind === 'expense')!;
      rt.createCategorizedTransaction({
        type: 'expense',
        accountId: acc.id,
        categoryId: cat.id,
        amountMinorPositive: 12000n,
        localDate: '2026-12-12',
        description: 'Fuel',
      });

      const pendingTotal = rt.outboxRepo.countPending();
      const pendingBefore = rt.outboxRepo.listPendingBatch({ maxCount: 100, nowMs: Date.now() });
      expect(pendingTotal).toBeGreaterThanOrEqual(2);
      expect(pendingBefore.length).toBe(pendingTotal);

      // Verify wire mapping strips local file:// receipt paths
      const mapped = mapOutboxEntryToServerMutation(
        {
          ...pendingBefore[0]!,
          entity: 'receipt',
          data: JSON.stringify({
            storage_path: 'file:///data/user/0/receipt.jpg',
            ocr_status: 'done',
          }),
        },
        USER_ID,
      );
      expect((mapped.data as Record<string, unknown>).storage_path).toBeNull();

      // 1. Transient RPC failure queues retry without discarding outbox
      const failSupabase = {
        schema() {
          return {
            async rpc() {
              return { data: null, error: { code: '503', message: 'timeout' } };
            },
          };
        },
      } as never;

      const failRes = await pushPendingOutbox({
        supabase: failSupabase,
        runtime: rt,
        deviceId: DEVICE_ID,
        userId: USER_ID,
        nowMs: () => 1_800_000_000_000,
      });
      expect(failRes.pushedCount).toBe(0);
      expect(rt.outboxRepo.countPending()).toBe(pendingTotal);

      // 2. Successful push marks all done cleanly
      const ledgerId = rt.getSnapshot().ledger.id;
      const remoteTxId = '01aa0001-1111-7111-8111-111111111111';
      const okSupabase = {
        schema() {
          return {
            async rpc(fn: string, params: { req: { mutations?: Array<{ mutation_id: string }> } }) {
              if (fn === 'sync_push_v1') {
                const muts = params.req.mutations ?? [];
                return {
                  data: {
                    results: muts.map((m, idx) => ({
                      mutation_id: m.mutation_id,
                      status: 'applied',
                      version: 10 + idx,
                      conflict_id: null,
                      error: null,
                    })),
                  },
                  error: null,
                };
              }
              if (fn === 'sync_pull_v1') {
                return {
                  data: {
                    scopes: [
                      {
                        type: 'ledger',
                        id: ledgerId,
                        next_cursor: 55,
                        has_more: false,
                        changes: [
                          {
                            entity: 'transaction',
                            entity_id: remoteTxId,
                            version: 55,
                            row: {
                              id: remoteTxId,
                              ledger_id: ledgerId,
                              type: 'expense',
                              status: 'cleared',
                              occurred_at: '2026-12-12T09:00:00.000Z',
                              local_date: '2026-12-12',
                              timezone: 'Asia/Karachi',
                              description: 'Remote Split Coffee',
                              source: 'manual',
                              revision: 1,
                              version: 55,
                              created_at: '2026-12-12T09:00:00.000Z',
                              updated_at: '2026-12-12T09:00:00.000Z',
                              lines: [
                                {
                                  id: '71aa0001-1111-7111-8111-111111111111',
                                  position: 0,
                                  role: 'primary',
                                  account_id: acc.id,
                                  category_id: cat.id,
                                  amount_minor: '-5000',
                                  currency_code: 'PKR',
                                  reporting_currency: 'PKR',
                                  fx_rate: '1',
                                  fx_rate_source: 'identity',
                                  fx_rate_date: '2026-12-12',
                                  reporting_amount_minor: '-5000',
                                },
                                {
                                  id: '71aa0002-1111-7111-8111-111111111111',
                                  position: 1,
                                  role: 'split',
                                  account_id: acc.id,
                                  category_id: cat.id,
                                  amount_minor: '-3000',
                                  currency_code: 'PKR',
                                  reporting_currency: 'PKR',
                                  fx_rate: '1',
                                  fx_rate_source: 'identity',
                                  fx_rate_date: '2026-12-12',
                                  reporting_amount_minor: '-3000',
                                },
                              ],
                            },
                          },
                        ],
                      },
                    ],
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
        },
      } as never;

      const okRes = await pushPendingOutbox({
        supabase: okSupabase,
        runtime: rt,
        deviceId: DEVICE_ID,
        userId: USER_ID,
        nowMs: () => 1_800_000_060_000,
      });
      expect(okRes.pushedCount).toBe(pendingTotal);
      expect(rt.outboxRepo.countPending()).toBe(0);

      const pulled = await pullRemoteChanges({
        supabase: okSupabase,
        runtime: rt,
        deviceId: DEVICE_ID,
        ledgerId,
      });
      expect(pulled).toBe(1);
      const pulledTx = rt.getSnapshot().transactions.find((t) => t.aggregate.id === remoteTxId);
      expect(pulledTx?.aggregate.lines).toHaveLength(2);
      expect(pulledTx?.aggregate.description).toBe('Remote Split Coffee');
    } finally {
      cleanup();
    }
  });

  it('uploads local receipts to R2 presigned PUT URL and hydrates missing remote receipts via GET URL', async () => {
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://omrmdsabjhrtoqehiofi.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'anon-key-test';

    const { runtime: rt, cleanup } = await openTestRuntime();
    try {
      const ledgerId = rt.getSnapshot().ledger.id;
      const acc = rt.createAccountWithOpeningBalance({
        name: 'Cash',
        kind: 'cash',
        currency: 'PKR',
      });
      const cat = rt.getSnapshot().categories.find((c) => c.kind === 'expense')!;
      const tx = rt.createCategorizedTransaction({
        type: 'expense',
        accountId: acc.id,
        categoryId: cat.id,
        amountMinorPositive: 5000n,
        localDate: '2026-12-12',
      });

      const { receipt } = rt.attachReceiptToTransaction({
        transactionId: tx.aggregate.id,
        localUri: 'file:///app-private/receipt1.jpg',
        mime: 'image/jpeg',
        byteSize: 4,
        width: 100,
        height: 100,
        contentHash: 'a'.repeat(64),
        ocrEngine: 'mlkit',
        ocrStatus: 'done',
        ocrText: 'Total 50.00',
        parsedJson: null,
        parseVersion: 1,
      });

      const r2Bucket = new Map<string, Uint8Array>();
      const writtenFiles = new Map<string, Uint8Array>();
      writtenFiles.set('file:///app-private/receipt1.jpg', new Uint8Array([1, 2, 3, 4]));

      const fileIO: ReceiptSyncFileIO = {
        async readBytes(uri) {
          return writtenFiles.get(uri) ?? null;
        },
        async writeUserReceiptBytes({ userId, receiptId, ext, bytes }) {
          const uri = `file:///app-private/pfos_receipts/${userId}/${receiptId}.${ext}`;
          writtenFiles.set(uri, bytes);
          return uri;
        },
      };

      const mockFetch: typeof fetch = (async (url: string, init?: RequestInit) => {
        if (url.endsWith('/functions/v1/receipt-presign')) {
          const body = JSON.parse(String(init?.body)) as {
            receiptId: string;
            action: 'upload' | 'download';
          };
          const objectKey = `users/${USER_ID}/receipts/${body.receiptId}.jpg`;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              url: `https://r2.example.test/${objectKey}?X-Amz-Signature=deadbeef`,
              method: body.action === 'upload' ? 'PUT' : 'GET',
              objectKey,
              expiresAt: '2026-12-12T10:00:00.000Z',
              expiresInSeconds: 120,
              receiptId: body.receiptId,
            }),
          } as unknown as Response;
        }
        if (init?.method === 'PUT') {
          r2Bucket.set(
            `users/${USER_ID}/receipts/${receipt.id}.jpg`,
            new Uint8Array(init.body as ArrayBuffer),
          );
          return { ok: true, status: 200 } as unknown as Response;
        }
        if (init?.method === 'GET') {
          const bytes =
            r2Bucket.get(`users/${USER_ID}/receipts/${receipt.id}.jpg`) ?? new Uint8Array();
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => bytes.slice().buffer,
          } as unknown as Response;
        }
        return { ok: false, status: 404 } as unknown as Response;
      }) as typeof fetch;

      const uploaded = await syncLocalReceiptsToR2({
        runtime: rt,
        ledgerId,
        userId: USER_ID,
        accessToken: 'jwt-token',
        fetchImpl: mockFetch,
        fileIO,
      });
      expect(uploaded).toBe(1);
      expect(r2Bucket.get(`users/${USER_ID}/receipts/${receipt.id}.jpg`)).toEqual(
        new Uint8Array([1, 2, 3, 4]),
      );
      const updatedReceipt = rt.receiptRepo.getById(ledgerId, receipt.id);
      expect(updatedReceipt?.storagePath).toBe(`users/${USER_ID}/receipts/${receipt.id}.jpg`);

      // Simulate fresh device reinstall: clear local_uri & local_present, then hydrate from R2
      rt.db.driver.run('UPDATE receipts SET local_uri = NULL, local_present = 0 WHERE id = ?;', [
        receipt.id,
      ]);
      const downloaded = await hydrateRemoteReceiptsFromR2({
        runtime: rt,
        ledgerId,
        userId: USER_ID,
        accessToken: 'jwt-token',
        fetchImpl: mockFetch,
        fileIO,
      });
      expect(downloaded).toBe(1);
      const hydrated = rt.receiptRepo.getById(ledgerId, receipt.id);
      expect(hydrated?.localPresent).toBe(true);
      expect(hydrated?.localUri).toBe(
        `file:///app-private/pfos_receipts/${USER_ID}/${receipt.id}.jpg`,
      );
    } finally {
      cleanup();
    }
  });
});

test('queues existing reservations and applies remote reservation changes', async () => {
  const { runtime, cleanup } = await openTestRuntime();
  try {
    runtime.ensureDefaultCashAccount();
    const snapshot = runtime.getSnapshot();
    const account = snapshot.accounts.find((a) => a.account.kind === 'cash')!.account;
    const id = '01aa0001-1111-7111-8111-111111111111';
    runtime.db.driver.run(
      'INSERT INTO reservations (id, ledger_id, account_id, name, amount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?);',
      [id, snapshot.ledger.id, account.id, 'Existing', 12345, 1800000000000],
    );
    runtime.queueUnsyncedReservations();
    runtime.queueUnsyncedReservations();
    expect(
      runtime.outboxRepo.listAll().filter((e) => e.entity === 'reservation' && e.entityId === id),
    ).toHaveLength(1);

    const remoteId = '01aa0002-1111-7111-8111-111111111111';
    const supabase = {
      schema: () => ({
        rpc: async () => ({
          error: null,
          data: {
            scopes: [
              {
                type: 'ledger',
                id: snapshot.ledger.id,
                next_cursor: 100,
                has_more: false,
                changes: [
                  {
                    entity: 'reservation',
                    entity_id: remoteId,
                    version: 100,
                    row: {
                      id: remoteId,
                      ledger_id: snapshot.ledger.id,
                      account_id: account.id,
                      name: 'Remote',
                      amount_minor: '2500',
                      remind_on: null,
                      version: 100,
                      created_at: '2026-12-12T09:00:00Z',
                      updated_at: '2026-12-12T09:00:00Z',
                      deleted_at: null,
                    },
                  },
                ],
              },
            ],
          },
        }),
      }),
    } as never;
    await pullRemoteChanges({
      supabase,
      runtime,
      deviceId: DEVICE_ID,
      ledgerId: snapshot.ledger.id,
    });
    expect(runtime.getSnapshot().reservations.find((r) => r.id === remoteId)?.amountMinor).toBe(
      2500n,
    );
  } finally {
    cleanup();
  }
});

test('merges untouched duplicate local defaults while retaining transaction references', async () => {
  const { runtime, cleanup } = await openTestRuntime();
  try {
    runtime.ensureDefaultCashAccount();
    const snapshot = runtime.getSnapshot();
    const category = snapshot.categories.find(
      (c) => c.kind === 'expense' && c.slug === 'expense.groceries',
    )!;
    const account = snapshot.accounts[0]!.account;
    const oldId = assertUuid('01aa0003-1111-7111-8111-111111111111');
    runtime.db.driver.run(
      `INSERT INTO categories (id, ledger_id, name, kind, parent_id, icon, color, slug, is_system,
       is_unmodified_seed, sort_key, created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id)
       SELECT ?, ledger_id, name, kind, parent_id, icon, color, NULL, 1, 1, sort_key,
       created_at, updated_at, 0, field_clock, last_mutation_id, origin_device_id FROM categories WHERE id = ?;`,
      [oldId, category.id],
    );
    const tx = runtime.createCategorizedTransaction({
      type: 'expense',
      accountId: account.id,
      categoryId: oldId,
      amountMinorPositive: 100n,
      localDate: '2026-12-12',
    });
    runtime.categoryRepo.mergeLocalSeedDuplicates(snapshot.ledger.id);
    expect(runtime.categoryRepo.getById(snapshot.ledger.id, oldId)).toBeNull();
    expect(
      runtime.transactionRepo.getById(snapshot.ledger.id, tx.aggregate.id)?.aggregate.lines[0]
        ?.categoryId,
    ).toBe(category.id);
  } finally {
    cleanup();
  }
});
