import {
  detectReceiptCurrency,
  normalizeOcrLines,
  parseReceiptDocument,
  suggestReceiptDecimal,
  RECEIPT_PARSE_VERSION,
  serializeParsedReceipt,
  suggestReceiptCategory,
} from '@/domain/receipts';
import { groupReceiptRows } from '@/services/receipts/ocrEngine';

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

test('preserves visible receipt decimals and offers review for missing punctuation', () => {
  for (const total of ['434.44', '434 . 44', '434. 44']) {
    const lines = ['Store', 'GRAND TOTAL Rs. ' + total];
    const parsed = parseReceiptDocument(
      { engine: 'test', lines, fullText: lines.join('\n') },
      'PKR',
    );
    expect(parsed.totalMinor).toBe(43444n);
    expect(parsed.totalInputText).toBe('434.44');
  }
  expect(suggestReceiptDecimal('43444', 'PKR')).toBe('434.44');
  expect(suggestReceiptDecimal('434.44', 'PKR')).toBeNull();
  expect(suggestReceiptDecimal('43444', 'JPY')).toBeNull();
});

describe('receipt total selection safeguards', () => {
  const parse = (...lines: string[]) =>
    parseReceiptDocument({ engine: 'test', lines, fullText: lines.join('\n') }, 'PKR');

  test('selects the grand total rather than item prices, tax, cash, change or remaining balance', () => {
    const result = parse(
      'Corner Store',
      'Apples 2 x 150.00 300.00',
      'Bread 120.00',
      'Subtotal 420.00',
      'Discount 10.00',
      'GST 24.44',
      'GRAND TOTAL Rs. 434.44',
      'Cash paid 500.00',
      'Change 65.56',
      'Balance due 0.01',
    );
    expect(result.totalMinor).toBe(43444n);
    expect(result.totalInputText).toBe('434.44');
    expect(result.confidence.total).toBe('high');
  });

  test('prefers the final total over a remaining balance after partial payment', () => {
    const result = parse('Grand total 1,000.00', 'Card payment 800.00', 'Balance due 200.00');
    expect(result.totalMinor).toBe(100000n);
    expect(result.confidence.total).toBe('high');
  });

  test('uses payable after discount instead of the earlier generic total', () => {
    for (const label of ['Amount payable', 'Amount due', 'Total amount due']) {
      const result = parse('TOTAL 500.00', 'Discount 65.56', `${label} 434.44`);
      expect(result.totalMinor).toBe(43444n);
      expect(result.confidence.total).toBe('high');
    }
  });

  test('does not trust a price on a product, tax, cash, or count line', () => {
    for (const lines of [
      ['Total items: 4', 'Milk Rs. 434.44'],
      ['Subtotal 434.44', 'Tax 20.00', 'Cash 500.00'],
      ['Total', 'Cash 500.00'],
      ['Total Cash 500.00'],
      ['Total before tax 434.44'],
      ['Product Grand Total 434.44'],
      ['Grand total 434.44 500.00'],
      ['Grand total 434 44'],
      ['Grand total -434.44'],
    ]) {
      expect(parse(...lines).confidence.total).not.toBe('high');
    }
  });

  test('requires review when OCR drops the decimal point', () => {
    const result = parse('GRAND TOTAL Rs. 43444');
    expect(result.confidence.total).toBe('medium');
    expect(suggestReceiptDecimal(result.totalInputText!, 'PKR')).toBe('434.44');
  });

  test('does not choose between conflicting totals of equal rank', () => {
    const result = parse('Grand total 434.44', 'Grand total 543.21');
    expect(result.totalMinor).toBeNull();
    expect(result.confidence.total).toBe('low');
  });

  test('supports a total on the next line and grouped amounts', () => {
    const result = parse('Grand total:', 'PKR 1,234.56', 'Cash 2,000.00');
    expect(result.totalMinor).toBe(123456n);
    expect(result.confidence.total).toBe('high');
  });

  test.each([
    ['TOTAL(RM): 436.20', 43620n],
    ['Total (RM} : 436.20', 43620n],
    ['TOTAL RM INC.GST: 4.90', 490n],
    ['TAKEOUT TOTAL (INCL GST) 38.90', 3890n],
    ['TOTAL AMT PAYABLE : 6.35', 635n],
    ['NETT TOTAL: $8.20', 820n],
    ['fOTAL AMOUNT 4.20', 420n],
  ])('reads the printed final amount from %s', (line, expected) => {
    const result = parse('Subtotal 500.00', line, 'Cash 2000.00');
    expect(result.totalMinor).toBe(expected);
    expect(result.confidence.total).toBe('high');
  });

  test('uses reconstructed printed rows when OCR returns separate label and price columns', () => {
    const lines = ['Store', 'Subtotal', 'GRAND TOTAL', 'Cash', '180.00', '193.00', '200.00'];
    const result = parseReceiptDocument(
      {
        engine: 'test',
        lines,
        fullText: lines.join('\n'),
        totalLines: ['Store', 'Subtotal 180.00', 'GRAND TOTAL 193.00', 'Cash 200.00'],
      },
      'PKR',
    );
    expect(result.merchant).toBe('Store');
    expect(result.totalMinor).toBe(19300n);
    expect(result.confidence.total).toBe('high');
  });

  test('handles real-world OCR spacing, colons without spaces, tax-invoice headers, and skewed rows', () => {
    const parsed = parseReceiptDocument(
      {
        engine: 'on-device-mlkit-vision',
        lines: [
          'TAX INVOICE #90812',
          'CUSTOMER COPY - ORIGINAL',
          'JALAL SONS BAKERS',
          'Date: 12/12/2026',
          'T0TAI: (Incl. Tax) Rs.2, 450.00 *',
        ],
        fullText: '',
      },
      'PKR',
    );
    expect(parsed.merchant).toBe('JALAL SONS BAKERS');
    expect(parsed.totalMinor).toBe(245_000n);
    expect(parsed.confidence.total).toBe('high');
    expect(parsed.date).toBe('2026-12-12');

    const dividerSplit = parse('NET PAYABLE:', '----------', 'PKR 1,250.50');
    expect(dividerSplit.totalMinor).toBe(125_050n);
    expect(dividerSplit.confidence.total).toBe('high');

    const euroThousands = parse('TOTAL', '1.250,50');
    expect(euroThousands.totalMinor).toBe(125_050n);
    expect(euroThousands.confidence.total).toBe('high');

    const grouped = groupReceiptRows([
      { text: 'GRAND TOTAL', left: 20, top: 200, bottom: 240 },
      { text: 'Rs. 2,450.00', left: 420, top: 222, bottom: 256 },
      { text: 'Date: 12/12/2026', left: 20, top: 100, bottom: 130 },
    ]);
    expect(grouped).toEqual(['Date: 12/12/2026', 'GRAND TOTAL Rs. 2,450.00']);
  });

  test('parses bilingual tabular medical receipt with column-header Total and summary row', () => {
    const lines = [
      'Testing Business',
      'Testing Business',
      'VAT No: VAT123999009 الرقم الضريبي',
      'Invoice (رقم الفاتورة) : OPCABE12000101',
      'Date (تاريخ) : 2026-12-17 16:36',
      'Code Qty Gross Disc VAT% Total',
      'رمز الكمية المبلغ الخصم نسبة إجمالي',
      'FEVADOL 200MG SUPPOSITORY',
      'fever-09 1 64.00 0.00 0 64.00',
      'AUGMENTIN 1 G TAB',
      '0809211030 1 0.00 0.00 0 100.00',
      '64.00 0.00 0.00 64.00',
      'sixty Four',
      'User ID: Bytes Software Sloution 2026-12-17',
    ];

    const parsed = parseReceiptDocument(
      { engine: 'on-device-mlkit-vision', lines, fullText: lines.join('\n') },
      'SAR',
    );
    expect(parsed.merchant).toBe('Testing Business');
    expect(parsed.date).toBe('2026-12-17');
    expect(parsed.invoiceNo).toBe('OPCABE12000101');
    expect(parsed.totalMinor).toBe(6_400n);
    expect(parsed.confidence.total).toBe('high');
  });
});
