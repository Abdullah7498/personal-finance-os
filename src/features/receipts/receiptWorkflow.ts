/**
 * Offline receipt capture, app-private persistence, and on-device OCR orchestration (M6 Stage 6).
 *
 * Bridges `src/services/receipts/` (camera/gallery picker, Expo FileSystem storage, ML Kit/Vision OCR)
 * with `src/domain/receipts/` (deterministic bigint parser) and `src/data/` (`LocalFinanceRuntime`).
 * Strictly offline, $0, zero cloud upload, never auto-commits transactions.
 */
import type { CurrencyCode } from '@/core/currency';
import type { Uuid } from '@/core/ids';
import type { ReceiptMime, ReceiptOcrStatus } from '@/data/repositories';
import {
  parseReceiptDocument,
  RECEIPT_PARSE_VERSION,
  serializeParsedReceipt,
  type ParsedReceiptCandidate,
} from '@/domain/receipts';
import {
  ExpoOnDeviceOcrEngine,
  ExpoReceiptFileStorage,
  ExpoReceiptImagePicker,
  type OcrEngine,
  type ReceiptFileStorage,
  type ReceiptImagePickerAdapter,
} from '@/services/receipts';

export interface ReceiptWorkflowDeps {
  readonly picker?: ReceiptImagePickerAdapter;
  readonly storage?: ReceiptFileStorage;
  readonly ocrEngine?: OcrEngine;
}

export interface StagedReceipt {
  readonly receiptId: Uuid;
  readonly localUri: string;
  readonly contentHash: string;
  readonly byteSize: number;
  readonly mime: ReceiptMime;
  readonly width: number;
  readonly height: number;
  readonly ocrEngine: string | null;
  readonly ocrStatus: ReceiptOcrStatus;
  readonly ocrText: string | null;
  readonly parsed: ParsedReceiptCandidate | null;
  readonly parsedJson: string | null;
  readonly parseVersion: number | null;
  readonly ocrNotice: string | null;
}

export type CaptureAndScanResult =
  | { readonly status: 'ready'; readonly staged: StagedReceipt }
  | { readonly status: 'cancelled' }
  | { readonly status: 'permission_denied'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

function resolveReceiptDeps(deps?: ReceiptWorkflowDeps): {
  readonly picker: ReceiptImagePickerAdapter;
  readonly storage: ReceiptFileStorage;
  readonly ocrEngine: OcrEngine;
} {
  return {
    picker: deps?.picker ?? new ExpoReceiptImagePicker(),
    storage: deps?.storage ?? new ExpoReceiptFileStorage(),
    ocrEngine: deps?.ocrEngine ?? new ExpoOnDeviceOcrEngine(),
  };
}

export function hasAnyReceiptSuggestion(parsed: ParsedReceiptCandidate | null): boolean {
  if (!parsed) return false;
  return parsed.totalMinor !== null || parsed.merchant !== null || parsed.date !== null;
}

export function formatReceiptFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  const tenthsMb = Math.round((bytes * 10) / (1024 * 1024));
  const whole = Math.floor(tenthsMb / 10);
  const frac = tenthsMb % 10;
  return `${whole}.${frac} MB`;
}

/**
 * Captures or picks a receipt photo, persists it into app-private storage, and runs free
 * on-device OCR extraction without modifying any ledger state.
 */
export async function captureAndScanReceipt(params: {
  readonly mode: 'camera' | 'library';
  readonly defaultCurrency: CurrencyCode;
  readonly nextReceiptId: () => Uuid;
  readonly deps?: ReceiptWorkflowDeps;
}): Promise<CaptureAndScanResult> {
  const { picker, storage, ocrEngine } = resolveReceiptDeps(params.deps);

  let pickedResult;
  try {
    pickedResult =
      params.mode === 'camera' ? await picker.captureFromCamera() : await picker.pickFromLibrary();
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Unable to open camera or photo library.',
    };
  }

  if (pickedResult.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (pickedResult.status === 'permission_denied') {
    return { status: 'permission_denied', message: pickedResult.message };
  }

  const receiptId = params.nextReceiptId();
  let storedFile;
  try {
    storedFile = await storage.saveFromSourceUri({
      receiptId,
      sourceUri: pickedResult.image.uri,
      mimeHint: pickedResult.image.mimeType,
    });
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Unable to store receipt photo locally.',
    };
  }

  // Run on-device OCR gracefully: failures or blurry images NEVER block attaching the receipt.
  let ocrStatus: ReceiptOcrStatus = 'skipped';
  let ocrEngineId: string | null = ocrEngine.engineId;
  let ocrText: string | null = null;
  let parsed: ParsedReceiptCandidate | null = null;
  let parsedJson: string | null = null;
  let parseVersion: number | null = null;
  let ocrNotice: string | null = null;

  if (!ocrEngine.isSupported) {
    ocrStatus = 'skipped';
    ocrEngineId = null;
    ocrNotice =
      'On-device OCR is unavailable on this build. Receipt attached — enter details manually.';
  } else {
    try {
      let doc;
      try {
        // Android ML Kit resolves the picker's cache/content URI directly without FileProvider issues;
        // fall back to the saved app-private URI if the picker URI is no longer readable.
        doc = await ocrEngine.recognize(pickedResult.image.uri);
      } catch {
        doc = await ocrEngine.recognize(storedFile.localUri);
      }
      ocrEngineId = doc.engine;
      ocrText = doc.fullText.length > 0 ? doc.fullText.slice(0, 20_000) : null;
      parsed = parseReceiptDocument(doc, params.defaultCurrency);
      parseVersion = RECEIPT_PARSE_VERSION;
      parsedJson = JSON.stringify(serializeParsedReceipt(parsed));
      ocrStatus = 'done';

      if (!hasAnyReceiptSuggestion(parsed)) {
        ocrNotice =
          'No clear total, merchant, or date detected. Receipt attached — enter details manually.';
      }
    } catch {
      ocrStatus = 'failed';
      ocrNotice =
        'Could not scan text from this photo on device. Receipt attached — enter details manually.';
    }
  }

  return {
    status: 'ready',
    staged: Object.freeze({
      receiptId,
      localUri: storedFile.localUri,
      contentHash: storedFile.contentHash,
      byteSize: storedFile.byteSize,
      mime: storedFile.mime,
      width: pickedResult.image.width,
      height: pickedResult.image.height,
      ocrEngine: ocrEngineId,
      ocrStatus,
      ocrText,
      parsed,
      parsedJson,
      parseVersion,
      ocrNotice,
    }),
  };
}

export async function discardStagedReceiptFile(
  localUri: string,
  deps?: ReceiptWorkflowDeps,
): Promise<void> {
  const { storage } = resolveReceiptDeps(deps);
  await storage.deleteFile(localUri);
}

export async function cleanupReceiptFiles(
  localUris: readonly string[],
  deps?: ReceiptWorkflowDeps,
): Promise<void> {
  if (localUris.length === 0) return;
  const { storage } = resolveReceiptDeps(deps);
  for (const uri of localUris) {
    await storage.deleteFile(uri);
  }
}

export async function checkReceiptFilePresent(
  localUri: string | null,
  deps?: ReceiptWorkflowDeps,
): Promise<boolean> {
  if (!localUri) return false;
  const { storage } = resolveReceiptDeps(deps);
  return storage.fileExists(localUri);
}
