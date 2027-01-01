/**
 * The emulator's wire contract over real HTTP, from Avalara's published AvaTax
 * REST v2 reference and integration guide. AlgaPSA's own client is driven
 * against this emulator from ee/packages/avalara/tests; importing product code
 * here would make the Nx graph circular.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import avalara from '../src/index';
import { AVATAX_DEFAULT_ACCOUNT_ID, AVATAX_DEFAULT_LICENSE_KEY, type AvataxEmulatorCore } from '../src/core';

let host: EmulatorHost;
let core: AvataxEmulatorCore;
let vendor: string;
let control: string;

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [avalara], controlPort: 0, ports: { avalara: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}/control/avalara`;
  vendor = `http://127.0.0.1:${started.ports.avalara}/api/v2`;
  core = host.instance('avalara').core as AvataxEmulatorCore;
});
afterAll(() => host.stop());
beforeEach(() => core.reset());

const basic = (secret: string) => `Basic ${Buffer.from(secret).toString('base64')}`;
const GOOD = basic(`${AVATAX_DEFAULT_ACCOUNT_ID}:${AVATAX_DEFAULT_LICENSE_KEY}`);

async function call(method: string, path: string, body?: unknown, authorization: string | null = GOOD) {
  const response = await fetch(`${vendor}${path}`, {
    method, headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json', 'x-avalara-client': 'test; 1; test; 1; test' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const arm = (fault: string, params: unknown) => fetch(`${control}/faults/${fault}/arm`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
});

const DC = { line1: '915 F St NW', city: 'Washington', region: 'DC', country: 'US', postalCode: '20004' };
const WA = { line1: '100 Ravine Ln NE', city: 'Bainbridge Island', region: 'WA', country: 'US', postalCode: '98110' };
const line = (number: string, amount: number, patch: Record<string, unknown> = {}) => ({ number, amount, quantity: 1, taxCode: 'P0000000', itemCode: 'Test SKU', ...patch });
/** The three lines Avalara's certification scenarios use. */
const invoice = (patch: Record<string, unknown> = {}) => ({
  type: 'SalesInvoice', code: 'INV-1', companyCode: 'DEFAULT', date: '2026-06-26', customerCode: 'CUST-1',
  addresses: { shipFrom: WA, shipTo: DC }, lines: [line('1', 100), line('2', 75), line('3', 10, { taxCode: 'FR020100' })], ...patch,
});
const create = (patch: Record<string, unknown> = {}, include = '?$include=Lines,Details') => call('POST', `/transactions/create${include}`, invoice(patch));
const DOC = '/companies/DEFAULT/transactions/INV-1';

describe('sign-in', () => {
  it('pings with 200 whatever the credentials are, and says whether they work', async () => {
    expect((await call('GET', '/utilities/ping')).body).toMatchObject({ authenticated: true, authenticationType: 'LicenseKey' });
    const refused = await call('GET', '/utilities/ping', undefined, basic('1:nope'));
    expect([refused.status, refused.body.authenticated]).toEqual([200, false]);
  });

  it('refuses everything else with the AvaTax error envelope', async () => {
    const missing = await call('GET', '/companies', undefined, null);
    expect([missing.status, missing.body.error.code]).toEqual([401, 'AuthenticationIncomplete']);
    const wrong = await call('GET', '/companies', undefined, basic('1:nope'));
    expect([wrong.status, wrong.body.error.code]).toEqual([401, 'AuthenticationException']);
    expect(wrong.body.error.details[0]).toMatchObject({ severity: 'Error' });
  });
});

describe('lists', () => {
  it('filters and pages with @recordsetCount and @nextLink', async () => {
    core.addCompany({ companyCode: 'TEAPARTY' });
    core.addCompany({ companyCode: 'CLOSED', isActive: false });
    const active = await call('GET', `/companies?$filter=${encodeURIComponent("isActive eq true and companyCode eq 'TEAPARTY'")}`);
    expect(active.body.value.map((company: any) => company.companyCode)).toEqual(['TEAPARTY']);
    const first = await call('GET', '/companies?$top=2');
    expect(first.body['@recordsetCount']).toBe(3);
    const next = new URL(first.body['@nextLink']);
    expect((await call('GET', `/companies${next.search}`)).body).toMatchObject({ value: [{ companyCode: 'CLOSED' }] });
    expect((await call('GET', '/companies?$top=2&$skip=2')).body['@nextLink']).toBeUndefined();
  });

  it('serves tax codes and entity use codes, and refuses filters it does not model', async () => {
    expect((await call('GET', `/definitions/taxcodes?$filter=${encodeURIComponent("taxCode startsWith 'FR'")}`)).body.value).toHaveLength(1);
    expect((await call('GET', '/definitions/entityusecodes')).body.value).toContainEqual(expect.objectContaining({ code: 'G' }));
    expect((await call('GET', `/companies?$filter=${encodeURIComponent('id between 1 and 2')}`)).status).toBe(501);
  });
});

