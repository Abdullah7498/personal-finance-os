import { Directory, File, Paths } from 'expo-file-system';

import type { Uuid } from '@/core/ids';
import type { LocalFinanceRuntime } from '@/data/localRuntime';
import { logger } from '@/lib/logger';
import { getSupabaseEnvConfig } from '@/services/auth';

export interface PresignedReceiptResponse {
  readonly url: string;
  readonly method: 'PUT' | 'GET';
  readonly objectKey: string;
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
  readonly receiptId: string;
  readonly mime?: string | null;
  readonly contentHash?: string | null;
}

export interface ReceiptSyncResult {
  readonly uploadedCount: number;
  readonly downloadedCount: number;
}

export interface ReceiptSyncFileIO {
  readBytes(localUri: string): Promise<Uint8Array | null>;
  writeUserReceiptBytes(params: {
    readonly userId: string;
    readonly receiptId: string;
    readonly ext: 'jpg' | 'jpeg' | 'png' | 'webp';
    readonly bytes: Uint8Array;
  }): Promise<string>;
}

const defaultReceiptSyncFileIO: ReceiptSyncFileIO = {
  async readBytes(localUri: string): Promise<Uint8Array | null> {
    try {
      const file = new File(localUri);
      if (!file.exists) {
        return null;
      }
      return await file.bytes();
    } catch {
      return null;
    }
  },
  async writeUserReceiptBytes(params): Promise<string> {
    const dir = new Directory(Paths.document, 'pfos_receipts', params.userId.toLowerCase());
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true });
    }
    const target = new File(dir, `${params.receiptId.toLowerCase()}.${params.ext}`);
    target.write(params.bytes);
    return target.uri;
  },
};

function extensionFromMime(mime: string | null | undefined): 'jpg' | 'jpeg' | 'png' | 'webp' {
  const normalized = (mime ?? '').toLowerCase();
  if (normalized.includes('png')) {
    return 'png';
  }
  if (normalized.includes('webp')) {
    return 'webp';
  }
  return 'jpg';
}

export function expectedUserReceiptStoragePath(
  userId: string,
  receiptId: string,
  mime?: string | null,
): string {
  const ext = extensionFromMime(mime);
  return `users/${userId.toLowerCase()}/receipts/${receiptId.toLowerCase()}.${ext}`;
}

export async function requestReceiptPresignedUrl(params: {
  readonly accessToken: string;
  readonly receiptId: string;
  readonly action: 'upload' | 'download';
  readonly ext?: 'jpg' | 'jpeg' | 'png' | 'webp';
  readonly fetchImpl?: typeof fetch;
}): Promise<PresignedReceiptResponse> {
  const env = getSupabaseEnvConfig();
  if (!env) {
    throw new Error('Supabase configuration is missing.');
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const res = await fetchImpl(`${env.url}/functions/v1/receipt-presign`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      apikey: env.key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      receiptId: params.receiptId,
      action: params.action,
      ...(params.ext ? { ext: params.ext } : {}),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<PresignedReceiptResponse> & {
    error?: string;
    message?: string;
  };
  if (!res.ok || !body.url || !body.objectKey) {
    throw new Error(body.message ?? body.error ?? `receipt-presign failed (${res.status})`);
  }
  return body as PresignedReceiptResponse;
}

/**
 * Uploads local-only receipt images to Cloudflare R2 via short-lived presigned PUT URLs
 * and enqueues the resulting `users/{uid}/receipts/{id}.{ext}` storage_path to the outbox.
 */
export async function syncLocalReceiptsToR2(params: {
  readonly runtime: LocalFinanceRuntime;
  readonly ledgerId: Uuid;
  readonly userId: string;
  readonly accessToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly fileIO?: ReceiptSyncFileIO;
}): Promise<number> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const fileIO = params.fileIO ?? defaultReceiptSyncFileIO;
  const receipts = params.runtime.receiptRepo.listByLedger(params.ledgerId);
  const expectedPrefix = `users/${params.userId.toLowerCase()}/receipts/`;
  let uploadedCount = 0;

  for (const receipt of receipts) {
    if (receipt.storagePath && receipt.storagePath.startsWith(expectedPrefix)) {
      continue;
    }
    if (!receipt.localUri || !receipt.localPresent) {
      continue;
    }

    const bytes = await fileIO.readBytes(receipt.localUri);
    if (!bytes || bytes.length === 0) {
      continue;
    }

    try {
      const ext = extensionFromMime(receipt.mime);
      const presigned = await requestReceiptPresignedUrl({
        accessToken: params.accessToken,
        receiptId: receipt.id,
        action: 'upload',
        ext,
        fetchImpl,
      });

      const bodyBytes = new Uint8Array(bytes).slice().buffer;
      const putRes = await fetchImpl(presigned.url, {
        method: 'PUT',
        headers: {
          'Content-Type': receipt.mime || 'image/jpeg',
        },
        body: bodyBytes,
      });
      if (!putRes.ok) {
        logger.warn('sync.receipt', 'r2_upload_failed', {
          status: putRes.status,
          receiptId: receipt.id,
        });
        continue;
      }

      params.runtime.receiptRepo.updateStoragePath(
        params.ledgerId,
        receipt.id as Uuid,
        presigned.objectKey,
      );
      uploadedCount += 1;
    } catch (err) {
      logger.warn('sync.receipt', 'r2_upload_error', {
        receiptId: receipt.id,
        message: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  return uploadedCount;
}

/**
 * Hydrates missing remote receipt files from Cloudflare R2 via presigned GET URLs
 * into per-user app-private storage (surviving reinstalls and multi-device login).
 */
export async function hydrateRemoteReceiptsFromR2(params: {
  readonly runtime: LocalFinanceRuntime;
  readonly ledgerId: Uuid;
  readonly userId: string;
  readonly accessToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly fileIO?: ReceiptSyncFileIO;
}): Promise<number> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const fileIO = params.fileIO ?? defaultReceiptSyncFileIO;
  const receipts = params.runtime.receiptRepo.listByLedger(params.ledgerId);
  const expectedPrefix = `users/${params.userId.toLowerCase()}/receipts/`;
  let downloadedCount = 0;

  for (const receipt of receipts) {
    if (!receipt.storagePath || !receipt.storagePath.startsWith(expectedPrefix)) {
      continue;
    }

    if (receipt.localUri && receipt.localPresent) {
      const existing = await fileIO.readBytes(receipt.localUri);
      if (existing && existing.length > 0) {
        continue;
      }
    }

    try {
      const presigned = await requestReceiptPresignedUrl({
        accessToken: params.accessToken,
        receiptId: receipt.id,
        action: 'download',
        fetchImpl,
      });

      const getRes = await fetchImpl(presigned.url, { method: 'GET' });
      if (!getRes.ok) {
        logger.warn('sync.receipt', 'r2_download_failed', {
          status: getRes.status,
          receiptId: receipt.id,
        });
        continue;
      }
      const buffer = await getRes.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.length > 0) {
        const ext = extensionFromMime(receipt.mime);
        const localUri = await fileIO.writeUserReceiptBytes({
          userId: params.userId,
          receiptId: receipt.id,
          ext,
          bytes,
        });
        params.runtime.db.driver.run(
          'UPDATE receipts SET local_uri = ?, local_present = 1 WHERE ledger_id = ? AND id = ?;',
          [localUri, params.ledgerId, receipt.id],
        );
        downloadedCount += 1;
      }
    } catch (err) {
      logger.warn('sync.receipt', 'r2_download_error', {
        receiptId: receipt.id,
        message: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  return downloadedCount;
}
