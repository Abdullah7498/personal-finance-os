import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

import {
  exportRuntimeToBackupSnapshot,
  LOCAL_BACKUP_SCHEMA_VERSION,
  restoreRuntimeFromBackupSnapshot,
} from '@/data/backupBridge';
import { openLocalFinanceRuntime, type LocalFinanceRuntime } from '@/data/localRuntime';
import { FinanceProvider } from '@/features/finance/FinanceProvider';
import { ReceiptScanScreen } from '@/features/receipts/ReceiptScanScreen';
import type { ReceiptWorkflowDeps } from '@/features/receipts/receiptWorkflow';
import { AddTransactionScreen } from '@/features/transactions/AddTransactionScreen';
import { TransactionDetailScreen } from '@/features/transactions/TransactionDetailScreen';
import { normalizeOcrLines, type OcrDocument } from '@/domain/receipts';
import type {
  OcrEngine,
  ReceiptCaptureResult,
  ReceiptFileStorage,
  ReceiptImagePickerAdapter,
  StoredReceiptFileInfo,
} from '@/services/receipts';
import {
  FsDatabaseFileInspector,
  InMemorySecureKeyStore,
  NodeSqliteTestDriver,
} from '../helpers/nodeSqliteDriver';

const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockRouteParams: Record<string, string> = {};

jest.mock('expo-router', () => ({
  useRouter: () => ({
    back: mockBack,
    push: mockPush,
    replace: mockReplace,
  }),
  useLocalSearchParams: () => mockRouteParams,
}));

class InMemoryReceiptStorage implements ReceiptFileStorage {
  readonly files = new Map<string, Uint8Array>();

  async saveFromSourceUri(params: {
    readonly receiptId: string;
    readonly sourceUri: string;
    readonly mimeHint?: string | null;
  }): Promise<StoredReceiptFileInfo> {
    const fakeBytes = new TextEncoder().encode(`JPEG:${params.sourceUri}:${params.receiptId}`);
    const localUri = `file:///sandbox/pfos-receipts/${params.receiptId}.jpg`;
    this.files.set(localUri, fakeBytes);
    return {
      localUri,
      contentHash: bytesToHex(sha256(fakeBytes)),
      byteSize: fakeBytes.byteLength,
      mime: 'image/jpeg',
    };
  }

  async fileExists(localUri: string): Promise<boolean> {
    return this.files.has(localUri);
  }

  async deleteFile(localUri: string): Promise<void> {
    this.files.delete(localUri);
  }

  async listAllFileUris(): Promise<string[]> {
    return [...this.files.keys()];
  }
}

function deterministicRandomBytes(seedStart = 11) {
  let counter = seedStart;
  return (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      counter = (counter + 17) & 0xff;
      out[i] = counter;
    }
    return out;
  };
}

const tempDirs: string[] = [];

async function createSeededRuntime(): Promise<LocalFinanceRuntime> {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfos-stage6-'));
  tempDirs.push(baseDir);
  const keyStore = new InMemorySecureKeyStore();
  const inspector = new FsDatabaseFileInspector(baseDir);
  const keyRegistry = new Map<string, string>();
  const runtime = await openLocalFinanceRuntime({
    driverFactory: (dbName) =>
      new NodeSqliteTestDriver(dbName, { baseDir, simulateSqlCipher: true, keyRegistry }),
    keyStore,
    fileInspector: inspector,
    randomBytes: deterministicRandomBytes(),
    requireSqlCipher: true,
    nowMs: () => Date.UTC(2026, 11, 12, 10, 0, 0),
  });
  runtime.seedDemoData();
  return runtime;
}