describe('calculation', () => {
  it('estimates without recording when the type is left out', async () => {
    const estimate = await create({ type: undefined });
    expect(estimate.status).toBe(201);
    expect(estimate.body).toMatchObject({ type: 'SalesOrder', status: 'Temporary', id: 0, totalTax: 11.1 });
    expect(core.transactions).toHaveLength(0);
  });

  it('returns lines only when asked', async () => {
    const plain = await create({}, '');
    expect(plain.body.lines).toBeUndefined();
    expect(plain.body.summary).toHaveLength(1);
    expect(plain.body.addresses).toHaveLength(2);
    const lines = await call('GET', `${DOC}?$include=Lines`);
    expect(lines.body.lines.map((entry: any) => entry.tax)).toEqual([6, 4.5, 0.6]);
    expect(lines.body.lines[0].details).toBeUndefined();
  });

  it('spreads a discount as Avalara\'s example does', async () => {
    const { body } = await create({ discount: 50, lines: [line('1', 100, { discounted: true }), line('2', 75, { discounted: true }), line('3', 10, { taxCode: 'FR020100' })] });
    expect(body.totalDiscount).toBe(50);
    expect(body.lines.map((entry: any) => entry.discountAmount)).toEqual([28.57, 21.43, 0]);
  });

  it('exempts a customer by entity use code as Avalara\'s example does', async () => {
    expect((await create({ entityUseCode: 'G' })).body).toMatchObject({ totalAmount: 185, totalExempt: 185, totalTaxable: 0, totalTax: 0, customerUsageType: 'G' });
  });

  it('charges nothing where the company does not collect or the code is not taxable', async () => {
    expect((await create({ type: 'SalesOrder', addresses: { singleLocation: { ...DC, region: 'OR' } } })).body.totalTax).toBe(0);
    core.setRate({ region: 'DC', jurisdictions: [{ jurisType: 'State', jurisCode: '11', jurisName: 'DC', rate: 0.06 }], nontaxableTaxCodes: ['FR020100'] });
    expect((await create()).body.lines.map((entry: any) => entry.isItemTaxable)).toEqual([true, true, false]);
  });

  it('splits tax per jurisdiction and follows a line\'s own address', async () => {
    const { body } = await create({ lines: [line('1', 100, { addresses: { shipTo: WA } }), line('2', 100)] });
    expect(body.lines[0].details.map((detail: any) => [detail.jurisType, detail.tax])).toEqual([['State', 6.5], ['County', 0.5], ['City', 2]]);
    expect(body.totalTax).toBe(15);
  });

  it('applies a tax amount override and still reports what it calculated', async () => {
    const { body } = await create({ taxOverride: { type: 'TaxAmount', taxAmount: 10, reason: 'Imported' } });
    expect(body).toMatchObject({ totalTax: 10, totalTaxCalculated: 11.1 });
    expect(body.lines.reduce((sum: number, entry: any) => sum + entry.tax, 0)).toBeCloseTo(10, 10);
  });

  it.each([
    ['ValueRequiredError', { customerCode: '' }],
    ['ValueRequiredError', { date: undefined }],
    ['MissingLine', { lines: [] }],
    ['MissingAddress', { addresses: undefined }],
    ['InvalidAddress', { addresses: { shipTo: { line1: 'x' } } }],
    ['StringLengthError', { customerCode: 'x'.repeat(51) }],
  ])('refuses %s', async (code, patch) => {
    const refused = await create(patch);
    expect([refused.status, refused.body.error.code]).toEqual([400, code]);
    expect(core.transactions).toHaveLength(0);
  });

  it('answers 404 for an unknown company', async () => {
    const refused = await create({ companyCode: 'NOPE' });
    expect([refused.status, refused.body.error.code, refused.body.error.message]).toEqual([404, 'EntityNotFoundError', 'Company not found.']);
  });
});

