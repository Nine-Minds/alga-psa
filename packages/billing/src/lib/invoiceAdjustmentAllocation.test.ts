import { describe, expect, it } from 'vitest';
import {
  allocateInvoiceAdjustment,
  type AdjustmentLineSelection,
  type AdjustmentSourceLine,
  type CustomAdjustmentMapping,
  type InvoiceAdjustmentInput,
  type PriorAdjustmentLine,
} from './invoiceAdjustmentAllocation';

function source(lineId: string, changes: Partial<AdjustmentSourceLine> = {}): AdjustmentSourceLine {
  return {
    lineId, currency: 'USD', quantity: '1', gross: 100, revenue: 100, discount: 0,
    pricing: 'exclusive', taxTreatment: 'exempt', taxes: [], ...changes,
  };
}

function whole(lineId: string): AdjustmentLineSelection {
  return { lineId, kind: 'whole' };
}

type PriceInput = Extract<InvoiceAdjustmentInput, { selection: unknown }>;

function refund(lines: readonly AdjustmentSourceLine[], gross: number, changes: Partial<PriceInput> = {}): PriceInput {
  return {
    currency: 'USD', fractionDigits: 2, mode: 'refund', gross, cash: gross, futureCredit: 0, priceReduction: gross,
    lines, selection: { kind: 'lines', lines: lines.map(line => whole(line.lineId)) }, ...changes,
  };
}

function allocated(input: InvoiceAdjustmentInput) {
  const result = allocateInvoiceAdjustment(input);
  expect(result.kind).toBe('allocated');
  if (result.kind !== 'allocated') throw new Error(JSON.stringify(result));
  const { amounts, lines } = result;
  if (amounts.mode === 'refund_and_request_repayment') {
    expect(lines).toEqual([]);
    return result;
  }

  expect(lines.reduce((sum, line) => sum + line.gross, 0)).toBe(amounts.gross);
  for (const leg of ['cash', 'futureCredit'] as const) {
    expect(lines.reduce((sum, line) => sum + line[leg].gross, 0)).toBe(amounts[leg]);
    for (const line of lines) {
      expect(line[leg].revenue + line.taxes.reduce((sum, tax) => sum + tax[leg], 0)).toBe(line[leg].gross);
    }
  }
  for (const line of lines) {
    expect(line.revenue + line.taxes.reduce((sum, tax) => sum + tax.amount, 0)).toBe(line.gross);
    for (const field of ['gross', 'discount', 'revenue'] as const) {
      expect(line.cash[field] + line.futureCredit[field]).toBe(line[field]);
    }
    for (const tax of line.taxes) expect(tax.cash + tax.futureCredit).toBe(tax.amount);
  }
  return result;
}

