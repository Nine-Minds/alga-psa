/** The real client over HTTP against the AvaTax emulator. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import avalara, { AVATAX_DEFAULT_ACCOUNT_ID, AVATAX_DEFAULT_LICENSE_KEY, type AvataxEmulatorCore } from '@alga-psa/emulator-avalara';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { AvataxClient } from '../src/lib/client';

let host: EmulatorHost;
let core: AvataxEmulatorCore;
let baseUrl: string;
const connect = (licenseKey = AVATAX_DEFAULT_LICENSE_KEY) =>
  new AvataxClient({ accountId: AVATAX_DEFAULT_ACCOUNT_ID, licenseKey, environment: 'sandbox', appVersion: '0.0.0-test', baseUrl });
let client: AvataxClient;

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [avalara], controlPort: 0, ports: { avalara: 0 } });
  baseUrl = `http://127.0.0.1:${(await host.start()).ports.avalara}`;
  core = host.instance('avalara').core as AvataxEmulatorCore;
  client = connect();
});
afterAll(() => host.stop());
beforeEach(() => core.reset());

const DC = { line1: '915 F St NW', city: 'Washington', region: 'DC', country: 'US', postalCode: '20004' };
const invoice = (code = 'INV-1', amount = 100) => ({
  code, companyCode: 'DEFAULT', date: '2026-06-26', customerCode: 'CUST-1', addresses: { shipFrom: { ...DC, region: 'WA' }, shipTo: DC },
  lines: [{ number: 'charge-1', amount, taxCode: 'P0000000' }, { number: 'charge-2', amount: 50, taxCode: 'NT' }],
});

describe('setup', () => {
  it('tells working credentials from refused ones', async () => {
    await expect(client.testConnection()).resolves.toBeUndefined();
    await expect(connect('wrong-key').testConnection()).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(connect('wrong-key').listCompanies()).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
  });

  it('lists active companies past the first page', async () => {
    core.addCompany({ companyCode: 'CLOSED', isActive: false });
    for (let index = 0; index < 1100; index += 1) core.addCompany({ companyCode: `C${index}` });
    expect(await client.listCompanies()).toHaveLength(1101);
  });

  it('searches tax codes and reads entity use codes', async () => {
    core.addTaxCode({ taxCode: 'X1', description: "Mad Hatter's support" });
    expect((await client.searchTaxCodes("hatter's")).map((entry) => entry.taxCode)).toEqual(['X1']);
    expect((await client.searchTaxCodes('FR02', 10, 'taxCode')).map((entry) => entry.taxCode)).toEqual(['FR020100']);
    expect((await client.listEntityUseCodes()).map((entry) => entry.code)).toContain('G');
  });

  it('returns address problems as messages', async () => {
    expect((await client.resolveAddress(DC)).validatedAddresses).toHaveLength(1);
    expect((await client.resolveAddress({ ...DC, postalCode: '00000' })).messages?.[0].severity).toBe('Error');
  });

  it('sends the client header on every request', async () => {
    await client.testConnection();
    expect(core.requests[0].client).toMatch(/^AlgaPSA; 0\.0\.0-test; /);
  });
});

describe('invoices', () => {
  it('estimates per-line tax without recording a document', async () => {
    const estimate = await client.estimate(invoice());
    expect(estimate.totalTax).toBe(6);
    expect(estimate.lines?.map((line) => [line.lineNumber, line.tax])).toEqual([['charge-1', 6], ['charge-2', 0]]);
    expect(estimate.lines?.[0].details?.[0]).toMatchObject({ jurisType: 'State', rate: 0.06, tax: 6 });
    expect(core.transactions).toHaveLength(0);
  });

  it('records, commits and voids, with a code that needs escaping', async () => {
    const code = 'INV/2026 #7';
    expect((await client.createOrAdjust(invoice(code))).status).toBe('Saved');
    expect((await client.commit('DEFAULT', code)).status).toBe('Committed');
    expect((await client.getTransaction('DEFAULT', code))?.status).toBe('Committed');
    expect((await client.uncommit('DEFAULT', code)).status).toBe('Saved');
    expect((await client.void('DEFAULT', code)).status).toBe('Cancelled');
    await expect(client.void('DEFAULT', code)).rejects.toMatchObject({ code: 'already_voided' });
  });

  it('replaces a committed document and keeps the old version', async () => {
    await client.createOrAdjust(invoice(), { commit: true });
    const adjusted = await client.createOrAdjust(invoice('INV-1', 200), { commit: true, reason: 'PriceAdjusted' });
    expect([adjusted.totalTax, adjusted.version]).toEqual([12, 2]);
    expect(core.transactions.map((doc) => doc.status)).toEqual(['Adjusted', 'Committed']);
  });

  it('recovers when the answer to a commit is lost', async () => {
    core.armFault({ operation: 'POST /transactions/createoradjust', status: 0, code: '', message: '', loseResponse: true, remaining: 1 });
    await expect(client.createOrAdjust(invoice(), { commit: true })).rejects.toMatchObject({ code: 'unavailable', ambiguous: true });
    expect((await client.createOrAdjust(invoice(), { commit: true })).status).toBe('Committed');
    expect(core.transactions.filter((doc) => doc.status === 'Committed')).toHaveLength(1);
  });

  it('marks a server error on a write as ambiguous', async () => {
    core.armFault({ operation: '*', status: 503, code: 'ServerError', message: 'Down', loseResponse: false, remaining: 1 });
    await expect(client.createOrAdjust(invoice())).rejects.toMatchObject({ code: 'unavailable', status: 503, retryable: true, ambiguous: true });
  });

  it('separates a missing document, a missing company and a filed document', async () => {
    expect(await client.getTransaction('DEFAULT', 'NOPE')).toBeNull();
    await expect(client.getTransaction('NOPE', 'INV-1')).rejects.toMatchObject({ code: 'company_not_found' });
    await client.createOrAdjust(invoice(), { commit: true });
    core.lock(core.get('DEFAULT', 'INV-1'));
    await expect(client.void('DEFAULT', 'INV-1')).rejects.toMatchObject({ code: 'locked', options: { vendorCode: 'CannotModifyLockedTransaction' } });
  });

  it('refuses an invoice without an address', async () => {
    await expect(client.estimate({ ...invoice(), addresses: undefined })).rejects.toMatchObject({ code: 'invalid_address', retryable: false });
  });
});

describe('credit memos', () => {
  it('refunds an invoice at its own date, or records a return directly', async () => {
    await client.createOrAdjust(invoice(), { commit: true });
    core.setRate({ region: 'DC', effectiveDate: '2026-10-01', jurisdictions: [{ jurisType: 'State', jurisCode: '11', jurisName: 'DC', rate: 0.1 }] });
    const refund = await client.refund('DEFAULT', 'INV-1', { refundTransactionCode: 'CM-1', refundDate: '2026-10-30', refundType: 'Partial', refundLines: ['charge-1'] });
    expect(refund).toMatchObject({ code: 'CM-1', type: 'ReturnInvoice', status: 'Committed', totalTax: -6 });

    const direct = await client.createOrAdjust({
      ...invoice('CM-2', -40), date: '2026-10-30', lines: [{ number: '1', amount: -40 }], taxOverride: { type: 'TaxDate', taxDate: '2026-06-26', reason: 'Return' },
    }, { type: 'ReturnInvoice', commit: true });
    expect(direct.totalTax).toBe(-2.4);
  });
});
