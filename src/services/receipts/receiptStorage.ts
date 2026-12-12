/**
 * App-private local receipt image storage (ADR-0026).
 *
 * Copies picked/captured receipt images into app-private `Paths.document/pfos-receipts/`,
 * computes a SHA-256 content hash via `@noble/hashes`, enforces a 15 MB safety limit,
 * and supports safe single-file and orphan cleanup without ever touching cloud storage.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Directory, File, Paths } from 'expo-file-system';

import { logger } from '@/lib/logger';

export const MAX_RECEIPT_FILE_BYTES = 15_000_000;
const RECEIPTS_DIR_NAME = 'pfos-receipts';

export type StoredReceiptMime = 'image/jpeg' | 'image/png' | 'image/webp';

export interface StoredReceiptFileInfo {
  readonly localUri: string;
  readonly contentHash: string;
  readonly byteSize: number;
  readonly mime: StoredReceiptMime;
}

export interface ReceiptFileStorage {
  saveFromSourceUri(params: {
    readonly receiptId: string;
    readonly sourceUri: string;
    readonly mimeHint?: string | null;
  }): Promise<StoredReceiptFileInfo>;
  fileExists(localUri: string): Promise<boolean>;
  deleteFile(localUri: string): Promise<void>;
  listAllFileUris(): Promise<string[]>;
}

export function normalizeReceiptMime(mimeHint?: string | null, uri?: string): StoredReceiptMime {
  const lower = (mimeHint ?? '').toLowerCase();
  if (lower.includes('png')) return 'image/png';
  if (lower.includes('webp')) return 'image/webp';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'image/jpeg';

  const cleanUri = (uri ?? '').split('?')[0]?.toLowerCase() ?? '';
  if (cleanUri.endsWith('.png')) return 'image/png';
  if (cleanUri.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function extensionForMime(mime: StoredReceiptMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    default:
      return 'jpg';
  }
}

function sanitizeReceiptFileId(rawId: string): string {
  const clean = rawId.replace(/[^A-Za-z0-9_-]/g, '');
  if (clean.length === 0) {
    throw new Error('Invalid receipt identifier for local storage.');
  }
  return clean;
}

export class ExpoReceiptFileStorage implements ReceiptFileStorage {
  private getReceiptsDir(): Directory {
    const dir = new Directory(Paths.document, RECEIPTS_DIR_NAME);
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true });
    }
    return dir;
  }

  async saveFromSourceUri(params: {
    readonly receiptId: string;
    readonly sourceUri: string;
    readonly mimeHint?: string | null;
  }): Promise<StoredReceiptFileInfo> {
    const sourceFile = new File(params.sourceUri);
    const bytes = await sourceFile.bytes();
    if (bytes.byteLength === 0) {
      throw new Error('Selected receipt image is empty.');
    }
    if (bytes.byteLength > MAX_RECEIPT_FILE_BYTES) {
      throw new Error('Receipt image is larger than the 15 MB offline limit.');
    }

    const mime = normalizeReceiptMime(params.mimeHint, params.sourceUri);
    const ext = extensionForMime(mime);
    const safeId = sanitizeReceiptFileId(params.receiptId);
    const contentHash = bytesToHex(sha256(bytes));

    const dir = this.getReceiptsDir();
    const destFile = new File(dir, `${safeId}.${ext}`);
    if (destFile.exists) {
      destFile.delete();
    }
    destFile.create({ overwrite: true });
    destFile.write(bytes);

    return Object.freeze({
      localUri: destFile.uri,
      contentHash,
      byteSize: bytes.byteLength,
      mime,
    });
  }

  async fileExists(localUri: string): Promise<boolean> {
    try {
      const f = new File(localUri);
      return f.exists;
    } catch {
      return false;
    }
  }

  async deleteFile(localUri: string): Promise<void> {
    try {
      const f = new File(localUri);
      if (f.exists) {
        f.delete();
      }
    } catch (err) {
      logger.warn('receipts.storage', 'delete_file_failed', {
        message: err instanceof Error ? err.message : 'Unable to delete local receipt file',
      });
    }
  }

  async listAllFileUris(): Promise<string[]> {
    try {
      const dir = this.getReceiptsDir();
      if (!dir.exists) return [];
      const entries = dir.list();
      const uris: string[] = [];
      for (const entry of entries) {
        if (entry instanceof File) {
          uris.push(entry.uri);
        }
      }
      return uris;
    } catch {
      return [];
    }
  }
}