describe('invoice adjustment allocation', () => {
  it.each(['inclusive', 'exclusive'] as const)('prorates a fractional quantity with %s pricing', pricing => {
    const original = source('seat', {
      pricing, quantity: '2.500000', gross: 2500, revenue: 2000, discount: 500, taxTreatment: 'taxable',
      taxes: [{ taxId: 'regional', amount: 350, rate: '17.5' }, { taxId: 'city', amount: 150, rate: '7.5' }],
      serviceId: 'service', revenueAccountId: 'sales', dimensions: { department: 'support' },
    });
    const { lines: [line] } = allocated(refund([original], 750, {
      selection: { kind: 'lines', lines: [{ lineId: 'seat', kind: 'quantity', quantity: '0.750000' }] },
    }));
    expect(line).toMatchObject({
      quantity: '0.75', gross: 750, revenue: 600, discount: 150,
      taxes: [{ taxId: 'city', amount: 45 }, { taxId: 'regional', amount: 105 }],
      source: { pricing, quantity: '2.5', serviceId: 'service', revenueAccountId: 'sales',
        dimensions: { department: 'support' }, taxes: [{ rate: '7.5' }, { rate: '17.5' }] },
    });
  });

  it('partitions the plan’s $150 adjustment into $100 cash and $50 future credit', () => {
    const taxable = source('a', {
      gross: 10000, revenue: 8000, discount: 1000, taxTreatment: 'taxable',
      taxes: [{ taxId: 'state', amount: 1500 }, { taxId: 'local', amount: 500 }],
    });
    const exempt = source('b', { pricing: 'inclusive', gross: 5000, revenue: 5000 });
    const { lines } = allocated(refund([exempt, taxable], 15000, { mode: 'split', cash: 10000, futureCredit: 5000 }));
    expect(lines).toMatchObject([
      {
        lineId: 'a', cash: { gross: 6667, revenue: 5334, discount: 667 },
        futureCredit: { gross: 3333, revenue: 2666, discount: 333 },
        taxes: [
          { taxId: 'local', amount: 500, cash: 333, futureCredit: 167 },
          { taxId: 'state', amount: 1500, cash: 1000, futureCredit: 500 },
        ],
      },
      {
        lineId: 'b', cash: { gross: 3333, revenue: 3333, discount: 0 },
        futureCredit: { gross: 1667, revenue: 1667, discount: 0 }, taxes: [],
      },
    ]);
  });

  it.each([
    { mode: 'refund', cash: 3, futureCredit: 0, taxCash: 1, taxCredit: 0, revenueCash: 2 },
    { mode: 'account_credit', cash: 0, futureCredit: 3, taxCash: 0, taxCredit: 1, revenueCash: 0 },
    { mode: 'split', cash: 1, futureCredit: 2, taxCash: 0, taxCredit: 1, revenueCash: 1 },
  ] as const)('uses the same component totals for $mode', row => {
    const { lines: [line] } = allocated(refund([
      source('a', { gross: 3, revenue: 2, taxTreatment: 'taxable', taxes: [{ taxId: 'tax', amount: 1 }] }),
    ], 3, { mode: row.mode, cash: row.cash, futureCredit: row.futureCredit }));
    expect(line).toMatchObject({
      revenue: 2, cash: { gross: row.cash, revenue: row.revenueCash },
      futureCredit: { gross: row.futureCredit, revenue: 2 - row.revenueCash },
      taxes: [{ taxId: 'tax', amount: 1, cash: row.taxCash, futureCredit: row.taxCredit }],
    });
  });

  it('breaks equal quantity and leg remainders by line ID regardless of input order', () => {
    const a = source('a', { gross: 3, revenue: 3, discount: 1 });
    const b = source('b', { gross: 3, revenue: 3, discount: 1 });
    const selections = [a, b].map(({ lineId }) => ({ lineId, kind: 'quantity', quantity: '0.5' } as const));
    const result = allocated(refund([b, a], 3, { selection: { kind: 'lines', lines: [...selections].reverse() } }));
    expect(result.lines).toMatchObject([{ lineId: 'a', gross: 2, discount: 1 }, { lineId: 'b', gross: 1, discount: 0 }]);
    expect(allocated(refund([a, b], 3, { selection: { kind: 'lines', lines: selections } }))).toEqual(result);
    const split = allocated(refund([b, a], 6, { mode: 'split', cash: 3, futureCredit: 3 }));
    expect(split.lines).toMatchObject([{ lineId: 'a', cash: { gross: 2 } }, { lineId: 'b', cash: { gross: 1 } }]);
  });

  it('breaks tax ties by original tax identity', () => {
    const { lines: [line] } = allocated(refund([source('a', {
      gross: 2, revenue: 0, taxTreatment: 'taxable', taxes: [{ taxId: 'z', amount: 1 }, { taxId: 'a', amount: 1 }],
    })], 2, { mode: 'split', cash: 1, futureCredit: 1 }));
    expect(line.taxes).toEqual([
      { taxId: 'a', amount: 1, cash: 1, futureCredit: 0 },
      { taxId: 'z', amount: 1, cash: 0, futureCredit: 1 },
    ]);
  });

  it.each([
    {
      taxes: [{ taxId: 'state', amount: 1 }],
      firstAmounts: [[50, 49, [1]], [50, 50, [0]]],
      secondAmounts: [[50, 50, [0]], [50, 49, [1]]],
    },
    {
      taxes: [{ taxId: 'state', amount: 1 }, { taxId: 'local', amount: 1 }],
      firstAmounts: [[50, 49, [1, 0]], [50, 49, [0, 1]]],
      secondAmounts: [[50, 49, [0, 1]], [50, 49, [1, 0]]],
    },
  ])('coordinates cross-line rounding for $taxes', ({ taxes, firstAmounts, secondAmounts }) => {
    const revenue = 100 - taxes.length;
    const originals = ['a', 'b'].map(lineId => source(lineId, {
      quantity: '2', gross: 100, revenue, taxTreatment: 'taxable', taxes,
    }));
    const selections = originals.map(({ lineId }) => ({ lineId, kind: 'quantity', quantity: '1' } as const));
    const input = refund(originals, 100, {
      mode: 'split', cash: 60, futureCredit: 40,
      selection: { kind: 'lines', lines: selections },
    });
    const first = allocated(input);
    expect(first.lines.map(line => [line.gross, line.revenue, line.taxes.map(tax => tax.amount)])).toEqual(firstAmounts);
    expect(allocated({
      ...input, lines: [...originals].reverse(),
      selection: { kind: 'lines', lines: [...selections].reverse() },
    })).toEqual(first);

    const second = allocated({ ...input, priorCorrections: first.lines });
    expect(second.lines.map(line => [line.gross, line.revenue, line.taxes.map(tax => tax.amount)])).toEqual(secondAmounts);
    expect(allocateInvoiceAdjustment({ ...input, priorCorrections: [...first.lines, ...second.lines] }))
      .toMatchObject({ kind: 'invalid', code: 'selection' });
  });

  it('moves a tax cent to another line when two component targets need the same line', () => {
    const originals = [
      source('a', { quantity: '2', gross: 100, revenue: 98, taxTreatment: 'taxable',
        taxes: [{ taxId: 'local', amount: 1 }, { taxId: 'state', amount: 1 }] }),
      source('b', { quantity: '2', gross: 100, revenue: 99, taxTreatment: 'taxable',
        taxes: [{ taxId: 'local', amount: 1 }] }),
      source('c', { quantity: '2', gross: 1, revenue: 1 }),
      source('d', { quantity: '2', gross: 1, revenue: 0, taxTreatment: 'taxable',
        taxes: [{ taxId: 'state', amount: 1 }] }),
    ];
    const { lines } = allocated(refund(originals, 101, {
      selection: { kind: 'lines', lines: originals.map(({ lineId }) => ({ lineId, kind: 'quantity', quantity: '1' })) },
    }));
    expect(lines).toMatchObject([
      { lineId: 'a', gross: 50, revenue: 49, taxes: [{ taxId: 'local', amount: 0 }, { taxId: 'state', amount: 1 }] },
      { lineId: 'b', gross: 50, revenue: 49, taxes: [{ taxId: 'local', amount: 1 }] },
      { lineId: 'c', gross: 1, revenue: 1, taxes: [] },
      { lineId: 'd', gross: 0, revenue: 0, taxes: [{ taxId: 'state', amount: 0 }] },
    ]);
  });

  it('honors fixed line gross when an aggregate target cannot fit', () => {
    const originals = [
      source('a', { quantity: '2', gross: 1, revenue: 0, taxTreatment: 'taxable', taxes: [{ taxId: 'state', amount: 1 }] }),
      source('b', { quantity: '2', gross: 1, revenue: 1 }),
    ];
    const { lines } = allocated(refund(originals, 1, {
      selection: { kind: 'lines', lines: originals.map(({ lineId }) => ({ lineId, kind: 'quantity', quantity: '1' })) },
    }));
    expect(lines).toMatchObject([
      { lineId: 'a', gross: 1, revenue: 0, taxes: [{ taxId: 'state', amount: 1 }] },
      { lineId: 'b', gross: 0, revenue: 0, taxes: [] },
    ]);
  });

  it('compares unequal quantity denominators at six-decimal invoice precision', () => {
    const originals = [
      source('a', { quantity: '0.000003', gross: 2, revenue: 2 }),
      source('b', { quantity: '0.000007', gross: 5, revenue: 5 }),
    ];
    const { lines } = allocated(refund(originals, 1, {
      selection: { kind: 'lines', lines: originals.map(({ lineId }) => ({
        lineId, kind: 'quantity', quantity: '0.000001',
      })) },
    }));
    // The combined ideal gross is 2/3 + 5/7. The larger remainder wins.
    expect(lines).toMatchObject([
      { lineId: 'a', quantity: '0.000001', gross: 0 },
      { lineId: 'b', quantity: '0.000001', gross: 1 },
    ]);
  });

  it('exhausts fractional quantities and every remaining component after repeated splits', () => {
    const original = source('metered', {
      quantity: '0.300000', gross: 10, revenue: 7, discount: 5, taxTreatment: 'taxable',
      taxes: [{ taxId: 'tax', amount: 3 }],
    });
    const priorCorrections: PriorAdjustmentLine[] = [];
    for (const row of [
      { gross: 3, revenue: 2, tax: 1, discount: 2, cash: 1, cashRevenue: 1, cashDiscount: 1 },
      { gross: 4, revenue: 3, tax: 1, discount: 2, cash: 2, cashRevenue: 2, cashDiscount: 1 },
      { gross: 3, revenue: 2, tax: 1, discount: 1, cash: 1, cashRevenue: 1, cashDiscount: 0 },
    ]) {
      const input = refund([original], row.gross, {
        mode: 'split', cash: row.cash, futureCredit: row.gross - row.cash, priorCorrections,
        selection: { kind: 'lines', lines: [{ lineId: 'metered', kind: 'quantity', quantity: '0.100000' }] },
      });
      const { lines: [line] } = allocated(input);
      expect(line).toMatchObject({
        quantity: '0.1', gross: row.gross, revenue: row.revenue, discount: row.discount,
        cash: { revenue: row.cashRevenue, discount: row.cashDiscount },
        taxes: [{ taxId: 'tax', amount: row.tax, cash: 0, futureCredit: row.tax }],
      });
      expect(allocated({ ...input, priorCorrections: [...priorCorrections].reverse() }).lines).toEqual([line]);
      priorCorrections.push(line);
    }
    expect(allocateInvoiceAdjustment(refund([original], 1, { priorCorrections }))).toMatchObject({ kind: 'invalid', code: 'selection' });
  });

  it('allows exact partial monetary corrections and gives the whole-line correction the last penny', () => {
    const original = source('a', {
      quantity: '2.5', gross: 3, revenue: 2, discount: 4, taxTreatment: 'taxable',
      taxes: [{ taxId: 'tax', amount: 1 }],
    });
    const priorCorrections: PriorAdjustmentLine[] = [];
    for (const [revenue, tax, discount] of [[1, 0, 1], [1, 0, 2]]) {
      const { lines: [line] } = allocated(refund([original], 1, {
        priorCorrections, selection: { kind: 'lines', lines: [{ lineId: 'a', kind: 'gross', gross: 1 }] },
      }));
      expect(line).toMatchObject({ quantity: '0', revenue, discount, taxes: [{ amount: tax }] });
      priorCorrections.push(line);
    }
    const { lines: [last] } = allocated(refund([original], 1, { priorCorrections }));
    expect(last).toMatchObject({ quantity: '2.5', revenue: 0, discount: 1, taxes: [{ amount: 1 }] });
  });

  it('keeps the exact selected quantity when rounding consumes the last penny', () => {
    const original = source('a', { gross: 1, revenue: 1, discount: 3 });
    const { lines: [first] } = allocated(refund([original], 1, {
      selection: { kind: 'lines', lines: [{ lineId: 'a', kind: 'quantity', quantity: '0.5' }] },
    }));
    expect(first).toMatchObject({ quantity: '0.5', gross: 1, discount: 3 });
    const { lines } = allocated(refund([original, source('b')], 100, { priorCorrections: [first] }));
    expect(lines).toMatchObject([{ lineId: 'a', quantity: '0.5', gross: 0, discount: 0 }, { lineId: 'b', gross: 100 }]);
  });

  it('tracks a fully discounted line inside a positive split', () => {
    const { lines } = allocated(refund([
      source('free', { gross: 0, revenue: 0, discount: 5 }),
      source('paid', { gross: 2, revenue: 2 }),
    ], 2, { mode: 'split', cash: 1, futureCredit: 1 }));
    expect(lines[0]).toMatchObject({
      lineId: 'free', quantity: '1', gross: 0, discount: 5,
      cash: { gross: 0, discount: 3 }, futureCredit: { gross: 0, discount: 2 },
    });
  });

  it('uses exact intermediate products and accommodates source totals beyond the safe number range', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const item = (lineId: string) => source(lineId, { gross: max, revenue: max });
    const mapping: CustomAdjustmentMapping = { adjustmentItemId: 'adjustment', lines: ['a', 'b'].map(lineId => ({
      lineId, revenueAccountId: 'account', taxTreatment: 'exempt',
    })) };
    const { lines } = allocated(refund([item('b'), item('a')], max, {
      mode: 'split', cash: max - 1, futureCredit: 1, selection: { kind: 'custom', mapping },
    }));
    expect(lines).toMatchObject([
      { lineId: 'a', gross: 4503599627370496, cash: { gross: 4503599627370495 }, futureCredit: { gross: 1 } },
      { lineId: 'b', gross: 4503599627370495, cash: { gross: 4503599627370495 }, futureCredit: { gross: 0 } },
    ]);
  });

  describe('custom gross', () => {
    const original = [
      source('a', {
        pricing: 'inclusive', gross: 200, revenue: 160, discount: 20, taxTreatment: 'taxable',
        taxes: [{ taxId: 'state', amount: 30 }, { taxId: 'local', amount: 10 }],
      }),
      source('b'),
    ];
    const mapping: CustomAdjustmentMapping = {
      adjustmentItemId: 'adjustment', lines: [
        { lineId: 'b', revenueAccountId: 'exempt-account', taxTreatment: 'exempt' },
        { lineId: 'a', revenueAccountId: 'taxable-account', taxTreatment: 'original',
          taxes: [{ taxId: 'state', taxCode: 'state-code' }, { taxId: 'local', taxCode: 'local-code' }] },
      ],
    };
    const custom = (gross: number, config?: CustomAdjustmentMapping) =>
      refund(original, gross, { selection: { kind: 'custom', mapping: config } });

    it('maps mixed original components and weights subsequent custom gross by remaining original gross', () => {
      const { lines } = allocated(custom(150, mapping));
      expect(lines).toMatchObject([
        {
          lineId: 'a', quantity: '0', gross: 100, revenue: 80, discount: 10,
          mapping: { adjustmentItemId: 'adjustment', revenueAccountId: 'taxable-account' },
          taxes: [
            { taxId: 'local', amount: 5, taxCode: 'local-code' },
            { taxId: 'state', amount: 15, taxCode: 'state-code' },
          ],
        },
        { lineId: 'b', quantity: '0', gross: 50, revenue: 50, taxes: [], mapping: { revenueAccountId: 'exempt-account' } },
      ]);
      const { lines: [a, b] } = allocated({ ...custom(150, mapping), priorCorrections: lines });
      expect(a).toMatchObject({ quantity: '1', gross: 100, revenue: 80, discount: 10 });
      expect(b).toMatchObject({ quantity: '1', gross: 50, revenue: 50 });
    });

    it.each([
      ['missing item', undefined, { code: 'missing_adjustment_item' }],
      ['missing line', { ...mapping, lines: [mapping.lines[0]] }, { code: 'missing_line_mapping', lineId: 'a' }],
      ['ambiguous line', { ...mapping, lines: [...mapping.lines, mapping.lines[1]] }, { code: 'ambiguous_line_mapping', lineId: 'a' }],
      ['missing account', { ...mapping, lines: [mapping.lines[0], { ...mapping.lines[1], revenueAccountId: undefined }] },
        { code: 'missing_revenue_account', lineId: 'a' }],
      ['incomplete tax', { ...mapping, lines: [mapping.lines[0], { ...mapping.lines[1], taxes: [] }] },
        { code: 'unresolved_tax_treatment', lineId: 'a', sourceTaxIds: ['local', 'state'] }],
      ['incorrect exemption', { ...mapping, lines: [mapping.lines[0], { ...mapping.lines[1], taxTreatment: 'exempt' as const }] },
        { code: 'unresolved_tax_treatment', lineId: 'a', sourceTaxIds: ['local', 'state'] }],
    ] as const)('requires resolution for %s', (_name, config, issue) => {
      expect(allocateInvoiceAdjustment(custom(150, config))).toMatchObject({
        kind: 'needs_resolution', issues: expect.arrayContaining([issue]),
      });
    });

    it('requires resolution when the original tax treatment is unknown', () => {
      const input = { ...custom(150, mapping), lines: [{ ...original[0], taxTreatment: 'unknown' as const }, original[1]] };
      expect(allocateInvoiceAdjustment(input)).toEqual({
        kind: 'needs_resolution', issues: [{ code: 'unresolved_tax_treatment', lineId: 'a', sourceTaxIds: ['local', 'state'] }],
      });
    });
  });
});

