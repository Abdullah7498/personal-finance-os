import {
  detectReceiptCurrency,
  normalizeOcrLines,
  parseReceiptDocument,
  RECEIPT_PARSE_VERSION,
  serializeParsedReceipt,
  suggestReceiptCategory,
} from '@/domain/receipts';

describe('Receipt OCR deterministic parser (ADR-0010, ADR-0023)', () => {
  test('parses Pakistani supermarket POS receipt into exact bigint minor units', () => {
    const lines = [
      'TAX INVOICE',
      'IMTIAZ SUPER MARKET',
      'Plot 14, Main Boulevard Gulberg',
      'TEL: 042-35761234',
      'Invoice No: FBR-90812',
      'Date: 11/12/2026 18:42',
      'Total Items: 7',
      'Subtotal            2,150.00',
      'GST 18%               300.00',
      'GRAND TOTAL      Rs. 2,450.00',
      'Cash Paid        Rs. 3,000.00',
      'Change               550.00',
      'Thank You',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'PKR',
    );

    expect(parsed.merchant).toBe('IMTIAZ SUPER MARKET');
    expect(parsed.detectedCurrency).toBe('PKR');
    expect(parsed.currency).toBe('PKR');
    expect(parsed.totalMinor).toBe(245_000n);
    expect(parsed.totalInputText).toBe('2450');
    expect(parsed.date).toBe('2026-12-11');
    expect(parsed.taxMinor).toBe(30_000n);
    expect(parsed.invoiceNo).toBe('FBR-90812');
    expect(parsed.confidence.merchant).toBe('high');
    expect(parsed.confidence.total).toBe('high');
    expect(parsed.confidence.date).toBe('high');
    expect(parsed.parseVersion).toBe(RECEIPT_PARSE_VERSION);

    const serialized = serializeParsedReceipt(parsed);
    expect(serialized.total_minor).toBe('245000');
    expect(serialized.tax_minor).toBe('30000');
    expect(typeof serialized.total_minor).toBe('string');
  });

  test('handles split-line thermal receipt totals and PKR /- suffix', () => {
    const lines = [
      'SHELL SERVICE STATION',
      '2026-12-09',
      'Fuel Super 45.00 L',
      'NET PAYABLE',
      'PKR 14,650/-',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'PKR',
    );

    expect(parsed.merchant).toBe('SHELL SERVICE STATION');
    expect(parsed.totalMinor).toBe(1_465_000n);
    expect(parsed.totalInputText).toBe('14650');
    expect(parsed.date).toBe('2026-12-09');
    expect(parsed.confidence.total).toBe('high');
  });

  test('parses USD receipt with US named month date and decimal cents', () => {
    const lines = [
      'Blue Bottle Coffee',
      'Dec 05, 2026',
      'Latte          $6.25',
      'Pour Over     $11.00',
      'Subtotal      $17.25',
      'Tax            $1.50',
      'Total Due     $18.75',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'PKR',
    );

    expect(parsed.merchant).toBe('Blue Bottle Coffee');
    expect(parsed.detectedCurrency).toBe('USD');
    expect(parsed.totalMinor).toBe(1_875n);
    expect(parsed.totalInputText).toBe('18.75');
    expect(parsed.date).toBe('2026-12-05');
  });

  test('parses EUR receipt with European decimal comma and dot date', () => {
    const lines = [
      'Boulangerie Paul',
      '08.12.2026',
      'Croissant      4,50 €',
      'Menu Midi     20,00 €',
      'TOTAL         24,50 €',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'PKR',
    );

    expect(parsed.merchant).toBe('Boulangerie Paul');
    expect(parsed.detectedCurrency).toBe('EUR');
    expect(parsed.totalMinor).toBe(2_450n);
    expect(parsed.totalInputText).toBe('24.50');
    expect(parsed.date).toBe('2026-12-08');
  });

  test('ignores barcodes, phone numbers, and year numbers when scanning fallback amounts', () => {
    const lines = [
      'CITY PHARMACY',
      'Tel 0300-1234567',
      'Barcode 8964000123456',
      'Date 12-Dec-2026',
      'Total Qty: 3',
      'Panadol Extra   Rs. 450.00',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'PKR',
    );

    expect(parsed.merchant).toBe('CITY PHARMACY');
    expect(parsed.totalMinor).toBe(45_000n);
    expect(parsed.date).toBe('2026-12-12');
    expect(parsed.confidence.total).toBe('low');
  });

  test('degrades gracefully on blurry, empty, or gibberish OCR text', () => {
    const empty = parseReceiptDocument({ engine: 'test', lines: [], fullText: '' }, 'PKR');
    expect(empty.merchant).toBeNull();
    expect(empty.totalMinor).toBeNull();
    expect(empty.date).toBeNull();
    expect(empty.confidence.total).toBe('low');

    const blurry = parseReceiptDocument(
      {
        engine: 'test',
        lines: ['--- ### 12', '...', '99/99/2026'],
        fullText: '--- ### 12\n...\n99/99/2026',
      },
      'PKR',
    );
    expect(blurry.merchant).toBeNull();
    expect(blurry.totalMinor).toBeNull();
    expect(blurry.date).toBeNull();
  });

  test('normalizes multiline OCR blocks and detects currencies accurately', () => {
    expect(normalizeOcrLines(['  Line 1 \n\n Line   2  ', '   '])).toEqual(['Line 1', 'Line 2']);
    expect(detectReceiptCurrency('Amount Payable PKR 500')).toBe('PKR');
    expect(detectReceiptCurrency('Total £42.10')).toBe('GBP');
    expect(detectReceiptCurrency('No currency here')).toBeNull();
  });

  test('suggests deterministic expense categories from Pakistani and international receipts', () => {
    const categories = [
      { id: 'cat-groceries', name: 'Groceries', slug: 'expense.groceries' },
      { id: 'cat-dining', name: 'Dining', slug: 'expense.dining' },
      { id: 'cat-transport', name: 'Transport', slug: 'expense.transport' },
      { id: 'cat-health', name: 'Health', slug: 'expense.health' },
      { id: 'cat-other', name: 'Other', slug: 'expense.other' },
    ];

    expect(
      suggestReceiptCategory('IMTIAZ SUPER MARKET', 'Milk & fruit', categories).categoryId,
    ).toBe('cat-groceries');
    expect(
      suggestReceiptCategory('SHELL SERVICE STATION', 'Super Petrol 40L', categories).categoryId,
    ).toBe('cat-transport');
    expect(suggestReceiptCategory('Blue Bottle Coffee', 'Latte', categories).categoryId).toBe(
      'cat-dining',
    );
    expect(suggestReceiptCategory('CITY PHARMACY', 'Panadol', categories).categoryId).toBe(
      'cat-health',
    );
    expect(suggestReceiptCategory('Unknown Corner Shop', 'Misc item', categories).categoryId).toBe(
      'cat-other',
    );
  });
});
