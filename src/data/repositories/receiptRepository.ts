/**
 * Receipt attachment repository (docs/specs/data-model.md §5.7, ADR-0023, ADR-0026).
 *
 * Stores receipt metadata, SHA-256 content hash, on-device OCR text, parsed JSON candidates,
 * and local app-private file URI inside encrypted SQLite (`receipts` table).
 * `storage_path` stays NULL in V1 (zero cloud upload).
 */
import type { Uuid } from '@/core/ids';
import {
  canonicalJsonStringify,
  tickPersistedHlc,
  type RepositoryContext,
} from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export type ReceiptMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type ReceiptOcrStatus = 'pending' | 'done' | 'failed' | 'skipped';

export interface ReceiptRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly transactionId: Uuid | null;
  readonly contentHash: string;
  readonly mime: ReceiptMime;
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
  readonly capturedAt: number;
  readonly ocrEngine: string | null;
  readonly ocrStatus: ReceiptOcrStatus;
  readonly ocrText: string | null;
  readonly parsedJson: string | null;
  readonly parseVersion: number | null;
  readonly storagePath: string | null;
  readonly localUri: string | null;
  readonly localPresent: boolean;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface CreateReceiptInput {
  readonly id?: Uuid;
  readonly ledgerId: Uuid;
  readonly transactionId: Uuid | null;
  readonly contentHash: string;
  readonly mime: ReceiptMime;
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
  readonly capturedAt?: number;
  readonly ocrEngine?: string | null;
  readonly ocrStatus: ReceiptOcrStatus;
  readonly ocrText?: string | null;
  readonly parsedJson?: string | null;
  readonly parseVersion?: number | null;
  readonly localUri: string | null;
  readonly localPresent?: boolean;
}

interface RawReceiptRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  transaction_id: string | null;
  content_hash: string;
  mime: string;
  byte_size: number;
  width: number;
  height: number;
  captured_at: number;
  ocr_engine: string | null;
  ocr_status: string;
  ocr_text: string | null;
  parsed: string | null;
  parse_version: number | null;
  storage_path: string | null;
  local_uri: string | null;
  local_present: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

const MAX_OCR_TEXT_LEN = 20_000;
const MAX_RECEIPT_BYTES = 15_000_000;

function mapRow(row: RawReceiptRow): ReceiptRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    transactionId: row.transaction_id as Uuid | null,
    contentHash: row.content_hash,
    mime: row.mime as ReceiptMime,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    capturedAt: row.captured_at,
    ocrEngine: row.ocr_engine,
    ocrStatus: row.ocr_status as ReceiptOcrStatus,
    ocrText: row.ocr_text,
    parsedJson: row.parsed,
    parseVersion: row.parse_version,
    storagePath: row.storage_path,
    localUri: row.local_uri,
    localPresent: row.local_present === 1,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function serializeReceiptWirePayload(rec: ReceiptRecord, deviceId: Uuid): Record<string, unknown> {
  return {
    id: rec.id,
    ledger_id: rec.ledgerId,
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
    parsed: rec.parsedJson,
    parse_version: rec.parseVersion,
    storage_path: null,
    deleted_at: rec.deletedAt === null ? null : new Date(rec.deletedAt).toISOString(),
    created_at: new Date(rec.createdAt).toISOString(),
    updated_at: new Date(rec.updatedAt).toISOString(),
    origin_device_id: deviceId,
  };
}

export class ReceiptRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  create(input: CreateReceiptInput): ReceiptRecord {
    if (!/^[a-f0-9]{64}$/i.test(input.contentHash)) {
      throw new Error('Receipt contentHash must be a 64-character SHA-256 hex digest.');
    }
    if (
      !Number.isInteger(input.byteSize) ||
      input.byteSize <= 0 ||
      input.byteSize > MAX_RECEIPT_BYTES
    ) {
      throw new RangeError('Receipt image size exceeds allowed bounds (1 byte to 15 MB).');
    }

    const ocrText =
      input.ocrText !== undefined && input.ocrText !== null
        ? input.ocrText.slice(0, MAX_OCR_TEXT_LEN)
        : null;

    return this.ctx.driver.withImmediateTransaction(() => {
      const id = input.id ?? this.ctx.nextUuid();
      const now = this.ctx.nowMs();
      const capturedAt = input.capturedAt ?? now;
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();
      const fieldClock = canonicalJsonStringify({
        transaction_id: { v: 0, h: hlc },
        ocr_status: { v: 0, h: hlc },
      });

      this.ctx.driver.run(
        `INSERT INTO receipts (
           id, ledger_id, transaction_id, content_hash, mime, byte_size, width, height,
           captured_at, ocr_engine, ocr_status, ocr_text, parsed, parse_version,
           storage_path, local_uri, local_present, deleted_at,
           created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 0, ?, ?, ?);`,
        [
          id,
          input.ledgerId,
          input.transactionId,
          input.contentHash.toLowerCase(),
          input.mime,
          input.byteSize,
          Math.max(0, Math.trunc(input.width)),
          Math.max(0, Math.trunc(input.height)),
          capturedAt,
          input.ocrEngine ?? null,
          input.ocrStatus,
          ocrText,
          input.parsedJson ?? null,
          input.parseVersion ?? null,
          input.localUri,
          (input.localPresent ?? input.localUri !== null) ? 1 : 0,
          now,
          now,
          fieldClock,
          mutationId,
          this.ctx.deviceId,
        ],
      );

      const created = this.getById(input.ledgerId, id, { includeDeleted: true })!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: input.ledgerId,
        entity: 'receipt',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: [
          'transaction_id',
          'content_hash',
          'mime',
          'byte_size',
          'ocr_engine',
          'ocr_status',
          'ocr_text',
          'parsed',
          'parse_version',
        ],
        payload: serializeReceiptWirePayload(created, this.ctx.deviceId),
      });

