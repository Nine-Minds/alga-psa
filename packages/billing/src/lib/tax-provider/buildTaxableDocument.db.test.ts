import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../actions/_dbTestUtils';
import { calculateAndDistributeTax } from '../../services/invoiceService';
import { createFakeTaxProvider } from '../../test-utils/fakeTaxProvider';
import { buildTaxableDocument } from './buildTaxableDocument';

// Real Postgres. Set TEST_DB_PORT and a private TEST_DB_NAME (test_*).

let db: Knex;
const tenant = uuidv4();
const otherTenant = uuidv4();
const serviceTypeId = uuidv4();
const client = { client_id: uuidv4(), tax_region: 'US-NY' };
const exemptClientId = uuidv4();
const sellerClientId = uuidv4();
const mainLocationId = uuidv4();
const branchLocationId = uuidv4();
const nyRateId = uuidv4();

/** Has an Alga rate. */
let ratedA: string;
let ratedB: string;
let ratedC: string;
/** No Alga rate; has its own provider tax code. */
let unratedCoded: string;

const address = (line1: string, city: string, region: string, postalCode: string) => ({
  line1, line2: null, line3: null, city, region, postalCode, countryCode: 'US',
});
const MAIN = address('1 Main St', 'Albany', 'NY', '12207');
const BRANCH = address('2 Branch Ave', 'Fresno', 'CA', '93701');
const SELLER = address('9 Seller Rd', 'Austin', 'TX', '73301');

async function insertLocation(clientId: string, locationId: string, at: typeof MAIN, flags: object) {
  await db('client_locations').insert({
    tenant,
    client_id: clientId,
    location_id: locationId,
    address_line1: at.line1,
    city: at.city,
    state_province: at.region,
    postal_code: at.postalCode,
    country_code: 'US',
    country_name: 'United States',
    ...flags,
  });
}

async function insertService(name: string, extra: Record<string, unknown> = {}) {
  const serviceId = uuidv4();
  await db('service_catalog').insert({
    tenant,
    service_id: serviceId,
    service_name: name,
    billing_method: 'fixed',
    custom_service_type_id: serviceTypeId,
    ...extra,
  });
  return serviceId;
}

async function insertInvoice(extra: Record<string, unknown> = {}) {
  const invoiceId = uuidv4();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    client_id: client.client_id,
    invoice_number: `TD-${uuidv4().slice(0, 8)}`,
    invoice_date: '2026-03-01',
    due_date: '2026-03-31',
    total_amount: 0,
    status: 'draft',
    ...extra,
  });
  return invoiceId;
}

async function insertCharge(invoiceId: string, netAmount: number, extra: Record<string, unknown> = {}) {
  const itemId = uuidv4();
  await db('invoice_charges').insert({
    tenant,
    invoice_id: invoiceId,
    item_id: itemId,
    description: 'Charge',
    quantity: 1,
    unit_price: netAmount,
    net_amount: netAmount,
    total_price: netAmount,
    is_taxable: true,
    ...extra,
  });
  return itemId;
}

async function insertFixedDetail(
  itemId: string,
  serviceId: string,
  amount: number,
  extra: { is_taxable?: boolean | null; tax_region?: string | null } = {},
) {
  const detailId = uuidv4();
  await db('invoice_charge_details').insert({
    tenant,
    item_detail_id: detailId,
    item_id: itemId,
    service_id: serviceId,
    config_id: uuidv4(),
    quantity: 2,
    rate: Math.round(amount / 2),
  });
  await db('invoice_charge_fixed_details').insert({
    tenant,
    item_detail_id: detailId,
    allocated_amount: amount,
    is_taxable: null,
    tax_region: null,
    ...extra,
  });
  return detailId;
}

async function insertProfile(clientId: string, extra: Record<string, unknown> = {}) {
  const profileId = uuidv4();
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: `Profile ${profileId.slice(0, 8)}`, ...extra,
  });
  return profileId;
}

