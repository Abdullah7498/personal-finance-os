/**
 * Pure TypeScript deterministic receipt OCR parser (ADR-0010, ADR-0023).
 *
 * Strictly adheres to:
 *  - Zero React Native / Expo / DB imports (ADR-0004).
 *  - Zero floating-point arithmetic: all amounts parsed directly via `parseMoneyInput` into
 *    exact `bigint` minor units (ADR-0010).
 *  - Never auto-commits transactions; returns suggested draft candidates for user review.
 */
import { isCurrencyCode, type CurrencyCode } from '@/core/currency';
import { formatMoneyParts, parseMoneyInput, serializeMinorUnits, type Money } from '@/core/money';
import { isValidIsoLocalDate } from '@/core/time';

export const RECEIPT_PARSE_VERSION = 1 as const;

export type OcrFieldConfidence = 'high' | 'medium' | 'low';

export interface OcrDocument {
  readonly engine: string;
  readonly lines: readonly string[];
  readonly fullText: string;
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
  /^(?:tax\s+invoice|sales\s+invoice|cash\s+memo|sales\s+receipt|receipt|invoice|bill|estimate|quotation|proforma)$/i,
  /^(?:duplicate|original|customer\s+copy|merchant\s+copy|reprint|copy|welcome|thank\s+you)$/i,
  /^(?:fbr|pos|ntn|strn|gst|trn|vat|tin|cnic|tel|ph|phone|mob|mobile|cell|fax|email|web|www\.)\b/i,
  /^https?:\/\//i,
  /^(?:date|time|inv|invoice|bill|receipt|order|token|table|cashier|operator|counter|terminal|branch|store)\s*[:#.-]/i,
  /^(?:plot|shop|suite|flat|floor|street|st\.|road|rd\.|sector|block|phase|main\s+boulevard|gulberg|dha|clifton|johar|bahria)\b/i,
  /^[\d\s\-/:.,#*+=_]+$/,
];

const STRONG_TOTAL_RE =
  /\b(?:grand\s*total|net\s*total|total\s*payable|net\s*payable|amount\s*payable|amount\s*due|balance\s*due|bill\s*total|final\s*total|total\s*amount|total\s*due|total\s*bill)\b/i;

const GENERIC_TOTAL_RE = /\btotal\b/i;

const EXCLUDED_TOTAL_LINE_RE =
  /\b(?:sub\s*-?\s*total|subtotal|total\s*(?:items?|qty|quantity|pieces?|pcs|units?|weight|tax|gst|vat|discount|disc|saved|savings?|points?|weight|change)|item\s*count)\b/i;

const SECONDARY_TOTAL_RE =
  /\b(?:net\s*amount|payable|paid|cash\s*paid|card\s*paid|visa|mastercard|debit|credit\s*card|charged|tendered|sub\s*-?\s*total|subtotal)\b/i;

const TAX_LINE_RE = /\b(?:gst|sales\s*tax|vat|tax|fbr\s*fee|service\s*tax)\b/i;

const INVOICE_RE =
  /\b(?:inv(?:oice)?|bill|receipt|order|fbr\s*inv(?:oice)?)\s*(?:(?:no\.?|num(?:ber)?|#)\s*[:#]?|:)\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,28})/i;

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
}

/**
 * Extracts all valid positive money tokens from a single OCR line strictly via `parseMoneyInput`.
 * Never uses floating-point math.
 */
function extractMoneyTokensFromLine(line: string, currency: CurrencyCode): ExtractedAmountToken[] {
  const tokens: ExtractedAmountToken[] = [];
  // Match optional currency prefix + numeric value (with optional commas & 1-2 decimal places) + optional "/-"
  const tokenRe =
    /(?:(PKR|Rs\.?|USD|EUR|GBP|AED|SAR|US\$|[$€£₹])\s*)?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d{1,9}(?:[.,]\d{1,2})?)(?:\s*\/-)?/gi;

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    const prefix = match[1] ?? '';
    const rawNum = match[2] ?? '';
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;

    // Ignore tokens embedded inside dates, times, phone numbers, or alphanumeric IDs
    const charBefore = startIdx > 0 ? (line[startIdx - 1] ?? '') : '';
    const charAfter = endIdx < line.length ? (line[endIdx] ?? '') : '';
    if (
      charBefore === '/' ||
      charBefore === '-' ||
      charBefore === ':' ||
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
    if (!hasDecimal && !hasCurrencyMarker && /^(?:199\d|20\d\d)$/.test(normalized)) {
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

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineTokens = extractMoneyTokensFromLine(line, currency);
    const isExcluded = EXCLUDED_TOTAL_LINE_RE.test(line);

    if (!isExcluded && STRONG_TOTAL_RE.test(line)) {
      const targetTokens =
        lineTokens.length > 0
          ? lineTokens
          : i + 1 < lines.length
            ? extractMoneyTokensFromLine(lines[i + 1] ?? '', currency)
            : [];
      const chosen = targetTokens[targetTokens.length - 1];
      if (chosen) {
        candidates.push({
          money: chosen.money,
          rank: 100,
          confidence: 'high',
          lineIndex: i,
        });
        continue;
      }
    }

    if (!isExcluded && GENERIC_TOTAL_RE.test(line)) {
      const targetTokens =
        lineTokens.length > 0
          ? lineTokens
          : i + 1 < lines.length
            ? extractMoneyTokensFromLine(lines[i + 1] ?? '', currency)
            : [];
      const chosen = targetTokens[targetTokens.length - 1];
      if (chosen) {
        candidates.push({
          money: chosen.money,
          rank: 90,
          confidence: 'high',
          lineIndex: i,
        });
        continue;
      }
    }

    if (SECONDARY_TOTAL_RE.test(line) && lineTokens.length > 0) {
      const chosen = lineTokens[lineTokens.length - 1]!;
      candidates.push({
        money: chosen.money,
        rank: 60,
        confidence: 'medium',
        lineIndex: i,
      });
      continue;
    }

    // Fallback: standalone monetary values (preferring lower half of receipt & currency/decimal markers)
    if (lineTokens.length > 0 && !TAX_LINE_RE.test(line)) {
      const inLowerHalf = lines.length <= 3 || i * 3 >= lines.length;
      for (const tok of lineTokens) {
        if (inLowerHalf && (tok.hasDecimal || tok.hasCurrencyMarker)) {
          candidates.push({
            money: tok.money,
            rank: 30,
            confidence: 'low',
            lineIndex: i,
          });
        }
      }
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  // Pick highest rank; tie-break by later line (totals appear at bottom) then larger amount.
  candidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (a.rank >= 90 && b.lineIndex !== a.lineIndex) return b.lineIndex - a.lineIndex;
    if (b.money.amountMinor > a.money.amountMinor) return 1;
    if (b.money.amountMinor < a.money.amountMinor) return -1;
    return b.lineIndex - a.lineIndex;
  });

  const best = candidates[0]!;
  return { money: best.money, confidence: best.confidence };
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

    if (STRONG_TOTAL_RE.test(cleaned) || GENERIC_TOTAL_RE.test(cleaned)) {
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
  const totalResult = extractTotalCandidate(lines, effectiveCurrency);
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