      return created;
    });
  }

  getById(
    ledgerId: Uuid,
    receiptId: Uuid,
    options?: { readonly includeDeleted?: boolean },
  ): ReceiptRecord | null {
    const sql = options?.includeDeleted
      ? 'SELECT * FROM receipts WHERE ledger_id = ? AND id = ?;'
      : 'SELECT * FROM receipts WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;';
    const row = this.ctx.driver.getFirst<RawReceiptRow>(sql, [ledgerId, receiptId]);
    return row ? mapRow(row) : null;
  }

  getActiveByTransactionId(ledgerId: Uuid, transactionId: Uuid): ReceiptRecord | null {
    const row = this.ctx.driver.getFirst<RawReceiptRow>(
      `SELECT * FROM receipts
       WHERE ledger_id = ? AND transaction_id = ? AND deleted_at IS NULL
       ORDER BY captured_at DESC, created_at DESC
       LIMIT 1;`,
      [ledgerId, transactionId],
    );
    return row ? mapRow(row) : null;
  }

  listByLedger(ledgerId: Uuid, options?: { readonly includeDeleted?: boolean }): ReceiptRecord[] {
    const sql = options?.includeDeleted
      ? 'SELECT * FROM receipts WHERE ledger_id = ? ORDER BY captured_at DESC, created_at DESC;'
      : 'SELECT * FROM receipts WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY captured_at DESC, created_at DESC;';
    return this.ctx.driver.getAll<RawReceiptRow>(sql, [ledgerId]).map(mapRow);
  }

  updateStoragePath(ledgerId: Uuid, receiptId: Uuid, storagePath: string): ReceiptRecord | null {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, receiptId, { includeDeleted: false });
      if (!existing) {
        return null;
      }
      const now = this.ctx.nowMs();
      const mutationId = this.ctx.nextUuid();
      const hlc = tickPersistedHlc(this.ctx);
      this.ctx.driver.run(
        `UPDATE receipts SET storage_path = ?, updated_at = ?, last_mutation_id = ?
         WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;`,
        [storagePath, now, mutationId, ledgerId, receiptId],
      );
      if (this.outbox) {
        this.outbox.enqueue({
          mutationId,
          scopeType: 'ledger',
          scopeId: ledgerId,
          entity: 'receipt',
          entityId: receiptId,
          op: 'upsert',
          baseVersion: existing.version,
          hlc,
          changedFields: ['storage_path'],
          payload: {
            ledger_id: ledgerId,
            transaction_id: existing.transactionId,
            content_hash: existing.contentHash,
            mime: existing.mime,
            byte_size: existing.byteSize,
            width: existing.width,
            height: existing.height,
            captured_at: new Date(existing.capturedAt).toISOString(),
            ocr_engine: existing.ocrEngine,
            ocr_status: existing.ocrStatus,
            ocr_text: existing.ocrText,
            parsed: existing.parsedJson ? JSON.parse(existing.parsedJson) : null,
            parse_version: existing.parseVersion,
            storage_path: storagePath,
            updated_at: new Date(now).toISOString(),
          },
        });
      }
      return this.getById(ledgerId, receiptId, { includeDeleted: true });
    });
  }

  softDelete(ledgerId: Uuid, receiptId: Uuid): ReceiptRecord | null {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, receiptId, { includeDeleted: true });
      if (!existing) {
        return null;
      }
      if (existing.deletedAt !== null) {
        return existing;
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `UPDATE receipts
         SET deleted_at = ?, local_uri = NULL, local_present = 0, updated_at = ?,
             last_mutation_id = ?, origin_device_id = ?
         WHERE ledger_id = ? AND id = ?;`,
        [now, now, mutationId, this.ctx.deviceId, ledgerId, receiptId],
      );

      const updated = this.getById(ledgerId, receiptId, { includeDeleted: true })!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'receipt',
        entityId: receiptId,
        op: 'delete',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields: ['deleted_at'],
        payload: serializeReceiptWirePayload(updated, this.ctx.deviceId),
      });

      return updated;
    });
  }

  /**
   * Soft-deletes all active receipts linked to a transaction and returns the local URIs
   * that should be removed from app-private disk storage after the transaction commits.
   */
  softDeleteByTransactionId(ledgerId: Uuid, transactionId: Uuid): string[] {
    const urisToClean: string[] = [];
    this.ctx.driver.withImmediateTransaction(() => {
      const rows = this.ctx.driver.getAll<RawReceiptRow>(
        'SELECT * FROM receipts WHERE ledger_id = ? AND transaction_id = ? AND deleted_at IS NULL;',
        [ledgerId, transactionId],
      );
      for (const row of rows) {
        if (row.local_uri) {
          urisToClean.push(row.local_uri);
        }
        this.softDelete(ledgerId, row.id as Uuid);
      }
    });
    return urisToClean;
  }
}
