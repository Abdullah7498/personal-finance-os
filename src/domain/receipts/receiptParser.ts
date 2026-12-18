/**
 * Pure TypeScript deterministic receipt OCR parser (ADR-0010, ADR-0023).
 *
 * Strictly adheres to:
 *  - Zero React Native / Expo / DB imports (ADR-0004).
 *  - Zero floating-point arithmetic: all amounts parsed directly via `parseMoneyInput` into
 *    exact `bigint` minor units (ADR-0010).
 *  - Never auto-commits transactions; returns suggested draft candidates for user review.
 */
import { getCurrency, isCurrencyCode, type CurrencyCode } from '@/core/currency';
import { formatMoneyParts, parseMoneyInput, serializeMinorUnits, type Money } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';

export const RECEIPT_PARSE_VERSION = 3 as const;

export type OcrFieldConfidence = 'high' | 'medium' | 'low';

export interface OcrDocument {
  readonly engine: string;
  readonly lines: readonly string[];
  readonly fullText: string;
  readonly totalLines?: readonly string[];
}

export interface ParsedReceiptCandidate {
  readonly merchant: string | null;
  readonly totalMinor: bigint | null;
  /** Plain decimal input string (no grouping commas) ready for keypad/TextInput prefill. */
  readonly totalInputText: string | null;
  readonly currency: CurrencyCode;
  readonly detectedCurrency: CurrencyCode | null;
  readonly date: string | null;
  readonly taxMinor: bigint | null;
  readonly invoiceNo: string | null;
  readonly confidence: {
    readonly merchant: OcrFieldConfidence;
    readonly total: OcrFieldConfidence;
    readonly date: OcrFieldConfidence;
  };
  readonly parseVersion: number;
}

export interface SerializedParsedReceipt {
  readonly merchant: string | null;
  readonly total_minor: string | null;
  readonly currency: CurrencyCode;
  readonly detected_currency: CurrencyCode | null;
  readonly date: string | null;
  readonly tax_minor: string | null;
  readonly invoice_no: string | null;
  readonly confidence: {
    readonly merchant: OcrFieldConfidence;
    readonly total: OcrFieldConfidence;
    readonly date: OcrFieldConfidence;
  };
  readonly parse_version: number;
}

