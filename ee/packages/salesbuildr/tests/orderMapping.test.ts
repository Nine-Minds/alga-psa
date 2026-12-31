import { describe, expect, it } from 'vitest';
import type { SalesbuildrQuoteDto } from '../src/lib/client';
import { salesbuildrIntakeSettingsSchema } from '../src/lib/contracts';
import { OrderMappingError, mapOrder, quoteHash, reduceQuote, type OrderReferences } from '../src/lib/orderMapping';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const BOARD = '99999999-2222-4333-8444-555555555555';

const item = (patch: Record<string, unknown> = {}) => ({
  name: 'Dock', description: null, quantity: 2, price: 100.5, cost: 60, term: 'one-time', mpn: 'D-1', manufacturer: { name: 'Maker' },
  product: { id: 'p1', name: 'Dock' }, ...patch,
});
const quote = (patch: Record<string, unknown> = {}) => ({
  id: 'q1', number: 'Q-7', title: 'New office', status: 'ordered', approvedAt: '2026-12-19T09:00:00.000Z', poNumber: 'PO-1',
  link: 'https://acme.salesbuildr.com/quote/q1', shareLink: 'https://acme.salesbuildr.com/share/secret', tenantCurrency: 'USD', currency: 'EUR',
  company: { id: 'c1', name: 'Acme' }, contact: { id: 'k1', name: 'Dana', email: 'dana@acme.test' }, opportunity: { id: 'o1', name: 'Office' },
  approvers: [{ name: 'Lee', email: 'lee@acme.test', date: '2026-12-19T09:00:00.000Z' }], items: [item()], totals: [{ price: 201 }], ...patch,
}) as unknown as SalesbuildrQuoteDto;
const references: OrderReferences = { clientId: 'client', contactId: 'contact', opportunityId: 'opportunity', serviceIds: new Map([['p1', 'service']]) };
const settings = (patch = {}) => salesbuildrIntakeSettingsSchema.parse({ enabled: true, ...patch });
const map = (patch: Record<string, unknown> = {}, intake = {}, refs: Partial<OrderReferences> = {}) =>
  mapOrder(reduceQuote(quote(patch)), { ...references, ...refs }, settings(intake), NOW, (name) => `Einrichtung: ${name}`);
const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { if (error instanceof OrderMappingError) return [error.code, error.detail]; throw error; }
  return null;
};

