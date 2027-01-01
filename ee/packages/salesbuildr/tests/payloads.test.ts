import { describe, expect, it } from 'vitest';
import {
  buildCompanyPayload, buildContactPayload, buildInventories, buildProductPayload, companyNumber, mergeDeliveryAddresses,
  payloadHash, productTerm, stockCost, toWire, type CatalogRow, type ClientLocationRow,
} from '../src/lib/payloads';

const CLIENT = '11111111-2222-3333-4444-555555555555';
const client = { client_id: CLIENT, client_name: ' Tin Man Ltd ', url: 'https://tin.test', tax_id_number: null, lifecycle_status: 'active', default_currency_code: 'EUR' };
const location = (id: string, patch: Partial<ClientLocationRow> = {}): ClientLocationRow => ({
  location_id: id, client_id: CLIENT, location_name: `Site ${id}`, address_line1: `${id} Road`, address_line2: null, address_line3: null,
  city: 'Oz', state_province: null, postal_code: '1', country_code: 'US', phone: null, is_billing_address: false, is_default: false, ...patch,
});
const item: CatalogRow = {
  service_id: 'svc', service_name: 'Dock', description: null, sku: ' D-1 ', item_kind: 'product', is_active: true, category_id: null, default_rate: 1,
  unit_of_measure: 'each', billing_method: 'usage', cost: 1250, cost_currency: 'USD', vendor: 'Distributor', manufacturer: 'Maker', is_license: false,
  license_term: null, license_billing_cadence: null,
};
const context = { currency: 'USD', rate: 1999, categoryId: 'c', isSerialized: false, sendMpn: true };

