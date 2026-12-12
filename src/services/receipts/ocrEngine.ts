/**
 * Modular on-device OCR engine abstraction (ADR-0023).
 *
 * Uses `expo-text-extractor` (free Google ML Kit Text Recognition on Android,
 * Apple Vision on iOS) with graceful offline fallback when the native module
 * is unavailable (e.g. Jest, web, or unlinked dev client).
 */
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
  readonly engineId: string;
  readonly isSupported: boolean;

  constructor(customModule?: TextExtractorNativeModule | null) {
    this.mod = customModule !== undefined ? customModule : loadExpoTextExtractor();
    this.isSupported = Boolean(this.mod && this.mod.isSupported !== false);
    this.engineId = this.isSupported ? 'on-device-mlkit-vision' : 'unavailable';
  }

  async recognize(imageUri: string): Promise<OcrDocument> {
    if (!this.mod || !this.isSupported) {
      return Object.freeze({
        engine: 'unavailable',
        lines: Object.freeze([]),
        fullText: '',
      });
    }

    try {
      const normalizedUri = decodeURI(imageUri);
      const rawBlocks = await this.mod.extractTextFromImage(normalizedUri);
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