/** A client of its own, with the default profile the database requires first. */
async function insertProfiledClient(extra: Record<string, unknown> = {}) {
  const clientId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Profiled ${clientId.slice(0, 8)}`, ...extra });
  await insertProfile(clientId, { is_default: true });
  return clientId;
}

async function fakeTaxByLine(document: Awaited<ReturnType<typeof buildTaxableDocument>>) {
  const provider = await createFakeTaxProvider().definition.forTenant(tenant);
  const calculation = await provider.calculate(document);
  return Object.fromEntries(calculation.lines.map((line) => [line.lineId, line.taxAmount]));
}

/** Builds while recording every statement, so a write cannot go unnoticed. */
async function build(invoiceId: string, forTenant = tenant) {
  const statements: string[] = [];
  const record = (query: { sql: string }) => statements.push(query.sql);
  db.on('query', record);
  try {
    const document = await buildTaxableDocument(db, forTenant, invoiceId);
    const byLine = new Map(document.lines.map((line) => [line.lineId, line]));
    return { document, line: (lineId: string) => byLine.get(lineId)! };
  } finally {
    db.removeListener('query', record);
    expect(statements.filter((sql) => !/^select\b/i.test(sql))).toEqual([]);
  }
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();

  for (const [id, label] of [[tenant, 'a'], [otherTenant, 'b']]) {
    await db('tenants').insert({
      tenant: id,
      client_name: `Taxable document ${label}`,
      email: `taxable-document-${label}-${id.slice(0, 8)}@example.invalid`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  for (const region of ['US-NY', 'US-CA']) {
    await db('tax_regions').insert({ tenant, region_code: region, region_name: region });
  }
  await db('tax_rates').insert({
    tenant, tax_rate_id: nyRateId, region_code: 'US-NY', tax_percentage: 10, start_date: '2020-01-01',
  });
  ratedA = await insertService('Monitoring', { tax_rate_id: nyRateId });
  ratedB = await insertService('Training', { tax_rate_id: nyRateId });
  ratedC = await insertService('Backup', { tax_rate_id: nyRateId });
  unratedCoded = await insertService('Unrated', { provider_tax_code: 'SW054000' });

  await db('clients').insert([
    { tenant, client_id: client.client_id, client_name: 'Acme' },
    { tenant, client_id: exemptClientId, client_name: 'Charity', is_tax_exempt: true, tax_exemption_certificate: 'CERT-1' },
    { tenant, client_id: sellerClientId, client_name: 'The MSP' },
  ]);
  await insertLocation(client.client_id, mainLocationId, MAIN, { is_default: true, is_billing_address: true });
  await insertLocation(client.client_id, branchLocationId, BRANCH, {});
  await insertLocation(sellerClientId, uuidv4(), SELLER, { is_default: true, is_billing_address: true });
  await db('tenant_companies').insert({ tenant, client_id: sellerClientId, is_default: true });
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: client.client_id, tax_rate_id: nyRateId, is_default: true,
  });
}, 600_000);

afterAll(async () => {
  await db?.destroy();
});

describe('buildTaxableDocument against internal tax calculation', () => {
  it('matches the taxable base per region for a bundle, percentage discount, credit and two locations', async () => {
    const invoiceId = await insertInvoice();
    const bundle = await insertCharge(invoiceId, 90000, { description: 'Bundle', location_id: mainLocationId });
    const inheritsAll = await insertFixedDetail(bundle, ratedA, 40000);
    const exempt = await insertFixedDetail(bundle, ratedB, 30000, { is_taxable: false });
    const california = await insertFixedDetail(bundle, ratedC, 20000, { is_taxable: true, tax_region: 'US-CA' });
    const usage = await insertCharge(invoiceId, 10001, {
      service_id: ratedA, tax_region: 'US-CA', location_id: branchLocationId,
    });
    // A manual credit is saved as a discount; the other negative line is not.
    const credit = await insertCharge(invoiceId, -5000, {
      is_discount: true, discount_type: 'fixed', is_taxable: false, is_manual: true,
    });
    const negative = await insertCharge(invoiceId, -2000, { service_id: ratedA, is_manual: true });
    // 10% of 98001, stored stale.
    await insertCharge(invoiceId, -1, {
      is_discount: true, discount_type: 'percentage', discount_percentage: 10, is_taxable: false, is_manual: true,
    });

    const { document } = await build(invoiceId);

    const regionByLine: Record<string, string> = {
      [inheritsAll]: 'US-NY', [california]: 'US-CA', [usage]: 'US-CA',
    };
    const documentBases: Record<string, number> = {};
    for (const line of document.lines.filter((candidate) => !candidate.isExempt)) {
      const region = regionByLine[line.lineId];
      expect(region, `unexpected taxable line ${line.lineId}`).toBeDefined();
      documentBases[region] = (documentBases[region] ?? 0) + line.amount;
    }

    const calculateTax = vi.fn(async () => ({ taxAmount: 0, taxRate: 0 }));
    await db.transaction((trx) =>
      calculateAndDistributeTax(trx, invoiceId, client, { calculateTax } as any, tenant));
    const internalBases = Object.fromEntries(
      (calculateTax.mock.calls as unknown[][]).map((call) => [call[3] as string, call[1] as number]),
    );

    expect(documentBases).toEqual(internalBases);
    expect(documentBases).toEqual({ 'US-NY': 34080, 'US-CA': 25561 });

    // Discount 9800 + credit 5000 spread over 100001; no discount or credit lines.
    expect(Object.fromEntries(document.lines.map((line) => [line.lineId, line.amount]))).toEqual({
      [inheritsAll]: 34080,
      [exempt]: 25560,
      [california]: 17040,
      [usage]: 8521,
      [negative]: -2000,
    });
    expect(document.lines.map((line) => line.lineId)).not.toContain(credit);
    expect(document.lines.map((line) => line.lineId)).not.toContain(bundle);
    expect(document.lines.filter((line) => line.isExempt).map((line) => line.lineId).sort())
      .toEqual([exempt, negative].sort());

    expect(document).toMatchObject({
      documentCode: invoiceId,
      currencyCode: 'USD',
      documentDate: '2026-03-01',
      customer: { clientId: client.client_id, name: 'Acme' },
      exemption: { isExempt: false, certificateNumber: null, usageCode: null },
      sellerAddress: SELLER,
      customerAddress: MAIN,
    });
    const lines = new Map(document.lines.map((line) => [line.lineId, line]));
    expect(lines.get(exempt)).toMatchObject({
      itemId: bundle, quantity: 2, description: 'Training', address: MAIN, taxCode: null,
    });
    expect(lines.get(usage)).toMatchObject({ itemId: usage, quantity: 1, address: BRANCH });
  });
});

describe('buildTaxableDocument rules', () => {
  it('inherits null detail values from the parent charge', async () => {
    const invoiceId = await insertInvoice();
    const off = await insertCharge(invoiceId, 100, { is_taxable: false });
    const offRated = await insertFixedDetail(off, ratedA, 60);
    const offUnrated = await insertFixedDetail(off, unratedCoded, 40);
    const on = await insertCharge(invoiceId, 100);
    const onRated = await insertFixedDetail(on, ratedA, 100);

    const { line } = await build(invoiceId);

    // A provider invoice saves non-taxable only as a deliberate choice.
    expect(line(offRated).isExempt).toBe(true);
    expect(line(offUnrated).isExempt).toBe(true);
    expect(line(onRated).isExempt).toBe(false);
  });

  it('trusts the saved flag, and sends the line region, whether or not the service has a rate', async () => {
    const invoiceId = await insertInvoice();
    const flags = { is_taxable: false, tax_treatment: 'non_taxable' };
    const unrated = await insertCharge(invoiceId, 100, { ...flags, service_id: unratedCoded });
    const rated = await insertCharge(invoiceId, 100, { ...flags, service_id: ratedA, tax_region: 'US-CA' });
    const taxable = await insertCharge(invoiceId, 100, { service_id: unratedCoded });

    const { line } = await build(invoiceId);

    expect(line(unrated)).toMatchObject({ isExempt: true, taxCode: 'SW054000', taxRegion: 'US-NY' });
    expect(line(rated)).toMatchObject({ isExempt: true, taxRegion: 'US-CA' });
    expect(line(taxable)).toMatchObject({ isExempt: false, isReverseCharge: false });
  });

  it('exempts every line of an exempt client, or of an exempt billing profile', async () => {
    const forExemptClient = await insertInvoice({ client_id: exemptClientId });
    const first = await insertCharge(forExemptClient, 100, { service_id: ratedA });
    const clientResult = await build(forExemptClient);
    expect(clientResult.document.exemption).toEqual({ isExempt: true, certificateNumber: 'CERT-1', usageCode: null });
    expect(clientResult.line(first).isExempt).toBe(true);
    expect(clientResult.document.customerAddress).toBeNull();
    expect(clientResult.line(first).address).toBeNull();

    const profileId = uuidv4();
    await db('client_billing_profiles')
      .insert({ tenant, billing_profile_id: uuidv4(), client_id: client.client_id, name: 'Default', is_default: true });
    await db('client_billing_profiles').insert({
      tenant,
      billing_profile_id: profileId,
      client_id: client.client_id,
      name: 'Exempt plant',
      is_tax_exempt: true,
      tax_exemption_certificate: 'CERT-2',
    });
    const forProfile = await insertInvoice({ billing_profile_id: profileId });
    const second = await insertCharge(forProfile, 100, { service_id: ratedA });
    const profileResult = await build(forProfile);
    expect(profileResult.document.exemption).toMatchObject({ isExempt: true, certificateNumber: 'CERT-2' });
    expect(profileResult.line(second).isExempt).toBe(true);
  });

  it.each([
    ['taxable', 'exempt'],
    ['exempt', 'taxable'],
  ])('resolves a mixed invoice per charge: %s invoice profile, one %s-profile charge', async (invoiceKind, chargeKind) => {
    const clientId = await insertProfiledClient();
    const profiles: Record<string, string> = {
      taxable: await insertProfile(clientId, { is_tax_exempt: false }),
      exempt: await insertProfile(clientId, { is_tax_exempt: true, tax_exemption_certificate: 'CERT-3' }),
    };
    const invoiceId = await insertInvoice({ client_id: clientId, billing_profile_id: profiles[invoiceKind] });
    // No profile of its own, so the invoice's applies.
    const inherited = await insertCharge(invoiceId, 1000, { service_id: ratedA });
    const own = await insertCharge(invoiceId, 2000, { service_id: ratedA, billing_profile_id: profiles[chargeKind] });

    const { document, line } = await build(invoiceId);

    const byKind: Record<string, string> = { [invoiceKind]: inherited, [chargeKind]: own };
    expect(document.exemption).toEqual({ isExempt: false, certificateNumber: null, usageCode: null });
    expect(line(byKind.exempt).isExempt).toBe(true);
    expect(line(byKind.taxable).isExempt).toBe(false);
    expect(await fakeTaxByLine(document)).toEqual({
      [byKind.exempt]: 0,
      [byKind.taxable]: byKind.taxable === inherited ? 100 : 200,
    });
  });

  it('inherits the client exemption when the charge profile leaves it unset', async () => {
    const clientId = await insertProfiledClient({ is_tax_exempt: true, tax_exemption_certificate: 'CERT-4' });
    const taxed = await insertProfile(clientId, { is_tax_exempt: false });
    const unset = await insertProfile(clientId);
    const invoiceId = await insertInvoice({ client_id: clientId, billing_profile_id: taxed });
    const charge = await insertCharge(invoiceId, 100, { service_id: ratedA, billing_profile_id: unset });

    const { document, line } = await build(invoiceId);

    expect(line(charge).isExempt).toBe(true);
    expect(document.exemption).toMatchObject({ isExempt: true, certificateNumber: 'CERT-4' });
  });

  it('applies the parent charge profile to fixed-plan components', async () => {
    const clientId = await insertProfiledClient();
    const exemptProfile = await insertProfile(clientId, { is_tax_exempt: true });
    const invoiceId = await insertInvoice({ client_id: clientId });
    const bundle = await insertCharge(invoiceId, 100, { billing_profile_id: exemptProfile });
    const first = await insertFixedDetail(bundle, ratedA, 60);
    const second = await insertFixedDetail(bundle, ratedB, 40);
    const outside = await insertCharge(invoiceId, 100, { service_id: ratedA });

    const { document, line } = await build(invoiceId);

    expect([first, second, outside].map((id) => line(id).isExempt)).toEqual([true, true, false]);
    expect(document.exemption.isExempt).toBe(false);
  });

  it('gives no document certificate when exempt lines have different ones', async () => {
    const clientId = await insertProfiledClient();
    const one = await insertProfile(clientId, { is_tax_exempt: true, tax_exemption_certificate: 'CERT-5' });
    const two = await insertProfile(clientId, { is_tax_exempt: true, tax_exemption_certificate: 'CERT-6' });
    const invoiceId = await insertInvoice({ client_id: clientId });
    await insertCharge(invoiceId, 100, { billing_profile_id: one });
    await insertCharge(invoiceId, 100, { billing_profile_id: two });

    expect((await build(invoiceId)).document.exemption)
      .toEqual({ isExempt: true, certificateNumber: null, usageCode: null });
  });

  it('uses the service tax code, then the tenant default, then null', async () => {
    const invoiceId = await insertInvoice();
    const own = await insertCharge(invoiceId, 100, { service_id: unratedCoded });
    const inherited = await insertCharge(invoiceId, 100, { service_id: ratedA });
    const serviceless = await insertCharge(invoiceId, 100);

    expect((await build(invoiceId)).line(inherited).taxCode).toBeNull();

    await db('tenant_settings')
      .insert({ tenant, default_provider_tax_code: 'P0000000' })
      .onConflict('tenant')
      .merge();
    try {
      const { line } = await build(invoiceId);
      expect(line(own).taxCode).toBe('SW054000');
      expect(line(inherited).taxCode).toBe('P0000000');
      expect(line(serviceless).taxCode).toBe('P0000000');
    } finally {
      await db('tenant_settings').where({ tenant }).update({ default_provider_tax_code: null });
    }
  });

  it('recomputes a stale percentage discount without writing it', async () => {
    const invoiceId = await insertInvoice();
    const target = await insertCharge(invoiceId, 20000, { service_id: ratedA });
    const other = await insertCharge(invoiceId, 10000, { service_id: ratedA });
    await insertCharge(invoiceId, -1, {
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 25,
      applies_to_item_id: target,
      is_taxable: false,
    });
    const rows = () => db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('item_id');
    const before = await rows();

    const { line } = await build(invoiceId);

    expect(line(target).amount).toBe(15000);
    expect(line(other).amount).toBe(10000);
    expect(await rows()).toEqual(before);
  });

  it('floors lines at zero when a discount exceeds them', async () => {
    const invoiceId = await insertInvoice();
    const target = await insertCharge(invoiceId, 3000, { service_id: ratedA });
    const other = await insertCharge(invoiceId, 700, { service_id: ratedB });
    await insertCharge(invoiceId, -5000, {
      is_discount: true, discount_type: 'fixed', applies_to_item_id: target, is_taxable: false,
    });

    const { document, line } = await build(invoiceId);

    expect(line(target).amount).toBe(0);
    expect(line(other).amount).toBe(700);
    expect(document.lines).toHaveLength(2);
  });

  it.each([
    ['America/Los_Angeles', '2026-03-01T00:00:00Z'],
    ['Pacific/Kiritimati', '2026-03-01T23:30:00Z'],
  ])('keeps the invoice day under host timezone %s', async (timezone, stored) => {
    const invoiceId = await insertInvoice({ invoice_date: stored });
    const previous = process.env.TZ;
    process.env.TZ = timezone;
    try {
      expect(new Date(stored).getDate()).not.toBe(1);
      expect((await build(invoiceId)).document.documentDate).toBe('2026-03-01');
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('rejects another tenant\'s invoice id', async () => {
    const invoiceId = await insertInvoice();
    await expect(buildTaxableDocument(db, otherTenant, invoiceId)).rejects.toThrow(/not found/);
  });
});