describe('document lifecycle', () => {
  it('saves, commits, uncommits and voids', async () => {
    expect((await create()).body.status).toBe('Saved');
    expect((await call('POST', `${DOC}/commit`, { commit: true })).body.status).toBe('Committed');
    expect((await call('POST', `${DOC}/uncommit`)).body.status).toBe('Saved');
    expect((await call('POST', `${DOC}/void`, { code: 'DocVoided' })).body.status).toBe('Cancelled');
    expect((await call('POST', `${DOC}/void`, { code: 'DocVoided' })).body.error.code).toBe('TransactionAlreadyCancelled');
  });

  it('refuses to create over a committed code, and keeps it as Adjusted when adjusting', async () => {
    await create({ commit: true });
    expect((await create({ commit: true })).body.error.code).toBe('DocumentCodeConflict');
    const adjusted = await call('POST', '/transactions/createoradjust', { createTransactionModel: invoice({ commit: true, lines: [line('1', 200)] }) });
    expect(adjusted.body).toMatchObject({ status: 'Committed', version: 2, totalTax: 12 });
    expect(core.transactions.map((doc) => [doc.version, doc.status])).toEqual([[1, 'Adjusted'], [2, 'Committed']]);
  });

  it('overwrites an uncommitted document with the same code', async () => {
    await create();
    await create({ lines: [line('1', 1)] });
    expect(core.transactions).toHaveLength(1);
  });

  it('keeps the same code apart per document type and per company', async () => {
    await create({ commit: true });
    expect((await create({ type: 'ReturnInvoice', commit: true })).status).toBe(201);
    core.addCompany({ companyCode: 'TWO' });
    expect((await create({ companyCode: 'TWO', commit: true })).status).toBe(201);
    expect((await call('GET', `${DOC}?documentType=ReturnInvoice`)).body.type).toBe('ReturnInvoice');
  });

  it('locks a reported document', async () => {
    await create({ commit: true });
    await fetch(`${control}/actions/lock-transaction`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ companyCode: 'DEFAULT', code: 'INV-1' }),
    });
    for (const [action, body] of [['void', { code: 'DocVoided' }], ['uncommit', {}], ['adjust', { adjustmentReason: 'PriceAdjusted', newTransaction: invoice() }]] as const) {
      expect((await call('POST', `${DOC}/${action}`, body)).body.error.code).toBe('CannotModifyLockedTransaction');
    }
    expect((await call('POST', '/transactions/createoradjust', { createTransactionModel: invoice() })).body.error.code).toBe('CannotModifyLockedTransaction');
  });

  it('finds codes written with the URL escapes Avalara documents', async () => {
    await create({ code: 'A/B+C?D%E#F G' });
    const found = await call('GET', '/companies/DEFAULT/transactions/A_-ava2f-_B_-ava2b-_C_-ava3f-_D_-ava25-_E_-ava23-_F%20G');
    expect(found.body.code).toBe('A/B+C?D%E#F G');
  });
});

describe('refunds', () => {
  it('returns the tax of a ReturnInvoice as Avalara\'s example does', async () => {
    const { body } = await create({
      type: 'ReturnInvoice', taxOverride: { type: 'TaxDate', taxDate: '2026-05-29', reason: 'Return' },
      lines: [line('1', -100), line('2', -75), line('3', -50, { taxCode: 'FR020100' })],
    });
    expect(body).toMatchObject({ totalAmount: -225, totalTaxable: -225, totalTax: -13.5, totalTaxCalculated: -13.5, taxDate: '2026-05-29' });
  });

  it('refunds at the rate of the original date', async () => {
    await create({ commit: true });
    core.setRate({ region: 'DC', effectiveDate: '2026-10-01', jurisdictions: [{ jurisType: 'State', jurisCode: '11', jurisName: 'DC', rate: 0.1 }] });
    const refund = (patch: Record<string, unknown>) => call('POST', `${DOC}/refund`, { refundDate: '2026-10-30', ...patch });
    expect((await refund({ refundTransactionCode: 'CM-1' })).body).toMatchObject({ code: 'CM-1', type: 'ReturnInvoice', status: 'Committed', date: '2026-10-30', taxDate: '2026-06-26', totalTax: -11.1 });
    expect((await refund({ refundTransactionCode: 'CM-2', refundType: 'Partial', refundLines: ['2'] })).body.totalTax).toBe(-4.5);
    expect((await refund({ refundTransactionCode: 'CM-3', refundType: 'Percentage', refundPercentage: 50 })).body.totalAmount).toBe(-92.5);
    expect((await refund({ refundType: 'Partial' })).body.error.code).toBe('RefundLinesRequired');
    expect((await refund({ refundType: 'TaxOnly' })).status).toBe(501);
  });
});

describe('addresses', () => {
  it('validates US and Canadian addresses and explains the ones it cannot', async () => {
    const good = await call('POST', '/addresses/resolve', DC);
    expect(good.body.validatedAddresses[0]).toMatchObject({ line1: '915 F ST NW', region: 'DC' });
    for (const address of [{ ...DC, postalCode: '00000' }, { ...DC, country: 'GB' }, { region: 'DC' }]) {
      const refused = await call('POST', '/addresses/resolve', address);
      expect([refused.status, refused.body.messages[0].severity]).toEqual([200, 'Error']);
    }
  });
});

describe('faults', () => {
  it('fails an operation for a number of requests', async () => {
    await arm('operation-fault', { operation: 'POST /transactions/*', status: 503 });
    expect((await create()).status).toBe(503);
    expect((await create()).status).toBe(201);
  });

  it('records the document although the answer is lost, and createoradjust recovers', async () => {
    await arm('lost-response', { operation: 'POST /transactions/create' });
    await expect(create({ commit: true })).rejects.toThrow();
    expect((await call('GET', DOC)).body.status).toBe('Committed');
    expect((await call('POST', '/transactions/createoradjust', { createTransactionModel: invoice({ commit: true }) })).status).toBe(201);
  });

  it('changes nothing for an $include or an operation it does not model', async () => {
    expect((await create({}, '?$include=ForceTimeout')).status).toBe(501);
    expect(core.transactions).toHaveLength(0);
    expect((await call('POST', `${DOC}/settle`, {})).status).toBe(501);
  });

  it('restores a snapshot', async () => {
    await create();
    const saved = JSON.parse(JSON.stringify(core.snapshot()));
    core.reset();
    core.restore(saved);
    expect((await call('GET', DOC)).status).toBe(200);
  });
});