const MONTH_NAME_MAP: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MERCHANT_SKIP_PATTERNS: readonly RegExp[] = [
  /^(?:tax\s+invoice|sales\s+invoice|cash\s+memo|sales\s+receipt|receipt|invoice|bill|estimate|quotation|proforma)(?:[\s#:(/-]|$)/i,
  /^(?:duplicate|original|customer\s+copy|merchant\s+copy|reprint|copy|welcome|thank\s+you)(?:[\s#:(-]|$)/i,
  /^(?:fbr|pos|ntn|strn|gst|trn|vat|tin|cnic|tel|ph|phone|mob|mobile|cell|fax|email|web|www\.)\b/i,
  /^https?:\/\//i,
  /^(?:date|time|inv|invoice|bill|receipt|order|token|table|cashier|operator|counter|terminal|branch|store)\s*[:#.-]/i,
  /^(?:plot|shop|suite|flat|floor|street|st\.|road|rd\.|sector|block|phase|main\s+boulevard|gulberg|dha|clifton|johar|bahria)\b/i,
  /^[\d\s\-/:.,#*+=_]+$/,
];

const PAYABLE_TOTAL_RE =
  /\b(?:total\s*(?:(?:amount|amt)\.?\s*)?(?:payable|due)|(?:amount|amt)\.?\s*(?:payable|due)|nett?\s*payable|balance\s*due)\b/i;
const FINAL_TOTAL_RE =
  /\b(?:grand\s*total|nett?\s*total|final\s*total|bill\s*total|total\s*(?:amount|amt|rounded)|invoice\s*total|nett?\s*amount)\b/i;
const GENERIC_TOTAL_RE = /\btotal\b/i;
const EXCLUDED_TOTAL_LINE_RE =
  /\b(?:sub\s*-?\s*total|total\s*(?:items?|qty|quantity|pieces?|pcs|units?|weight|tax|gst|vat|discount|disc|saved|savings?|points?|change|before|excl(?:\.|ude|uded|uding|usive)?|cash|paid)|item\s*count)\b/i;
const PAYMENT_LINE_RE =
  /\b(?:cash|change|tendered|payment|paid|visa|mastercard|debit|credit\s*card|charged|subtotal)\b/i;

const TAX_LINE_RE = /\b(?:gst|sales\s*tax|vat|tax|fbr\s*fee|service\s*tax)\b/i;

const INVOICE_RE =
  /\b(?:inv(?:oice)?|bill|receipt|order|fbr\s*inv(?:oice)?)\s*(?:\([^)]*\)\s*)?(?:(?:no\.?|num(?:ber)?|#)\s*[:#]?|:)\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,28})/i;

/**
 * Normalizes raw OCR block/line strings into clean, trimmed single-line strings.
 */
export function normalizeOcrLines(rawBlocks: readonly string[]): string[] {
  const result: string[] = [];
  for (const block of rawBlocks) {
    const split = block.split(/\r?\n/);
    for (const part of split) {
      const cleaned = part.replace(/\s+/g, ' ').trim();
      if (cleaned.length > 0) {
        result.push(cleaned);
      }
    }
  }
  return result;
}

/**
 * Detects an explicit currency printed on the receipt (PKR, USD, EUR, GBP, AED, SAR, etc.).
 */
export function detectReceiptCurrency(fullText: string): CurrencyCode | null {
  const checks: readonly (readonly [RegExp, CurrencyCode])[] = [
    [/\b(?:PKR|Rs\.?|Rupees?)\b/i, 'PKR'],
    [/\bUSD\b|US\$|\$/i, 'USD'],
    [/\bEUR\b|€/i, 'EUR'],
    [/\bGBP\b|£/i, 'GBP'],
    [/\bAED\b|\bDHS?\b/i, 'AED'],
    [/\bSAR\b/i, 'SAR'],
    [/\bCAD\b|C\$/i, 'CAD'],
    [/\bAUD\b|A\$/i, 'AUD'],
    [/\bINR\b|₹/i, 'INR'],
  ];

  for (const [pattern, code] of checks) {
    if (pattern.test(fullText) && isCurrencyCode(code)) {
      return code;
    }
  }
  return null;
}

interface ExtractedAmountToken {
  readonly money: Money;
  readonly rawToken: string;
  readonly hasDecimal: boolean;
  readonly hasCurrencyMarker: boolean;
  readonly ambiguousInteger: boolean;
}

/**
 * Extracts all valid positive money tokens from a single OCR line strictly via `parseMoneyInput`.
 * Never uses floating-point math.
 */
function extractMoneyTokensFromLine(line: string, currency: CurrencyCode): ExtractedAmountToken[] {
  // OCR may insert spaces around decimal or grouping separators, or format European dot-thousands.
  line = line
    .replace(/(\d)\s*\.\s*(\d{2})(?!\d)/g, '$1.$2')
    .replace(/(\d)\s*,\s*(\d{3})\b/g, '$1,$2')
    .replace(/\b(\d{1,3}(?:\.\d{3})+),(\d{2})\b/g, (_m, intPart: string, frac: string) =>
      `${intPart.replace(/\./g, '')}.${frac}`,
    );
  const tokens: ExtractedAmountToken[] = [];
  // Match optional currency prefix + numeric value (with optional commas & 1-2 decimal places) + optional "/-"
  const tokenRe =
    /(?:(PKR|Rs\.?|USD|EUR|GBP|AED|SAR|US\$|[$€£₹])\s*:?\s*)?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d{1,9}(?:[.,]\d{1,2})?)(?:\s*\/-)?/gi;

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    const prefix = match[1] ?? '';
    const rawNum = match[2] ?? '';
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;

    // Ignore tokens embedded inside dates, times, phone numbers, or alphanumeric IDs
    const charBefore = startIdx > 0 ? (line[startIdx - 1] ?? '') : '';
    const charAfter = endIdx < line.length ? (line[endIdx] ?? '') : '';
    const isColonTimePart = charBefore === ':' && prefix.length === 0 && /^\d{1,2}$/.test(rawNum);
    if (
      charBefore === '/' ||
      charBefore === '-' ||
      isColonTimePart ||
      /[A-Za-z0-9]/.test(charBefore)
    ) {
      continue;
    }
    if (
      charAfter === '/' ||
      charAfter === ':' ||
      charAfter === '%' ||
      /[A-Za-z0-9]/.test(charAfter)
    ) {
      continue;
    }
    // Skip dash immediately followed by digits (e.g. phone number 042-35761234 or date 12-12-2026)
    if (charAfter === '-' && /\d/.test(line[endIdx + 1] ?? '')) {
      continue;
    }

    // Normalize European decimal comma (e.g. "24,50" with no dot and exact 2 digits after single comma)
    let normalized = rawNum;
    if (!normalized.includes('.') && /^\d{1,7},\d{2}$/.test(normalized)) {
      normalized = normalized.replace(',', '.');
    }

    // Reject long bare integers (7+ digits with no commas/decimal/currency) — likely barcodes/NTN/invoice IDs
    const hasDecimal = normalized.includes('.');
    const hasCurrencyMarker = prefix.length > 0 || match[0].includes('/-');
    if (!hasDecimal && !normalized.includes(',') && !hasCurrencyMarker && normalized.length >= 7) {
      continue;
    }

    // Reject 4-digit year values (1990..2099) when bare without currency marker or decimal
    if (
      !hasDecimal &&
      !hasCurrencyMarker &&
      /^(?:199\d|20\d\d)$/.test(normalized) &&
      line !== normalized
    ) {
      continue;
    }

    try {
      const money = parseMoneyInput(normalized, currency);
      if (money.amountMinor > 0n) {
        tokens.push({
          money,
          rawToken: match[0].trim(),
          hasDecimal,
          hasCurrencyMarker,
          ambiguousInteger: /^\d{4,9}$/.test(normalized),
        });
      }
    } catch {
      // Ignore unparseable OCR noise tokens
    }
  }

  return tokens;
}

interface ScoredTotalCandidate {
  readonly money: Money;
  readonly rank: number;
  readonly confidence: OcrFieldConfidence;
  readonly lineIndex: number;
}

function extractTotalCandidate(
  lines: readonly string[],
  currency: CurrencyCode,
): { readonly money: Money; readonly confidence: OcrFieldConfidence } | null {
  const candidates: ScoredTotalCandidate[] = [];
  // A label on its own may be followed by an amount, but never borrow a price
  // from a product, tax, cash or change line.
  const currencyMarker =
    /[({]\s*(?:PKR|Rs\.?|USD|EUR|GBP|AED|SAR|RM|MYR|[$€£₹])\s*[)}]|\b(?:RM|MYR)\b/gi;
  const amountOnly =
    /^\s*(?:(?:PKR|Rs\.?|USD|EUR|GBP|AED|SAR|US\$|[$€£₹])\s*:?\s*)?\d[\d., ]*(?:\s*\/-)?\s*(?:PKR|Rs\.?|USD|EUR|GBP|AED|SAR|[$€£₹])?\s*(?:only|\*)?\s*$/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '')
      .replace(/\bsub\s*-?\s*(?:t0tal|fotal|totai|t0tai|tota1|t0ta1)\b/gi, 'subtotal')
      .replace(/\b(?:t0tal|fotal|totai|t0tai|tota1|t0ta1)\b/gi, 'total');
    if (EXCLUDED_TOTAL_LINE_RE.test(line)) continue;
    const payable = line.match(PAYABLE_TOTAL_RE);
    const final = line.match(FINAL_TOTAL_RE);
    const generic = line.match(GENERIC_TOTAL_RE);
    const label = payable ?? final ?? generic;
    if (!label || label.index === undefined) continue;
    // Only accept labels at the start of a line, after decorative characters.
    if (!/^[\s*#=:-]*(?:(?:takeout|takeaway|dine[ -]in)\s+)?$/i.test(line.slice(0, label.index)))
      continue;

    const suffix = line
      .slice(label.index + label[0].length)
      .replace(currencyMarker, ' ')
      .replace(/^[\s:=]+/, '')
      .replace(
        /^\s*(?:sales\s+)?\(?\s*incl?(?:\.|udes?|uding|usive)?\s*(?:of\s+)?(?:gst|vat|tax)\b(?:\s*@\s*\d+(?:\.\d+)?\s*%)?\s*\)?/i,
        '',
      );
    let next = lines[i + 1] ?? '';
    if (/^[\s\-=_*.:]+$/.test(next) && lines[i + 2]) {
      next = lines[i + 2] ?? '';
    }
    const cleanedSuffix = suffix
      .replace(/^[\s:=]+/, '')
      .replace(/^-\s+/, '')
      .replace(/\s+(?:only|\*)\s*$/i, '')
      .trim();
    const amountText =
      cleanedSuffix || next.replace(currencyMarker, ' ').replace(/\s+(?:only|\*)\s*$/i, '').trim();
    if (!amountOnly.test(amountText)) continue;
    const amounts = extractMoneyTokensFromLine(amountText, currency);
    if (amounts.length === 0) continue;
    if (amounts.length > 1) continue;

    // A bare integer may have lost its decimal separator during OCR.
    const chosen = amounts[amounts.length - 1]!;
    const needsReview = chosen.ambiguousInteger;
    candidates.push({
      money: chosen.money,
      rank: /^total\s*rounded$/i.test(label[0])
        ? 125
        : payable
          ? /^balance\s*due$/i.test(label[0])
            ? 90
            : 110
          : final
            ? 120
            : 100,
      confidence: needsReview ? 'medium' : 'high',
      lineIndex: i,
    });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.rank - a.rank || b.lineIndex - a.lineIndex);
    const best = candidates[0]!;
    const conflicting = candidates.some(
      (c) => c.rank === best.rank && c.money.amountMinor !== best.money.amountMinor,
    );
    if (conflicting) return null;
    return { money: best.money, confidence: best.confidence };
  }

  // Pass 2: Tabular receipts where "Total" is a column header (e.g. "Code Qty Gross Disc VAT% Total")
  // and the summary row at the bottom of the table contains only decimal column totals.
  const tableHeaderIdx = lines.findIndex(
    (line) =>
      /\btotal\b/i.test(line) &&
      /\b(?:qty|quantity|gross|disc(?:ount)?|vat|tax|price|rate|amount|net)\b/i.test(line),
  );
  if (tableHeaderIdx !== -1) {
    let lastSummaryTokens: ExtractedAmountToken[] | null = null;
    for (let i = tableHeaderIdx + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (/\b(?:user\s*id|floor\s*no|room\s*no|token\s*no|thank\s*you|wish\s*you)\b/i.test(line)) {
        break;
      }
      if (/[A-Za-z]/.test(line) || /\b\d{6,}\b/.test(line)) {
        continue;
      }
      const tokens = extractMoneyTokensFromLine(line, currency);
      const decimalTokens = tokens.filter((t) => t.hasDecimal);
      if (decimalTokens.length >= 2) {
        lastSummaryTokens = tokens;
      }
    }
    if (lastSummaryTokens && lastSummaryTokens.length > 0) {
      const chosen = lastSummaryTokens[lastSummaryTokens.length - 1]!;
      return { money: chosen.money, confidence: 'high' };
    }
  }

  // Keep a low-confidence candidate for diagnostics. The UI must never
  // prefill an expense from an unlabelled item price.
  const fallback: ScoredTotalCandidate[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (TAX_LINE_RE.test(line) || PAYMENT_LINE_RE.test(line) || EXCLUDED_TOTAL_LINE_RE.test(line))
      continue;
    for (const token of extractMoneyTokensFromLine(line, currency)) {
      if (token.hasDecimal || token.hasCurrencyMarker) {
        fallback.push({ money: token.money, rank: 30, confidence: 'low', lineIndex: i });
      }
    }
  }
  fallback.sort((a, b) => b.lineIndex - a.lineIndex);
  return fallback[0] ? { money: fallback[0].money, confidence: 'low' } : null;
}

function extractTaxMinor(lines: readonly string[], currency: CurrencyCode): bigint | null {
  for (const line of lines) {
    if (!TAX_LINE_RE.test(line)) continue;
    const tokens = extractMoneyTokensFromLine(line, currency);
    if (tokens.length > 0) {
      return tokens[tokens.length - 1]!.money.amountMinor;
    }
  }
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function buildValidIsoDate(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2099) return null;
  const iso = `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
  return isValidIsoLocalDate(iso) ? iso : null;
}

function normalizeTwoDigitYear(rawYear: number): number {
  return rawYear < 100 ? 2000 + rawYear : rawYear;
}

function extractDateFromLine(line: string, preferDayFirst: boolean): string | null {
  // 1. ISO: YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = line.match(/\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    const iso = buildValidIsoDate(
      parseInt(isoMatch[1]!, 10),
      parseInt(isoMatch[2]!, 10),
      parseInt(isoMatch[3]!, 10),
    );
    if (iso) return iso;
  }

  // 2. Named month: "12 Dec 2026" or "12-Dec-26"
  const dmyNameMatch = line.match(
    /\b(0?[1-9]|[12]\d|3[01])[\s\-/.]+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[\s\-/.,]+(\d{2,4})\b/i,
  );
  if (dmyNameMatch) {
    const day = parseInt(dmyNameMatch[1]!, 10);
    const month = MONTH_NAME_MAP[dmyNameMatch[2]!.toLowerCase()];
    const year = normalizeTwoDigitYear(parseInt(dmyNameMatch[3]!, 10));
    if (month !== undefined) {
      const iso = buildValidIsoDate(year, month, day);
      if (iso) return iso;
    }
  }

  // 3. Named month US: "Dec 12, 2026" or "December 12 2026"
  const mdyNameMatch = line.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[\s\-/.]+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?,?\s+(\d{2,4})\b/i,
  );
  if (mdyNameMatch) {
    const month = MONTH_NAME_MAP[mdyNameMatch[1]!.toLowerCase()];
    const day = parseInt(mdyNameMatch[2]!, 10);
    const year = normalizeTwoDigitYear(parseInt(mdyNameMatch[3]!, 10));
    if (month !== undefined) {
      const iso = buildValidIsoDate(year, month, day);
      if (iso) return iso;
    }
  }

  // 4. Numeric DD/MM/YYYY or MM/DD/YYYY (supports 2-digit or 4-digit year)
  const numericMatch = line.match(
    /\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|[12]\d|3[01])[-/.](\d{2,4})\b/,
  );
  if (numericMatch) {
    const first = parseInt(numericMatch[1]!, 10);
    const second = parseInt(numericMatch[2]!, 10);
    const year = normalizeTwoDigitYear(parseInt(numericMatch[3]!, 10));

    if (first > 12 && second <= 12) {
      return buildValidIsoDate(year, second, first);
    }
    if (second > 12 && first <= 12) {
      return buildValidIsoDate(year, first, second);
    }
    if (preferDayFirst) {
      return buildValidIsoDate(year, second, first) ?? buildValidIsoDate(year, first, second);
    }
    return buildValidIsoDate(year, first, second) ?? buildValidIsoDate(year, second, first);
  }

  return null;
}

function extractDateCandidate(
  lines: readonly string[],
  currency: CurrencyCode,
): { readonly date: string; readonly confidence: OcrFieldConfidence } | null {
  const preferDayFirst = currency !== 'USD';

  // Pass 1: explicitly labeled Date line
  for (const line of lines) {
    if (/\b(?:date|dated|issued|txn\s*date|bill\s*date)\b/i.test(line)) {
      const found = extractDateFromLine(line, preferDayFirst);
      if (found) {
        return { date: found, confidence: 'high' };
      }
    }
  }

  // Pass 2: any line containing a valid date
  for (const line of lines) {
    const found = extractDateFromLine(line, preferDayFirst);
    if (found) {
      return { date: found, confidence: 'medium' };
    }
  }

  return null;
}

function extractMerchantCandidate(
  lines: readonly string[],
): { readonly merchant: string; readonly confidence: OcrFieldConfidence } | null {
  const topWindow = lines.slice(0, Math.min(lines.length, 8));

  for (let i = 0; i < topWindow.length; i += 1) {
    const raw = topWindow[i] ?? '';
    const cleaned = raw
      .replace(/^[^A-Za-z0-9]+/, '')
      .replace(/[^A-Za-z0-9&'.()\-\s]+$/g, '')
      .trim();
    if (cleaned.length < 3 || cleaned.length > 80) {
      continue;
    }

    // Must contain at least 3 alphabetic letters
    const letterCount = (cleaned.match(/[A-Za-z]/g) ?? []).length;
    if (letterCount < 3) {
      continue;
    }

    // Skip lines that are mostly digits (phone numbers, timestamps, IDs)
    const digitCount = (cleaned.match(/\d/g) ?? []).length;
    if (digitCount > letterCount) {
      continue;
    }

    if (MERCHANT_SKIP_PATTERNS.some((re) => re.test(cleaned))) {
      continue;
    }

    if (
      PAYABLE_TOTAL_RE.test(cleaned) ||
      FINAL_TOTAL_RE.test(cleaned) ||
      GENERIC_TOTAL_RE.test(cleaned)
    ) {
      continue;
    }

    return {
      merchant: cleaned.slice(0, 80),
      confidence: i <= 2 ? 'high' : 'medium',
    };
  }

  return null;
}

function extractInvoiceNo(lines: readonly string[]): string | null {
  for (const line of lines) {
    const match = line.match(INVOICE_RE);
    if (match && match[1]) {
      return match[1].trim().slice(0, 32);
    }
  }
  return null;
}

/** Offer a review option when OCR may have dropped a decimal point entirely. */
export function suggestReceiptDecimal(input: string | null, currency: CurrencyCode): string | null {
  if (!input || getCurrency(currency).minorUnit !== 2 || !/^\d{4,9}$/.test(input)) return null;
  return input.slice(0, -2) + '.' + input.slice(-2);
}

/**
 * Formats a positive bigint Money into a clean numeric input string (no commas) suitable for
 * prefilling AddTransactionScreen's keypad or TextInput.
 */
export function formatMinorToEditableInput(money: Money): string {
  const parts = formatMoneyParts(money, {
    currencyDisplay: 'none',
    grouping: 'intl',
    hideZeroMinor: money.currency === 'PKR',
    useUnicodeMinus: false,
  });
  return parts.formatted.replace(/,/g, '');
}

/**
 * Parses an on-device OCR document into suggested transaction fields without mutating any state.
 */
export function parseReceiptDocument(
  doc: OcrDocument,
  defaultCurrency: CurrencyCode,
): ParsedReceiptCandidate {
  const lines = normalizeOcrLines(doc.lines.length > 0 ? doc.lines : [doc.fullText]);
  const fullText = lines.join('\n');

  if (lines.length === 0) {
    return Object.freeze({
      merchant: null,
      totalMinor: null,
      totalInputText: null,
      currency: defaultCurrency,
      detectedCurrency: null,
      date: null,
      taxMinor: null,
      invoiceNo: null,
      confidence: Object.freeze({
        merchant: 'low',
        total: 'low',
        date: 'low',
      }),
      parseVersion: RECEIPT_PARSE_VERSION,
    });
  }

  const detectedCurrency = detectReceiptCurrency(fullText);
  const effectiveCurrency = detectedCurrency ?? defaultCurrency;

  const merchantResult = extractMerchantCandidate(lines);
  const totalResult = extractTotalCandidate(
    doc.totalLines?.length ? doc.totalLines : lines,
    effectiveCurrency,
  );
  const dateResult = extractDateCandidate(lines, effectiveCurrency);
  const taxMinor = extractTaxMinor(lines, effectiveCurrency);
  const invoiceNo = extractInvoiceNo(lines);

  return Object.freeze({
    merchant: merchantResult?.merchant ?? null,
    totalMinor: totalResult?.money.amountMinor ?? null,
    totalInputText: totalResult ? formatMinorToEditableInput(totalResult.money) : null,
    currency: effectiveCurrency,
    detectedCurrency,
    date: dateResult?.date ?? null,
    taxMinor,
    invoiceNo,
    confidence: Object.freeze({
      merchant: merchantResult?.confidence ?? 'low',
      total: totalResult?.confidence ?? 'low',
      date: dateResult?.confidence ?? 'low',
    }),
    parseVersion: RECEIPT_PARSE_VERSION,
  });
}

export function serializeParsedReceipt(candidate: ParsedReceiptCandidate): SerializedParsedReceipt {
  return {
    merchant: candidate.merchant,
    total_minor: candidate.totalMinor === null ? null : serializeMinorUnits(candidate.totalMinor),
    currency: candidate.currency,
    detected_currency: candidate.detectedCurrency,
    date: candidate.date,
    tax_minor: candidate.taxMinor === null ? null : serializeMinorUnits(candidate.taxMinor),
    invoice_no: candidate.invoiceNo,
    confidence: {
      merchant: candidate.confidence.merchant,
      total: candidate.confidence.total,
      date: candidate.confidence.date,
    },
    parse_version: candidate.parseVersion,
  };
}

export interface CategorySuggestionCandidate {
  readonly id: string;
  readonly name: string;
  readonly slug: string | null;
}

const CATEGORY_SLUG_KEYWORDS: readonly (readonly [string, RegExp])[] = [
  [
    'expense.groceries',
    /\b(?:imtiaz|al[\s-]?fatah|metro|carrefour|hyperstar|chase\s*up|naheed|jalal\s*sons|super\s*market|supermarket|superstore|grocery|groceries|mart|hypermarket|fresh|produce|bakery|dairy|fruit|meat|kiryana)\b/i,
  ],
  [
    'expense.dining',
    /\b(?:cafe|coffee|restaurant|pizza|burger|biryani|kitchen|bistro|grill|tikka|kfc|mcdonald|hardee|subway|domino|starbucks|gloria\s*jeans|aylanto|second\s*cup|chai|dhaba|foodpanda|diner|tea\s*house|ice\s*cream)\b/i,
  ],
  [
    'expense.transport',
    /\b(?:shell|pso|total\s*parco|attock|hascol|caltex|fuel|petrol|diesel|cng|filling\s*station|service\s*station|uber|careem|indrive|yango|toll|parking|motorway|daewoo|train|airline|pia|airblue|flight)\b/i,
  ],
  [
    'expense.utilities',
    /\b(?:lesco|k[\s-]?electric|iesco|gepco|fesco|mepco|sngpl|ssgc|wasa|ptcl|stormfiber|nayatel|transworld|flash\s*fiber|jazz|zong|ufone|telenor|electricity|water\s*bill|gas\s*bill|internet|broadband|fiber|utility)\b/i,
  ],
  [
    'expense.health',
    /\b(?:pharmacy|medical|hospital|clinic|lab|laboratory|chughtai|shaukat|aga\s*khan|shifa|d\.?\s*watson|servis\s*pharmacy|fazal\s*din|panadol|medicine|dental|doctor|optical)\b/i,
  ],
  [
    'expense.housing',
    /\b(?:rent|lease|maintenance|society|dha\s*bill|bahria\s*bill|hardware|plumber|electrician|furniture|ikea|home\s*depot)\b/i,
  ],
  [
    'expense.shopping',
    /\b(?:mall|fashion|shoes|apparel|clothing|electronics|daraz|khaadi|outfitters|sapphire|j\.|gul\s*ahmed|bata|service\s*shoes|nike|adidas|book\s*shop|readings|liberty\s*books|tech|mobile\s*shop|apple\s*store)\b/i,
  ],
  [
    'expense.entertainment',
    /\b(?:cinema|cinepax|cue\s*cinema|imax|movie|netflix|spotify|gaming|playstation|steam|ticket|concert|bowling|arcade)\b/i,
  ],
];

/**
 * Deterministic, offline, zero-cost category suggestion from OCR merchant & receipt text (ADR-0024).
 */
export function suggestReceiptCategory(
  merchant: string | null,
  fullText: string,
  expenseCategories: readonly CategorySuggestionCandidate[],
): { readonly categoryId: string | null; readonly matchedSlug: string | null } {
  if (expenseCategories.length === 0) {
    return { categoryId: null, matchedSlug: null };
  }

  const haystack = `${merchant ?? ''}\n${fullText}`;
  const bySlug = new Map<string, CategorySuggestionCandidate>();
  for (const cat of expenseCategories) {
    if (cat.slug) {
      bySlug.set(cat.slug, cat);
    }
  }

  for (const [slug, pattern] of CATEGORY_SLUG_KEYWORDS) {
    if (pattern.test(haystack)) {
      const matched = bySlug.get(slug);
      if (matched) {
        return { categoryId: matched.id, matchedSlug: slug };
      }
    }
  }

  const lowerHaystack = haystack.toLowerCase();
  for (const cat of expenseCategories) {
    const cleanName = cat.name.trim().toLowerCase();
    if (cleanName.length >= 4 && lowerHaystack.includes(cleanName)) {
      return { categoryId: cat.id, matchedSlug: cat.slug };
    }
  }

  const fallback = bySlug.get('expense.other') ?? expenseCategories[0]!;
  return { categoryId: fallback.id, matchedSlug: null };
}
