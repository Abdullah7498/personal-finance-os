import { assertUuid } from '@/core/ids';
import {
  exportRuntimeToBackupSnapshot,
  restoreRuntimeFromBackupSnapshot,
  type BackupRestoreCounts,
} from '@/data/backupBridge';
import {
  openLocalFinanceRuntime,
  type LocalFinanceRuntime,
  type OpenLocalFinanceRuntimeOptions,
} from '@/data/localRuntime';
import type { DatabaseFileInspector } from '@/data/db';
import { tickPersistedHlc } from '@/data/repositories/context';

export interface LocalUnclaimedLedgerSummary {
  readonly hasUnclaimedData: boolean;
  readonly ledgerId: string | null;
  readonly accountCount: number;
  readonly transactionCount: number;
}

/**
 * Checks whether the device-local unauthenticated database (`pfos_local.db`)
 * exists and holds user-created accounts or transactions eligible for claiming.
 */
export async function inspectUnclaimedLocalLedger(
  options: Omit<OpenLocalFinanceRuntimeOptions, 'identity'>,
): Promise<LocalUnclaimedLedgerSummary> {
  const inspector: DatabaseFileInspector = options.fileInspector;
  const exists = await inspector.exists('pfos_local.db');
  if (!exists) {
    return {
      hasUnclaimedData: false,
      ledgerId: null,
      accountCount: 0,
      transactionCount: 0,
    };
  }

  let localRuntime: LocalFinanceRuntime | null = null;
  try {
    localRuntime = await openLocalFinanceRuntime({
      ...options,
      identity: { mode: 'local' },
    });
    const ledger = localRuntime.ledgerRepo.getPersonalLedger();
    if (!ledger) {
      return {
        hasUnclaimedData: false,
        ledgerId: null,
        accountCount: 0,
        transactionCount: 0,
      };
    }
    const accRow = localRuntime.db.driver.getFirst<{ cnt: number }>(
      'SELECT count(*) AS cnt FROM accounts WHERE ledger_id = ? AND deleted_at IS NULL;',
      [ledger.id],
    );
    const txRow = localRuntime.db.driver.getFirst<{ cnt: number }>(
      'SELECT count(*) AS cnt FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL;',
      [ledger.id],
    );
    const accountCount = accRow?.cnt ?? 0;
    const transactionCount = txRow?.cnt ?? 0;
    return {
      hasUnclaimedData: accountCount > 0 || transactionCount > 0,
      ledgerId: ledger.id,
      accountCount,
      transactionCount,
    };
  } catch {
    return {
      hasUnclaimedData: false,
      ledgerId: null,
      accountCount: 0,
      transactionCount: 0,
    };
  } finally {
    localRuntime?.close();
  }
}

/**
 * Copies the user's offline `pfos_local.db` ledger into their authenticated SQLCipher
 * database (`pfos_<user>.db`), preserves the local `ledger.id` so `claim_ledger_v1`
 * keeps deterministic identity, and queues every entity in the authenticated outbox.
 */