describe('hash', () => {
  it('ignores key order and undefined, and sees every value change', () => {
    expect(payloadHash({ a: 1, b: { c: 2, d: undefined } })).toBe(payloadHash({ b: { c: 2 }, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
    expect(payloadHash([1, 2])).not.toBe(payloadHash([2, 1]));
  });
});

describe('company', () => {
  it('maps the billing location, other locations and a stable number', () => {
    const payload = buildCompanyPayload(client, [location('b', { is_default: true, phone: '555' }), location('a', { is_billing_address: true, address_line2: 'Suite 1' }), location('c')]);
    expect(payload).toMatchObject({
      name: 'Tin Man Ltd', number: 'ALGA-111111112222', type: 'customer', website: 'https://tin.test', telephone: '555', taxId: null, currency: 'EUR',
      externalIdentifier: `alga-${CLIENT}`,
      address: { street: 'a Road', apartment: 'Suite 1', city: 'Oz', zip: '1', state: '', country: 'US', companyName: 'Tin Man Ltd', contactName: '' },
    });
    expect((payload.deliveryAddresses as any[]).map((entry) => [entry.externalIdentifier, entry.companyName])).toEqual([['alga-b', 'Site b'], ['alga-c', 'Site c']]);
    expect(companyNumber(CLIENT)).toBe(companyNumber(CLIENT));
  });

  it('does not depend on the order rows arrive in, and marks a prospect', () => {
    const rows = [location('a'), location('b'), location('c')];
    expect(payloadHash(buildCompanyPayload(client, rows))).toBe(payloadHash(buildCompanyPayload(client, [...rows].reverse())));
    expect(buildCompanyPayload({ ...client, lifecycle_status: 'prospect' }, []).type).toBe('prospect');
  });

  it('keeps addresses typed in Salesbuildr and the ids it gave ours', () => {
    const merged = mergeDeliveryAddresses(
      [{ id: 'alga-a', externalIdentifier: 'alga-a', street: 'new' }],
      [{ id: 'x1', externalIdentifier: null, street: 'typed' }, { id: 'x2', externalIdentifier: 'alga-a', street: 'old' }, { id: 'x3', externalIdentifier: 'alga-gone' }],
    );
    expect(merged).toEqual([{ id: 'x1', externalIdentifier: null, street: 'typed' }, { id: 'x2', externalIdentifier: 'alga-a', street: 'new' }]);
  });
});

describe('wire form', () => {
  it('omits what AlgaPSA does not know and clears only what it sent before', () => {
    const first = toWire({ name: 'A', website: 'w', taxId: null, cost: 0 });
    expect(first).toEqual({ body: { name: 'A', website: 'w', cost: 0 }, sent: ['name', 'website'] });
    expect(toWire({ name: 'A', website: null, taxId: null }, first.sent).body).toEqual({ name: 'A', website: '' });
  });
});

it('sends every contact field the spec requires', () => {
  const contact = { contact_name_id: 'c1', client_id: CLIENT, full_name: 'Dorothy May Gale', email: 'd@oz.test', is_inactive: true };
  const phone = (canonical_type: string, phone_number: string, is_default = false) => ({ contact_name_id: 'c1', canonical_type, phone_number, is_default, display_order: 0 });
  expect(buildContactPayload(contact, [phone('mobile', '2', true), phone('fax', '9'), phone('work', '1')], 'com_1')).toEqual({
    firstName: 'Dorothy', middleName: '', lastName: 'May Gale', email: 'd@oz.test', phone: '1', mobilePhone: '2',
    companyId: 'com_1', companyExtId: `alga-${CLIENT}`, isActive: false, externalIdentifier: 'alga-c1',
  });
});

describe('product', () => {
  it('converts minor to major units by the currency\'s own exponent', () => {
    expect(buildProductPayload(item, context)).toMatchObject({ price: 19.99, cost: 12.5, mpn: 'D-1', internalProductId: 'D-1', vendor: 'Maker', term: 'one-time' });
    expect(buildProductPayload({ ...item, cost: 900, cost_currency: 'JPY' }, { ...context, currency: 'JPY', rate: 1500 })).toMatchObject({ price: 1500, cost: 900 });
  });

  it('leaves out a cost in another currency and a price that does not exist', () => {
    expect(buildProductPayload({ ...item, cost_currency: 'CAD' }, { ...context, rate: null })).toMatchObject({ cost: null, price: null });
    expect(buildProductPayload(item, { ...context, rate: 0 }).price).toBe(0);
  });

  it('names the term', () => {
    expect(productTerm({ ...item, is_license: true, license_term: 'annual', license_billing_cadence: 'monthly' })).toBe('month');
    expect(productTerm({ ...item, is_license: true, license_term: 'annual' })).toBe('year');
    expect(productTerm({ ...item, is_license: true, license_term: 'perpetual', license_billing_cadence: 'monthly' })).toBe('one-time');
    expect(productTerm({ ...item, item_kind: 'service', billing_method: 'fixed' })).toBe('month');
    expect(productTerm({ ...item, item_kind: 'service', billing_method: 'hourly' })).toBe('one-time');
  });
});

describe('stock', () => {
  const level = (location_id: string, on: number, reserved = 0, held = 0) => ({ location_id, quantity_on_hand: on, reserved_quantity: reserved, held_quantity: held });
  const available = (row: ReturnType<typeof level>) => row.quantity_on_hand - row.reserved_quantity - row.held_quantity;
  const levels = [level('a', 10, 2, 1), level('b', 4), level('client-site', 50)];
  const eligible = new Set(['a', 'b']);

  it('totals eligible locations without a location id, never below zero', () => {
    expect(buildInventories(levels, eligible, { mode: 'total', locationMap: {} }, 5, available)).toEqual([{ costPrice: 5, quantity: 11 }]);
    expect(buildInventories([level('a', 0, 3)], eligible, { mode: 'total', locationMap: {} }, 5, available)).toEqual([{ costPrice: 5, quantity: 0 }]);
  });

  it('sends one entry per mapped location, adding up locations that share one', () => {
    const entries = buildInventories(levels, eligible, { mode: 'per_location', locationMap: { a: 'W1', b: 'W2', 'client-site': 'W3' } }, 5, available);
    expect(entries).toEqual([{ costPrice: 5, quantity: 7, locationId: 'W1' }, { costPrice: 5, quantity: 4, locationId: 'W2' }]);
    expect(buildInventories(levels, eligible, { mode: 'per_location', locationMap: { a: 'W1', b: 'W1' } }, 5, available)).toEqual([{ costPrice: 5, quantity: 11, locationId: 'W1' }]);
  });

  it('prefers the average cost, then the catalog cost, and never invents one', () => {
    const base = { averageCost: 700, averageCostCurrency: 'USD', catalogCost: 900, catalogCostCurrency: 'USD', currency: 'USD' };
    expect(stockCost(base)).toBe(7);
    expect(stockCost({ ...base, averageCostCurrency: 'EUR' })).toBe(9);
    expect(stockCost({ ...base, averageCost: null, catalogCost: null })).toBeNull();
  });
});