describe('an ordered quote', () => {
  it('becomes an import input in the account currency, in minor units', () => {
    const { order, warnings } = map();
    expect(warnings).toEqual([]);
    expect(order).toEqual({
      source: { system: 'salesbuildr', external_quote_id: 'q1', external_number: 'Q-7', url: 'https://acme.salesbuildr.com/quote/q1' },
      client_id: 'client', contact_id: 'contact', opportunity_id: 'opportunity', currency_code: 'USD', title: 'New office', po_number: 'PO-1',
      accepted_at: '2026-12-19T09:00:00.000Z', accepted_by: { name: 'Lee', email: 'lee@acme.test' }, discount: null,
      lines: [{ service_id: 'service', description: 'Dock', quantity: 2, unit_price: 10050, cost: 6000, is_recurring: false }],
      options: {
        one_time_products: 'sales_order', new_ticket: null, recurring_lines: 'draft_contract', create_missing_products: false,
        product_service_type_id: null, win_opportunity: true,
      },
    });
  });

  it('never keeps the customer\'s own link, and hashes the same quote the same', () => {
    const snapshot = reduceQuote(quote());
    expect(JSON.stringify(snapshot)).not.toContain('secret');
    expect(quoteHash(snapshot)).toBe(quoteHash(JSON.parse(JSON.stringify(snapshot))));
    expect(quoteHash(snapshot)).not.toBe(quoteHash(reduceQuote(quote({ title: 'Other' }))));
  });

  it('maps terms, setup fees, free text and empty lines', () => {
    const { order, sources } = map({
      items: [
        item({ name: 'Care', term: 'month', price: 25, cost: null, quantity: 10, setupPrice: 5, setupCost: 1 }),
        item({ name: 'Licence', term: 'year', product: { id: 'p1' } }),
        item({ name: 'Labour', product: null, mpn: null, description: '<p>On <b>site</b></p>' }),
        item({ name: 'Nothing', quantity: 0, price: null }),
      ],
      totals: [],
    });
    expect(order.lines).toEqual([
      { service_id: 'service', description: 'Care', quantity: 10, unit_price: 2500, is_recurring: true, billing_frequency: 'monthly' },
      { custom: true, description: 'Einrichtung: Care', quantity: 10, unit_price: 500, cost: 100, is_recurring: false },
      { service_id: 'service', description: 'Licence', quantity: 2, unit_price: 10050, cost: 6000, is_recurring: true, billing_frequency: 'annually' },
      { custom: true, description: 'Labour - On site', quantity: 2, unit_price: 10050, cost: 6000, is_recurring: false },
    ]);
    // One for each line above, so a line the import names is found again.
    expect(sources.map(({ name, product }) => [name, product?.id ?? null])).toEqual([['Care', 'p1'], ['Care', null], ['Licence', 'p1'], ['Labour', null]]);
  });

  it.each([['week', 'weekly'], ['month', 'monthly'], ['quarter', 'quarterly'], ['6-month', 'semi-annually'], ['year', 'annually']])('bills a line per %s %s', (term, billing_frequency) => {
    const { order, warnings } = map({ items: [item({ term })] });
    expect([warnings, order.lines]).toMatchObject([[], [{ is_recurring: true, billing_frequency }]]);
  });

  it('describes an unlinked product by its part number, and by name only when products may be created', () => {
    const refs = { serviceIds: new Map() };
    expect(map({}, {}, refs).order.lines[0]).toMatchObject({ product: { name: 'Dock', sku: 'D-1', manufacturer: 'Maker' } });
    const nameless = { items: [item({ mpn: null })] };
    expect(refusal(() => map(nameless, {}, refs))).toEqual(['unknown_product', 'Dock']);
    expect(map(nameless, { createMissingProducts: true, productServiceTypeId: BOARD }, refs).order.lines[0]).toMatchObject({ product: { name: 'Dock' } });
  });

  it('refuses what it cannot carry over exactly, naming the record', () => {
    expect(refusal(() => map({}, {}, { clientId: null }))).toEqual(['unknown_company', 'Acme']);
    expect(refusal(() => map({ items: [item({ quantity: 1.5 })] }))).toEqual(['fractional_quantity', 'Dock × 1.5']);
    expect(refusal(() => map({ items: [item({ price: null })] }))).toEqual(['invalid_price', 'Dock']);
    expect(refusal(() => map({ items: [item({ price: -1 })] }))).toEqual(['invalid_price', 'Dock']);
    for (const term of ['3-year', 'trial', 'activation']) expect(refusal(() => map({ items: [item({ term })] }))).toEqual(['unknown_term', `Dock: ${term}`]);
    expect(refusal(() => map({ items: [item({ term: 'month', product: null })] }))).toEqual(['recurring_free_text', 'Dock']);
    expect(refusal(() => map({ items: [] }))).toEqual(['no_lines', null]);
  });

  it('opens a ticket per order on the chosen board, and wins only a linked opportunity', () => {
    const { order, warnings } = map({}, { oneTimeProducts: 'ticket_materials', ticketBoardId: BOARD }, { opportunityId: null, contactId: null });
    expect(order.options).toMatchObject({ one_time_products: 'ticket_materials', new_ticket: { board_id: BOARD, title: 'Q-7: New office' }, win_opportunity: false });
    expect(warnings).toEqual(['contact_not_linked', 'opportunity_not_linked']);
  });

  it('never dates an acceptance in the future, and falls back to the contact and the company', () => {
    expect(map({ approvedAt: '2027-01-01T00:00:00Z' }).order.accepted_at).toBe(NOW.toISOString());
    expect(map({ approvers: [] }).order.accepted_by).toEqual({ name: 'Dana', email: 'dana@acme.test' });
    expect(map({ approvers: [], contact: null }, {}, { contactId: null }).order.accepted_by).toEqual({ name: 'Acme', email: null });
    expect(map({ approvers: [{ name: 'Lee', email: 'not an address' }] }).order.accepted_by).toEqual({ name: 'Lee', email: null });
  });
});

describe('the whole-quote discount', () => {
  it('is a percentage or an amount', () => {
    expect(map({ discount: { type: 'percentage', name: 'Partner', finalPercentage: 0.125, finalAmount: 25.13 }, totals: [{ price: 175.87 }] }))
      .toMatchObject({ warnings: [], order: { discount: { type: 'percentage', percentage: 12.5, description: 'Partner' } } });
    expect(map({ discount: { type: 'amount', name: null, finalAmount: 20 }, totals: [{ price: 181 }] }))
      .toMatchObject({ warnings: [], order: { discount: { type: 'fixed', amount: 2000, description: null } } });
    expect(map({ discount: { type: 'amount', finalAmount: 0, finalPercentage: 0 } }).order.discount).toBeNull();
  });
});

describe('the total check', () => {
  const lines = [item(), item({ name: 'Care', term: 'month', price: 10, quantity: 3 })];
  it('accepts Salesbuildr\'s totals per period, or added up', () => {
    expect(map({ items: lines, totals: [{ price: 201 }, { price: 30 }] }).warnings).toEqual([]);
    expect(map({ items: lines, totals: [{ price: 231 }] }).warnings).toEqual([]);
    expect(map({ items: lines, totals: [] }).warnings).toEqual([]);
  });
  it('flags an order whose amounts do not add up', () => {
    expect(map({ totals: [{ price: 150 }] }).warnings).toEqual(['total_mismatch']);
  });
});