export async function claimLocalLedgerIntoRuntime(params: {
  readonly localRuntimeOptions: Omit<OpenLocalFinanceRuntimeOptions, 'identity'>;
  readonly targetRuntime: LocalFinanceRuntime;
}): Promise<BackupRestoreCounts> {
  const localRuntime = await openLocalFinanceRuntime({
    ...params.localRuntimeOptions,
    identity: { mode: 'local' },
  });

  try {
    const snapshot = exportRuntimeToBackupSnapshot(localRuntime);
    const counts = restoreRuntimeFromBackupSnapshot(params.targetRuntime, snapshot);

    const target = params.targetRuntime;
    const ledger = target.ledgerRepo.getPersonalLedger();
    if (!ledger) {
      return counts;
    }

    // Enqueue all restored records into the authenticated outbox for sync_push_v1
    target.db.driver.withImmediateTransaction(() => {
      target.db.driver.run('DELETE FROM sync_outbox;');

      for (const acc of target.accountRepo.listByLedger(ledger.id, { includeArchived: true })) {
        target.outboxRepo.enqueue({
          scopeType: 'ledger',
          scopeId: ledger.id,
          entity: 'account',
          entityId: acc.id,
          op: 'upsert',
          baseVersion: null,
          hlc: tickPersistedHlc(target.ctx),
          changedFields: ['name', 'kind', 'currency_code'],
          payload: {
            ledger_id: ledger.id,
            name: acc.name,
            kind: acc.kind,
            currency_code: acc.currency,
            institution: acc.institution,
            include_in_net_worth: acc.includeInNetWorth,
            credit_limit_minor:
              acc.creditLimitMinor !== null ? acc.creditLimitMinor.toString() : null,
            billing_cycle_day: acc.billingCycleDay,
            payment_due_day: acc.paymentDueDay,
            icon: acc.icon,
            color: acc.color,
            notes: acc.notes,
            sort_key: acc.sortKey,
          },
        });
      }

      for (const cat of target.categoryRepo.listByLedger(ledger.id, { includeArchived: true })) {
        if (cat.isSystem) {
          continue;
        }
        target.outboxRepo.enqueue({
          scopeType: 'ledger',
          scopeId: ledger.id,
          entity: 'category',
          entityId: cat.id,
          op: 'upsert',
          baseVersion: null,
          hlc: tickPersistedHlc(target.ctx),
          changedFields: ['name', 'kind'],
          payload: {
            ledger_id: ledger.id,
            parent_id: cat.parentId,
            name: cat.name,
            slug: cat.slug,
            kind: cat.kind,
            icon: cat.icon,
            color: cat.color,
            is_system: false,
            sort_key: cat.sortKey,
          },
        });
      }

      const txIds = target.db.driver.getAll<{ id: string }>(
        'SELECT id FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY created_at ASC;',
        [ledger.id],
      );
      for (const { id: txId } of txIds) {
        const stored = target.transactionRepo.getById(ledger.id, assertUuid(txId));
        if (!stored) {
          continue;
        }
        const agg = stored.aggregate;
        target.outboxRepo.enqueue({
          scopeType: 'ledger',
          scopeId: ledger.id,
          entity: 'transaction',
          entityId: agg.id,
          op: 'upsert',
          baseVersion: null,
          hlc: tickPersistedHlc(target.ctx),
          changedFields: ['type', 'status', 'lines'],
          payload: {
            ledger_id: ledger.id,
            type: agg.type,
            status: agg.status,
            occurred_at: new Date(agg.occurredAt).toISOString(),
            local_date: agg.localDate,
            timezone: agg.timezone,
            description: agg.description,
            notes: agg.notes,
            merchant_id: agg.merchantId,
            source: agg.source,
            lines: agg.lines.map((line) => ({
              id: line.id,
              position: line.position,
              role: line.role,
              account_id: line.accountId,
              category_id: line.categoryId,
              amount_minor: line.amountMinor.toString(),
              currency_code: line.currency,
              reporting_currency: line.reportingCurrency,
              fx_rate: line.fxRate,
              fx_rate_source: line.fxRateSource,
              fx_rate_date: line.fxRateDate,
              reporting_amount_minor: line.reportingAmountMinor.toString(),
              memo: line.memo,
            })),
          },
        });
      }

      for (const rec of target.receiptRepo.listByLedger(ledger.id)) {
        target.outboxRepo.enqueue({
          scopeType: 'ledger',
          scopeId: ledger.id,
          entity: 'receipt',
          entityId: rec.id,
          op: 'upsert',
          baseVersion: null,
          hlc: tickPersistedHlc(target.ctx),
          changedFields: ['content_hash', 'mime', 'ocr_status'],
          payload: {
            ledger_id: ledger.id,
            transaction_id: rec.transactionId,
            content_hash: rec.contentHash,
            mime: rec.mime,
            byte_size: rec.byteSize,
            width: rec.width,
            height: rec.height,
            captured_at: new Date(rec.capturedAt).toISOString(),
            ocr_engine: rec.ocrEngine,
            ocr_status: rec.ocrStatus,
            ocr_text: rec.ocrText,
            storage_path: null,
          },
        });
      }
    });

    return counts;
  } finally {
    localRuntime.close();
  }
}