describe('invoice adjustment validation', () => {
  const line = source('a');
  const input = refund([line], 100);

  it.each([
    ['JPY', 0, 1],
    ['BHD', 3, 12345],
    ['EUR', 2, 101],
  ] as const)('accepts exact minor units at currency precision for %s', (currency, fractionDigits, gross) => {
    const { lines } = allocated(refund([source('a', { currency, gross, revenue: gross })], gross, { currency, fractionDigits }));
    expect(lines[0].gross).toBe(gross);
  });

  it.each([
    ['zero gross', { gross: 0 }, 'amount', 'gross'],
    ['negative cash', { cash: -1 }, 'amount', 'cash'],
    ['fractional minor units', { futureCredit: 0.1 }, 'amount', 'futureCredit'],
    ['unsafe integer', { gross: Number.MAX_SAFE_INTEGER + 1 }, 'amount', 'gross'],
    ['nonfinite amount', { priceReduction: NaN }, 'amount', 'priceReduction'],
    ['unknown currency', { currency: 'ZZZ' }, 'currency', 'currency'],
    ['excess precision', { currency: 'JPY', fractionDigits: 2 }, 'precision', 'fractionDigits'],
    ['wrong currency', { currency: 'EUR' }, 'currency', 'currency'],
    ['split mismatch', { mode: 'split', cash: 80, futureCredit: 30 }, 'totals', 'gross'],
    ['inactive split leg', { mode: 'split' }, 'mode', 'cash'],
    ['refund with credit', { cash: 50, futureCredit: 50 }, 'mode', 'cash'],
    ['credit with cash', { mode: 'account_credit' }, 'mode', 'futureCredit'],
    ['repayment with credit', { mode: 'refund_and_request_repayment', cash: 0, futureCredit: 100, priceReduction: 0 }, 'mode', 'cash'],
    ['repayment price correction', { mode: 'refund_and_request_repayment' }, 'mode', 'priceReduction'],
    ['price adjustment with no reduction', { priceReduction: 0 }, 'mode', 'priceReduction'],
    ['unsupported mode', { mode: 'other' }, 'mode', 'mode'],
  ])('rejects %s', (_name, changes, code, field) => {
    expect(allocateInvoiceAdjustment({ ...input, ...changes } as InvoiceAdjustmentInput)).toMatchObject({ kind: 'invalid', code, field });
  });

  it.each([
    ['duplicate source', { lines: [line, line] }, 'snapshot'],
    ['unbalanced amount', { lines: [{ ...line, revenue: 99 }] }, 'snapshot'],
    ['invented exempt tax', { lines: [{ ...line, taxes: [{ taxId: 'tax', amount: 0 }] }] }, 'snapshot'],
    ['excessive quantity precision', { lines: [{ ...line, quantity: '0.0000001' }] }, 'snapshot'],
    ['prior component overrun', { priorCorrections: [{ ...line, quantity: '0', gross: 101, revenue: 101 }] }, 'prior_correction'],
    ['prior foreign tax identity', { priorCorrections: [{ ...line, quantity: '0', gross: 0, revenue: 0,
      taxes: [{ taxId: 'foreign', amount: 0 }] }] }, 'prior_correction'],
    ['prior exhausted quantity with remaining money', { priorCorrections: [{ ...line, gross: 50, revenue: 50 }] }, 'prior_correction'],
    ['prior conflicting currency', { priorCorrections: [{ ...line, currency: 'CAD' }] }, 'currency'],
    ['gross inconsistent with selection', { selection: { kind: 'lines', lines: [{ lineId: 'a', kind: 'gross', gross: 99 }] } }, 'totals'],
    ['gross beyond remaining eligibility', { gross: 101, cash: 101, priceReduction: 101, selection: { kind: 'custom' } }, 'selection'],
    ['selected quantity overrun', { selection: { kind: 'lines', lines: [{ lineId: 'a', kind: 'quantity', quantity: '1.01' }] } }, 'selection'],
    ['duplicate selection', { selection: { kind: 'lines', lines: [whole('a'), whole('a')] } }, 'selection'],
  ] satisfies Array<[string, Partial<PriceInput>, string]>)('rejects %s', (_name, changes, code) => {
    expect(allocateInvoiceAdjustment({ ...input, ...changes })).toMatchObject({ kind: 'invalid', code });
  });

  it('returns cash-only repayment with no revenue, tax or discount correction', () => {
    expect(allocated({
      mode: 'refund_and_request_repayment', currency: 'USD', fractionDigits: 2,
      gross: 7500, cash: 7500, futureCredit: 0, priceReduction: 0,
    })).toEqual({
      kind: 'allocated', amounts: {
        mode: 'refund_and_request_repayment', currency: 'USD', gross: 7500, cash: 7500, futureCredit: 0, priceReduction: 0,
      },
      lines: [],
    });
  });
});