describe('Offline Receipt Attachment & On-Device OCR Integration (M6 Stage 6)', () => {
  beforeEach(() => {
    mockBack.mockReset();
    mockPush.mockReset();
    mockReplace.mockReset();
    mockRouteParams = {};
  });

  afterAll(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('scans receipt on device, surfaces suggestions without auto-posting, applies safely, and saves linked receipt', async () => {
    const runtime = await createSeededRuntime();
    const storage = new InMemoryReceiptStorage();

    const picker: ReceiptImagePickerAdapter = {
      captureFromCamera: async (): Promise<ReceiptCaptureResult> => ({ status: 'cancelled' }),
      pickFromLibrary: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: 'file:///cache/imtiaz-receipt.jpg',
          width: 1080,
          height: 1920,
          mimeType: 'image/jpeg',
        },
      }),
    };

    const ocrEngine: OcrEngine = {
      engineId: 'test-mlkit-v2',
      isSupported: true,
      async recognize(): Promise<OcrDocument> {
        const lines = normalizeOcrLines([
          'AL-FATAH SUPERSTORE',
          'Date: 11/12/2026',
          'Subtotal 2,000.00',
          'GRAND TOTAL Rs. 2,350.00',
        ]);
        return { engine: 'test-mlkit-v2', lines, fullText: lines.join('\n') };
      },
    };

    const receiptDeps: ReceiptWorkflowDeps = { picker, storage, ocrEngine };

    await render(
      <FinanceProvider runtimeFactory={async () => runtime} receiptDeps={receiptDeps}>
        <AddTransactionScreen />
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Choose receipt photo')).toBeTruthy();
    });

    const initialTxCount = runtime.getSnapshot().transactions.length;

    await fireEvent.press(screen.getByLabelText('Choose receipt photo'));

    // Suggestions appear for user review; transaction is NOT auto-saved
    await waitFor(() => {
      expect(screen.getByText('Detected from receipt')).toBeTruthy();
      expect(screen.getByText('Total: Rs 2,350')).toBeTruthy();
      expect(screen.getByText('AL-FATAH SUPERSTORE')).toBeTruthy();
      expect(screen.getByText('2026-12-11')).toBeTruthy();
    });
    expect(runtime.getSnapshot().transactions.length).toBe(initialTxCount);
    expect(storage.files.size).toBe(1);

    // Apply suggestions explicitly
    await fireEvent.press(screen.getByLabelText('Apply suggested fields'));

    expect(screen.getByDisplayValue('AL-FATAH SUPERSTORE')).toBeTruthy();
    expect(screen.getByDisplayValue('2026-12-11')).toBeTruthy();

    // Save expense
    await fireEvent.press(screen.getByText('Save expense'));

    await waitFor(() => {
      expect(mockBack).toHaveBeenCalled();
    });

    const updated = runtime.getSnapshot();
    expect(updated.transactions.length).toBe(initialTxCount + 1);
    const savedTx = updated.transactions.find(
      (t) => t.aggregate.description === 'AL-FATAH SUPERSTORE',
    );
    expect(savedTx).toBeDefined();
    expect(savedTx!.aggregate.source).toBe('receipt');
    expect(savedTx!.aggregate.localDate).toBe('2026-12-11');
    expect(savedTx!.aggregate.lines[0]!.amountMinor).toBe(-235_000n);

    const attached = updated.receiptsByTransactionId.get(savedTx!.aggregate.id);
    expect(attached).toBeDefined();
    expect(attached!.ocrStatus).toBe('done');
    expect(attached!.storagePath).toBeNull();
    expect(attached!.localPresent).toBe(true);
    expect(attached!.localUri).toBeTruthy();
    expect(storage.files.has(attached!.localUri!)).toBe(true);

    runtime.close();
  });

  test('never silently overwrites user-edited fields and cleans up discarded staged files on close', async () => {
    const runtime = await createSeededRuntime();
    const storage = new InMemoryReceiptStorage();
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

    const picker: ReceiptImagePickerAdapter = {
      captureFromCamera: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: 'file:///cache/camera-shot.jpg',
          width: 800,
          height: 1200,
          mimeType: 'image/jpeg',
        },
      }),
      pickFromLibrary: async (): Promise<ReceiptCaptureResult> => ({ status: 'cancelled' }),
    };

    const ocrEngine: OcrEngine = {
      engineId: 'test-mlkit-v2',
      isSupported: true,
      async recognize(): Promise<OcrDocument> {
        const lines = ['CAFE AYLANTO', 'GRAND TOTAL Rs. 4,500.00'];
        return { engine: 'test-mlkit-v2', lines, fullText: lines.join('\n') };
      },
    };

    await render(
      <FinanceProvider
        runtimeFactory={async () => runtime}
        receiptDeps={{ picker, storage, ocrEngine }}
      >
        <AddTransactionScreen />
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Description or merchant (optional)')).toBeTruthy();
    });

    // User manually enters description & amount first
    await fireEvent.changeText(
      screen.getByPlaceholderText('Description or merchant (optional)'),
      'My manual lunch',
    );
    await fireEvent.press(screen.getByLabelText('5'));
    await fireEvent.press(screen.getByLabelText('0'));
    await fireEvent.press(screen.getByLabelText('0'));

    // Now scan receipt
    await fireEvent.press(screen.getByLabelText('Take receipt photo'));

    await waitFor(() => {
      expect(screen.getByText('Detected from receipt')).toBeTruthy();
    });

    // Pressing Apply all must prompt confirmation instead of silently overwriting user edits
    await fireEvent.press(screen.getByLabelText('Apply suggested fields'));
    expect(alertSpy).toHaveBeenCalledWith(
      'Overwrite edited fields?',
      expect.stringContaining('amount, description'),
      expect.any(Array),
    );
    expect(screen.getByDisplayValue('My manual lunch')).toBeTruthy();

    // Closing without saving cleans up staged file from app-private disk
    expect(storage.files.size).toBe(1);
    await fireEvent.press(screen.getByLabelText('Close'));
    await waitFor(() => {
      expect(storage.files.size).toBe(0);
    });

    alertSpy.mockRestore();
    runtime.close();
  });

  test('handles blurry/failing OCR gracefully without blocking receipt attachment or manual entry', async () => {
    const runtime = await createSeededRuntime();
    const storage = new InMemoryReceiptStorage();

    const picker: ReceiptImagePickerAdapter = {
      captureFromCamera: async (): Promise<ReceiptCaptureResult> => ({ status: 'cancelled' }),
      pickFromLibrary: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: 'file:///cache/blurry.jpg',
          width: 600,
          height: 800,
          mimeType: 'image/jpeg',
        },
      }),
    };

    const failingOcr: OcrEngine = {
      engineId: 'test-mlkit-v2',
      isSupported: true,
      async recognize(): Promise<OcrDocument> {
        throw new Error('Model unavailable offline');
      },
    };

    await render(
      <FinanceProvider
        runtimeFactory={async () => runtime}
        receiptDeps={{ picker, storage, ocrEngine: failingOcr }}
      >
        <AddTransactionScreen />
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Choose receipt photo')).toBeTruthy();
    });

    await fireEvent.press(screen.getByLabelText('Choose receipt photo'));

    await waitFor(() => {
      expect(
        screen.getByText(
          'Could not scan text from this photo on device. Receipt attached — enter details manually.',
        ),
      ).toBeTruthy();
    });

    // Manual entry still succeeds with receipt attached
    await fireEvent.press(screen.getByLabelText('9'));
    await fireEvent.press(screen.getByLabelText('5'));
    await fireEvent.press(screen.getByLabelText('0'));
    await fireEvent.changeText(
      screen.getByPlaceholderText('Description or merchant (optional)'),
      'Blurry bakery slip',
    );

    await fireEvent.press(screen.getByText('Save expense'));

    await waitFor(() => {
      expect(mockBack).toHaveBeenCalled();
    });

    const tx = runtime
      .getSnapshot()
      .transactions.find((t) => t.aggregate.description === 'Blurry bakery slip');
    expect(tx).toBeDefined();
    const rec = runtime.getSnapshot().receiptsByTransactionId.get(tx!.aggregate.id);
    expect(rec?.ocrStatus).toBe('failed');
    expect(storage.files.size).toBe(1);

    runtime.close();
  });

  test('supports attaching, replacing, removing receipts on TransactionDetail and cleans up files on delete & backup round-trip', async () => {
    const runtime = await createSeededRuntime();
    const storage = new InMemoryReceiptStorage();
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_title, _msg, buttons) => {
      const destructive = buttons?.find((b) => b.style === 'destructive');
      destructive?.onPress?.();
    });

    const targetTx = runtime
      .getSnapshot()
      .transactions.find((t) => t.aggregate.description === 'Imtiaz Super Market')!;
    mockRouteParams = { id: targetTx.aggregate.id };

    let pickCount = 0;
    const picker: ReceiptImagePickerAdapter = {
      captureFromCamera: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: `file:///cache/detail-cam-${++pickCount}.jpg`,
          width: 1000,
          height: 1400,
          mimeType: 'image/jpeg',
        },
      }),
      pickFromLibrary: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: `file:///cache/detail-lib-${++pickCount}.jpg`,
          width: 1000,
          height: 1400,
          mimeType: 'image/jpeg',
        },
      }),
    };

    const ocrEngine: OcrEngine = {
      engineId: 'test-mlkit-v2',
      isSupported: true,
      async recognize(): Promise<OcrDocument> {
        const lines = ['IMTIAZ SUPER MARKET', 'GRAND TOTAL Rs. 14,650.00'];
        return { engine: 'test-mlkit-v2', lines, fullText: lines.join('\n') };
      },
    };

    await render(
      <FinanceProvider
        runtimeFactory={async () => runtime}
        receiptDeps={{ picker, storage, ocrEngine }}
      >
        <TransactionDetailScreen />
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('No receipt attached')).toBeTruthy();
    });

    // 1. Attach receipt
    await fireEvent.press(screen.getByLabelText('Choose receipt photo'));

    await waitFor(() => {
      expect(screen.getByText('Local receipt photo')).toBeTruthy();
      expect(screen.getByLabelText('Show extracted OCR text')).toBeTruthy();
    });
    const firstReceipt = runtime.getSnapshot().receiptsByTransactionId.get(targetTx.aggregate.id)!;
    expect(storage.files.size).toBe(1);
    expect(storage.files.has(firstReceipt.localUri!)).toBe(true);

    // 2. Replace receipt — old local file must be deleted!
    await fireEvent.press(screen.getByLabelText('Replace receipt from camera'));

    await waitFor(() => {
      const current = runtime.getSnapshot().receiptsByTransactionId.get(targetTx.aggregate.id)!;
      expect(current.id).not.toBe(firstReceipt.id);
    });
    expect(storage.files.size).toBe(1);
    expect(storage.files.has(firstReceipt.localUri!)).toBe(false);

    // 3. Export & restore backup preserves receipt metadata with localPresent=false (ADR-0026)
    const exported = exportRuntimeToBackupSnapshot(runtime);
    expect(exported.schemaVersion).toBe(LOCAL_BACKUP_SCHEMA_VERSION);
    const freshRuntime = await createSeededRuntime();
    restoreRuntimeFromBackupSnapshot(freshRuntime, exported);
    const restoredReceipt = freshRuntime
      .getSnapshot()
      .receiptsByTransactionId.get(targetTx.aggregate.id);
    expect(restoredReceipt).toBeDefined();
    expect(restoredReceipt!.ocrText).toContain('IMTIAZ SUPER MARKET');
    expect(restoredReceipt!.localPresent).toBe(false);
    expect(restoredReceipt!.localUri).toBeNull();
    freshRuntime.close();

    // 4. Remove receipt — cleans up file and SQLite link
    await fireEvent.press(screen.getByLabelText('Remove receipt'));

    await waitFor(() => {
      expect(screen.getByText('No receipt attached')).toBeTruthy();
    });
    expect(storage.files.size).toBe(0);
    expect(runtime.getSnapshot().receiptsByTransactionId.has(targetTx.aggregate.id)).toBe(false);

    // 5. Re-attach and delete transaction — local receipt file must be deleted!
    await fireEvent.press(screen.getByLabelText('Choose receipt photo'));
    await waitFor(() => {
      expect(storage.files.size).toBe(1);
    });

    await fireEvent.press(screen.getByText('Delete transaction'));
    await waitFor(() => {
      expect(storage.files.size).toBe(0);
    });

    alertSpy.mockRestore();
    runtime.close();
  });

  test('Scan Receipt -> Draft Transaction -> Approve & Save commits only after explicit approval and cleans up on Discard', async () => {
    const runtime = await createSeededRuntime();
    const storage = new InMemoryReceiptStorage();

    const picker: ReceiptImagePickerAdapter = {
      captureFromCamera: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: 'file:///cache/shell-receipt.jpg',
          width: 1080,
          height: 1920,
          mimeType: 'image/jpeg',
        },
      }),
      pickFromLibrary: async (): Promise<ReceiptCaptureResult> => ({
        status: 'picked',
        image: {
          uri: 'file:///cache/imtiaz-draft.jpg',
          width: 1080,
          height: 1920,
          mimeType: 'image/jpeg',
        },
      }),
    };

    const ocrEngine: OcrEngine = {
      engineId: 'test-mlkit-v2',
      isSupported: true,
      async recognize(uri: string): Promise<OcrDocument> {
        if (uri.includes(runtime.ledgerId) || storage.files.size === 1) {
          const lines = normalizeOcrLines([
            'IMTIAZ SUPER MARKET',
            'Date: 12/12/2026',
            'GRAND TOTAL Rs. 2,450.00',
          ]);
          return { engine: 'test-mlkit-v2', lines, fullText: lines.join('\n') };
        }
        const lines = normalizeOcrLines([
          'SHELL SERVICE STATION',
          'Date: 11/12/2026',
          'NET PAYABLE PKR 3,200/-',
        ]);
        return { engine: 'test-mlkit-v2', lines, fullText: lines.join('\n') };
      },
    };

    const beforeSnap = runtime.getSnapshot();
    const beforeNetWorth = beforeSnap.netWorth.amountMinor;
    const beforeTxCount = beforeSnap.transactions.length;

    await render(
      <FinanceProvider
        runtimeFactory={async () => runtime}
        receiptDeps={{ picker, storage, ocrEngine }}
      >
        <ReceiptScanScreen />
      </FinanceProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Pick receipt from gallery')).toBeTruthy();
    });

    // 1. Scan receipt -> lands on Review & Approve Receipt draft screen
    await fireEvent.press(screen.getByLabelText('Pick receipt from gallery'));

    await waitFor(() => {
      expect(screen.getByText('Review & Approve Receipt')).toBeTruthy();
      expect(screen.getByText('IMTIAZ SUPER MARKET')).toBeTruthy();
      expect(screen.getByText('Groceries')).toBeTruthy();
      expect(screen.getByText('2026-12-12')).toBeTruthy();
      expect(screen.getByLabelText('Approve & Save')).toBeTruthy();
    });

    // CRITICAL INVARIANT: SQLCipher balances & tx count MUST be unchanged prior to Approve & Save!
    expect(runtime.getSnapshot().transactions.length).toBe(beforeTxCount);
    expect(runtime.getSnapshot().netWorth.amountMinor).toBe(beforeNetWorth);
    expect(storage.files.size).toBe(1);

    // 2. Tap Discard -> cleans up staged receipt file and leaves ledger untouched!
    await fireEvent.press(screen.getByLabelText('Discard draft'));

    await waitFor(() => {
      expect(storage.files.size).toBe(0);
      expect(mockBack).toHaveBeenCalled();
      expect(screen.getByLabelText('Pick receipt from gallery')).toBeTruthy();
    });
    expect(runtime.getSnapshot().transactions.length).toBe(beforeTxCount);
    expect(runtime.getSnapshot().netWorth.amountMinor).toBe(beforeNetWorth);

    // 3. Scan again, edit merchant, and tap Approve & Save -> commits atomically!
    await fireEvent.press(screen.getByLabelText('Pick receipt from gallery'));

    await waitFor(() => {
      expect(screen.getByLabelText('Edit draft')).toBeTruthy();
    });

    // Edit draft merchant before approving
    await fireEvent.press(screen.getByLabelText('Edit draft'));
    await fireEvent.changeText(screen.getByLabelText('Draft merchant'), 'Imtiaz Gulberg');

    // Approve & Save commits transaction + receipt into SQLCipher!
    await fireEvent.press(screen.getByLabelText('Approve & Save'));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith(expect.stringMatching(/^\/transaction\//));
    });

    const afterSnap = runtime.getSnapshot();
    expect(afterSnap.transactions.length).toBe(beforeTxCount + 1);
    expect(afterSnap.netWorth.amountMinor).toBe(beforeNetWorth - 245_000n);
    const approvedTx = afterSnap.transactions.find(
      (t) => t.aggregate.description === 'Imtiaz Gulberg',
    );
    expect(approvedTx).toBeDefined();
    expect(approvedTx!.aggregate.source).toBe('receipt');
    expect(afterSnap.receiptsByTransactionId.has(approvedTx!.aggregate.id)).toBe(true);
    expect(storage.files.size).toBe(1);

    runtime.close();
  });
});

