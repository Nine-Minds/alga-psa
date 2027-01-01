import { describe, expect, it, vi } from 'vitest';

type FakeRows = Record<string, any[]>;

function createFakeKnex(rows: FakeRows) {
  const knex: any = (table: string) => {
    const builder: any = {};
    for (const method of ['where', 'andWhere', 'whereIn', 'select', 'orderBy']) {
      builder[method] = () => builder;
    }
    builder.first = async () => rows[table]?.[0];
    builder.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve(rows[table] ?? []).then(onFulfilled, onRejected);
    return builder;
  };
  knex.schema = { hasTable: vi.fn(async () => false) };
  return knex;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn((knex: any) => ({
    table: (table: string) => knex(table),
    tenantJoin: () => undefined,
  })),
}));

import { expandAccountingExportCharges } from '../../src/services/accountingExportChargeExpansion';

describe('fixed-plan expansion seat pricing snapshots', () => {
  it.each([
    ['unit', 5599, 4, 1400, true],
    ['bundle', 5599, 1, 5599, undefined],
    [null, 5599, 1, 5599, undefined],
    ['bundle', 5600, 4, 1400, undefined],
    [null, 5600, 4, 1400, undefined],
  ])('uses %s snapshot pricing for allocation %s', async (basis, amount, quantity, rate, authoritative) => {
    const parent = { item_id: 'parent', service_id: null, is_manual: false, net_amount: amount, tax_amount: 560 };
    const knex = createFakeKnex({
      invoice_charges: [{ ...parent, bundle_presentation: basis === null ? null : JSON.stringify({ components: [
        { detailItemIds: ['other-detail', 'child'], pricingBasis: basis }
      ] }) }],
      'invoice_charge_details as d': [{ item_id: 'parent', item_detail_id: 'child', service_id: 'service',
        quantity: '4', rate: '1400', allocated_amount: amount, tax_amount: 560, pricing_basis: 'unit' }]
    });
    const result = await expandAccountingExportCharges(knex, 'tenant-1', new Map([['parent', parent]]), [
      { document_line_id: 'parent', amount_cents: amount + 560, payload: { metadata: { existing: 'kept' } } } as any
    ]);
    expect(result.charges.get('child')).toMatchObject({ quantity, unit_price: rate, net_amount: amount, tax_amount: 560 });
    expect((result.charges.get('child') as any).seat_quantity_authoritative).toBe(authoritative);
    expect(result.lines[0]).toMatchObject({ document_line_id: 'child', amount_cents: amount + 560,
      payload: { metadata: { existing: 'kept', allocation_detail_id: 'child', allocation_parent_charge_id: 'parent' } } });
    expect(result.charges.get('parent')).toBe(parent);
  });
});
