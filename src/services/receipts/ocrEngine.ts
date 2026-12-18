/**
 * Modular on-device OCR engine abstraction (ADR-0023).
 *
 * Uses bundled Google ML Kit on Android and Apple Vision on iOS.
 */
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import { normalizeOcrLines, type OcrDocument } from '@/domain/receipts';
import { logger } from '@/lib/logger';

export interface OcrEngine {
  readonly engineId: string;
  readonly isSupported: boolean;
  recognize(imageUri: string): Promise<OcrDocument>;
}

interface TextExtractorNativeModule {
  readonly isSupported?: boolean;
  extractTextFromImage(uri: string): Promise<string[]>;
}

interface PositionedLine {
  readonly text: string;
  readonly left: number;
  readonly top: number;
  readonly right?: number;
  readonly bottom: number;
}

interface AndroidReceiptOcr {
  recognize(uri: string): Promise<{ text: string; lines: PositionedLine[] }>;
}

export function groupReceiptRows(lines: readonly PositionedLine[]): string[] {
  const middle = (line: PositionedLine) => (line.top + line.bottom) / 2;
  const height = (line: PositionedLine) => Math.max(1, line.bottom - line.top);
  const rows: PositionedLine[][] = [];

  for (const line of [...lines].sort((a, b) => middle(a) - middle(b))) {
    const row = rows[rows.length - 1];
    if (row && row.length > 0) {
      const rowTop = row.reduce((acc, item) => Math.min(acc, item.top), row[0]!.top);
      const rowBottom = row.reduce((acc, item) => Math.max(acc, item.bottom), row[0]!.bottom);
      const rowMiddle =
        row.reduce((acc, item) => acc + middle(item), 0) / row.length;
      const rowHeight = Math.max(1, rowBottom - rowTop);
      const lineHeight = height(line);
      const verticalOverlap = Math.min(rowBottom, line.bottom) - Math.max(rowTop, line.top);
      const minHeight = Math.min(rowHeight, lineHeight);
      const maxHeight = Math.max(rowHeight, lineHeight);

      if (
        verticalOverlap >= minHeight * 0.35 ||
        Math.abs(middle(line) - rowMiddle) <= maxHeight * 0.75
      ) {
        row.push(line);
        continue;
      }
    }
    rows.push([line]);
  }

  return rows.map((row) =>
    row
      .sort((a, b) => a.left - b.left)
      .map((line) => line.text)
      .join(' '),
  );
}

function loadExpoTextExtractor(): TextExtractorNativeModule | null {
  try {
    // Dynamic require so Jest / web / unlinked builds degrade gracefully without throwing at import time
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-text-extractor') as Partial<TextExtractorNativeModule>;
    if (typeof mod?.extractTextFromImage === 'function') {
      return mod as TextExtractorNativeModule;
    }
    return null;
  } catch {
    return null;
  }
}

export class ExpoOnDeviceOcrEngine implements OcrEngine {
  private readonly mod: TextExtractorNativeModule | null;
  private readonly android: AndroidReceiptOcr | null;
  readonly engineId: string;
  readonly isSupported: boolean;

  constructor(customModule?: TextExtractorNativeModule | null) {
    this.android =
      customModule === undefined && Platform.OS === 'android'
        ? requireOptionalNativeModule<AndroidReceiptOcr>('VaultlineReceiptOcr')
        : null;
    this.mod =
      customModule !== undefined
        ? customModule
        : Platform.OS === 'ios'
          ? loadExpoTextExtractor()
          : null;
    this.isSupported = Boolean(this.android || (this.mod && this.mod.isSupported !== false));
    this.engineId = this.isSupported ? 'on-device-mlkit-vision' : 'unavailable';
  }

  async recognize(imageUri: string): Promise<OcrDocument> {
    if (!this.isSupported) {
      return Object.freeze({
        engine: 'unavailable',
        lines: Object.freeze([]),
        fullText: '',
      });
    }

    try {
      if (this.android) {
        const result = await this.android.recognize(imageUri);
        const groupedLines = normalizeOcrLines(
          Array.isArray(result.lines) ? groupReceiptRows(result.lines) : [],
        );
        const fallbackLines = normalizeOcrLines(result.text ? [result.text] : []);
        const lines = groupedLines.length > 0 ? groupedLines : fallbackLines;
        return Object.freeze({
          engine: this.engineId,
          lines: Object.freeze(lines),
          fullText: lines.length > 0 ? lines.join('\n') : (result.text ?? ''),
          totalLines: Object.freeze(lines),
        });
      }

      const rawBlocks = await this.mod!.extractTextFromImage(decodeURI(imageUri));
      const lines = normalizeOcrLines(Array.isArray(rawBlocks) ? rawBlocks : []);
      return Object.freeze({
        engine: this.engineId,
        lines: Object.freeze(lines),
        fullText: lines.join('\n'),
      });
    } catch (err) {
      const safeMessage = err instanceof Error ? err.message : 'OCR recognition failed';
      logger.warn('receipts.ocr', 'recognize_failed', {
        message: safeMessage,
      });
      throw err;
    }
  }
}