describe('Receipt amount review', () => {
  function receiptDeps(lines: string[]): ReceiptWorkflowDeps {
    return {
      storage: new InMemoryReceiptStorage(),
      picker: {
        captureFromCamera: async () => ({ status: 'cancelled' }),
        pickFromLibrary: async () => ({
          status: 'picked',
          image: { uri: 'file:///cache/receipt.jpg', width: 1080, height: 1920, mimeType: 'image/jpeg' },
        }),
      },
      ocrEngine: {
        engineId: 'test',
        isSupported: true,
        recognize: async () => ({ engine: 'test', lines, fullText: lines.join('\n') }),
      },
    };
  }

  test('requires an explicit choice when the total may have lost its decimal', async () => {
    const runtime = await createSeededRuntime();
    await render(
      <FinanceProvider runtimeFactory={async () => runtime}
        receiptDeps={receiptDeps(['Corner Store', 'GRAND TOTAL Rs. 43444'])}>
        <ReceiptScanScreen />
      </FinanceProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText('Pick receipt from gallery')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('Pick receipt from gallery'));
    await waitFor(() => expect(screen.getByLabelText('Draft amount').props.value).toBe(''));
    await fireEvent.press(screen.getByText('Use 434.44'));
    expect(screen.getByLabelText('Draft amount').props.value).toBe('434.44');
    runtime.close();
  });

  test('apply all never uses an unlabelled item price as the expense amount', async () => {
    const runtime = await createSeededRuntime();
    const before = runtime.getSnapshot().transactions.length;
    await render(
      <FinanceProvider runtimeFactory={async () => runtime}
        receiptDeps={receiptDeps(['Corner Store', 'Milk Rs. 434.44'])}>
        <AddTransactionScreen />
      </FinanceProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText('Choose receipt photo')).toBeTruthy());
    await fireEvent.press(screen.getByLabelText('Choose receipt photo'));
    await waitFor(() => expect(screen.getByLabelText('Apply suggested fields')).toBeTruthy());
    expect(screen.queryByLabelText(/Use suggested amount/)).toBeNull();
    await fireEvent.press(screen.getByLabelText('Apply suggested fields'));
    expect(screen.queryByLabelText(/Use suggested amount/)).toBeNull();
    expect(runtime.getSnapshot().transactions.length).toBe(before);
    runtime.close();
  });
});
