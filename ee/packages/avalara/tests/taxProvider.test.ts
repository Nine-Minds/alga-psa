/** The Avalara tax provider, with real credentials storage, against the AvaTax emulator. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvataxEmulatorCore } from '@alga-psa/emulator-avalara';
import { isTaxProviderError } from '@alga-psa/billing/lib/tax-provider/errors';
import type {
  TaxProvider,
  TaxProviderDocumentInput,
  TaxProviderLine,
  TaxProviderRefundInput,
} from '@alga-psa/billing/lib/tax-provider/types';
import { AVALARA_NO_CERTIFICATE } from '../src/lib/taxProvider/index';
import { ACCOUNTS, startHarness, type Harness } from './taxProviderHarness';

let h: Harness;
let provider: TaxProvider;
beforeAll(async () => { h = await startHarness(); });
afterAll(() => h.stop());
beforeEach(async () => {
  h.reset();
  provider = await h.connect('tenant-a');
});

const address = (region: string, line1 = '915 F St NW') =>
  ({ line1, line2: null, line3: null, city: 'Town', region, postalCode: '20004', countryCode: 'US' });
const DC = address('DC');
const WA = address('WA', '1 Branch Way');
const SELLER = address('WA', '9 Seller Rd');

const line = (lineId: string, amount: number, extra: Partial<TaxProviderLine> = {}): TaxProviderLine => ({
  lineId, itemId: `item-${lineId}`, amount, quantity: 1, taxCode: null, isExempt: false, isReverseCharge: false, taxRegion: null,
  description: lineId, address: DC, ...extra,
});
const document = (extra: Partial<TaxProviderDocumentInput> = {}): TaxProviderDocumentInput => ({
  documentCode: 'INV-1', currencyCode: 'USD', documentDate: '2026-06-26',
  customer: { clientId: 'client-1', name: 'Acme' },
  exemption: { isExempt: false, certificateNumber: null, usageCode: null },
  sellerAddress: SELLER, customerAddress: DC,
  lines: [line('a', 10000, { taxCode: 'P0000000', quantity: 3 }), line('b', 5000, { address: WA })],
  ...extra,
});
const refund = (extra: Partial<TaxProviderRefundInput> = {}): TaxProviderRefundInput => ({
  ...document({ documentCode: 'CM-1', documentDate: '2026-10-30' }),
  originalDocumentCode: 'INV-1', taxDate: '2026-06-26', taxDateSource: 'original_invoice', ...extra,
});
const ref = { documentCode: 'INV-1' };
const voided = { documentCode: 'INV-1', reason: 'voided' as const };

/** Every version the emulator holds, as `[type, status]`. */
const held = (core: AvataxEmulatorCore = h.sandbox) => core.transactions.map((doc) => [doc.type, doc.status]);
const posts = (core: AvataxEmulatorCore = h.sandbox) => core.requests.filter((request) => request.method === 'POST');
const loseNext = (operation: string) =>
  h.sandbox.armFault({ operation, status: 0, code: '', message: '', loseResponse: true, remaining: 1 });
const failNext = (operation: string, status: number, code = 'ServerError', message = 'Failed') =>
  h.sandbox.armFault({ operation, status, code, message, loseResponse: false, remaining: 1 });
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(() => { throw new Error('Expected a rejection'); }, (e: unknown) => e);
  expect(isTaxProviderError(error)).toBe(true);
  return error as Error & { kind: string; reason: string; retryAfterMs?: number };
};
const UNKNOWN = { kind: 'unknown_outcome', reason: 'unavailable' };

describe('mapping', () => {
  it('sends the document in major units with its codes, parties and addresses', async () => {
    await provider.calculate(document());
    const [{ path, body }] = posts() as Array<{ path: string; body: Record<string, any> }>;
    expect(path).toBe('/transactions/create');
    expect(body).toMatchObject({
      type: 'SalesInvoice', commit: false, code: 'INV-1', companyCode: 'DEFAULT', date: '2026-06-26',
      customerCode: 'client-1', currencyCode: 'USD',
    });
    expect(body.lines[0]).toMatchObject({
      number: 'a', amount: 100, quantity: 3, taxCode: 'P0000000', ref1: 'item-a',
      addresses: { shipFrom: { line1: '9 Seller Rd', region: 'WA', country: 'US' }, shipTo: { region: 'DC' }, billTo: { region: 'DC' } },
    });
    expect(body.lines[1].addresses.shipTo).toMatchObject({ line1: '1 Branch Way', region: 'WA' });
    expect(body.lines[0]).not.toHaveProperty('exemptionCode');
  });

  it('answers per line in minor units with jurisdiction detail', async () => {
    const result = await provider.calculate(document());
    expect(result).toMatchObject({ documentCode: 'INV-1', currencyCode: 'USD', totalAmount: 15000, taxableAmount: 15000, taxAmount: 1050 });
    expect(result.lines.map((entry) => [entry.lineId, entry.taxAmount])).toEqual([['a', 600], ['b', 450]]);
    expect(result.lines[0].jurisdictions).toEqual([{
      jurisdictionType: 'State', jurisdictionCode: '11', jurisdictionName: 'DISTRICT OF COLUMBIA', taxName: 'DC STATE TAX',
      ratePercent: 6, taxableAmount: 10000, taxAmount: 600,
    }]);
    expect(result.lines[1].jurisdictions.map((entry) => [entry.ratePercent, entry.taxAmount])).toEqual([[6.5, 325], [0.5, 25], [2, 100]]);
  });

  it('estimates as a SalesOrder and records nothing', async () => {
    expect((await provider.estimate(document())).taxAmount).toBe(1050);
    expect(posts()[0].body).toMatchObject({ type: 'SalesOrder', commit: false });
    expect(h.sandbox.transactions).toHaveLength(0);
  });

  it.each([
    ['JPY', 1005, 1005, 60],
    ['KWD', 12345, 12.345, 740],
  ])('uses the exponent of %s', async (currencyCode, amount, major, tax) => {
    const result = await provider.calculate(document({ currencyCode, lines: [line('a', amount)] }));
    expect((posts()[0].body as { lines: Array<{ amount: number }> }).lines[0].amount).toBe(major);
    // The emulator rounds tax to two decimals whatever the currency: KWD 0.7407 arrives as 0.740.
    expect(result).toMatchObject({ totalAmount: amount, taxAmount: tax });
  });

  it.each([
    ['a line without a delivery address', document({ lines: [line('a', 100), line('b', 100, { address: null })] })],
    ['a company without an address', document({ sellerAddress: null })],
    ['an empty document without a customer address', document({ lines: [], customerAddress: null })],
  ])('refuses %s without sending anything', async (_name, input) => {
    for (const work of [() => provider.calculate(input), () => provider.refund({ ...refund(), ...input })]) {
      expect(await failure(work())).toMatchObject({ reason: 'invalid_address', kind: 'needs_attention' });
    }
    expect(posts()).toHaveLength(0);
  });

  it('reports an address Avalara cannot use', async () => {
    const nowhere = { ...DC, region: null, postalCode: null };
    expect(await failure(provider.calculate(document({ lines: [line('a', 100, { address: nowhere })] }))))
      .toMatchObject({ reason: 'invalid_address' });
  });

  it('never reports a line missing from the answer as zero tax', async () => {
    h.intercept(async (_url, _init, send) => {
      const response = await send();
      const json = await response.json();
      json.lines = json.lines?.slice(1);
      return Response.json(json, { status: response.status });
    });
    expect((await failure(provider.estimate(document()))).message).toContain('line a');
    h.sandbox.requests.length = 0;
    await expect(failure(provider.refund(refund()))).resolves.toMatchObject(UNKNOWN);
  });
});

describe('exemption', () => {
  const exempt = (certificateNumber: string | null, usageCode: string | null = null) => ({ isExempt: true, certificateNumber, usageCode });

  it.each([
    ['no certificate or usage code', exempt(null), AVALARA_NO_CERTIFICATE],
    ['a certificate', exempt('CERT-1'), 'CERT-1'],
    ['a usage code Avalara knows', exempt(null, 'G'), AVALARA_NO_CERTIFICATE],
    ['a usage code Avalara does not know', exempt(null, 'ZZ'), AVALARA_NO_CERTIFICATE],
  ])('charges no tax on an exempt document with %s', async (_name, exemption, number) => {
    expect((await provider.calculate(document({ exemption }))).taxAmount).toBe(0);
    expect(h.sandbox.transactions[0]).toMatchObject({ exemptNo: number, totalExempt: 150 });
  });

  it('exempts one line without a certificate and keeps its tax code', async () => {
    const result = await provider.calculate(document({ lines: [line('a', 10000, { isExempt: true, taxCode: 'SW054000' }), line('b', 5000)] }));
    expect(result.lines.map((entry) => entry.taxAmount)).toEqual([0, 300]);
    expect(h.sandbox.transactions[0].exemptNo).toBe('');
    expect(h.sandbox.transactions[0].lines[0]).toMatchObject({ taxCode: 'SW054000', exemptAmount: 100 });
  });

  it('refuses tax on an exempt line', async () => {
    h.intercept(async (_url, init, send) => {
      const response = await send();
      if (init.method !== 'POST') return response;
      const json = await response.json();
      json.lines[0].tax = 1;
      return Response.json(json, { status: response.status });
    });
    expect(await failure(provider.estimate(document({ exemption: exempt(null) })))).toMatchObject({ reason: 'rejected' });
  });
});

describe('drafts and commits', () => {
  it('replaces the draft on repeat, and commits once', async () => {
    await provider.calculate(document());
    await provider.calculate(document({ lines: [line('a', 20000)] }));
    expect(held()).toEqual([['SalesInvoice', 'Saved']]);
    await provider.commit(ref);
    await provider.commit(ref);
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
    expect(h.sandbox.transactions[0].totalTax).toBe(12);
  });

  it('never alters a committed document through calculate', async () => {
    await provider.calculate(document());
    await provider.commit(ref);
    const before = structuredClone(h.sandbox.transactions);
    expect(await failure(provider.calculate(document({ lines: [line('a', 1)] })))).toMatchObject({ reason: 'rejected' });
    expect(h.sandbox.transactions).toEqual(before);
  });

  it('leaves a document that was committed while calculate was running', async () => {
    await provider.calculate(document());
    let raced = false;
    h.intercept(async (url, _init, send) => {
      const response = await send();
      if (!raced && url.pathname.endsWith('/transactions/INV-1')) {
        raced = true;
        h.sandbox.commit(h.sandbox.get('DEFAULT', 'INV-1'), { commit: true });
      }
      return response;
    });
    expect(await failure(provider.calculate(document({ lines: [line('a', 1)] })))).toMatchObject({ reason: 'rejected' });
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
    expect(h.sandbox.transactions[0].totalTax).toBe(10.5);
  });

  it('adjusts a draft that a plain create will not overwrite', async () => {
    await provider.calculate(document());
    failNext('POST /transactions/create', 400, 'DocumentCodeConflict');
    await provider.calculate(document({ lines: [line('a', 20000)] }));
    expect(held()).toEqual([['SalesInvoice', 'Saved']]);
    expect(h.sandbox.transactions[0].totalTax).toBe(12);
  });

  it('commits a sales draft that a committed return under the same code would hide', async () => {
    const code = { documentCode: 'CM-1' };
    await provider.calculate(document(code));
    await provider.refund(refund());
    expect(held()).toEqual([['SalesInvoice', 'Saved'], ['ReturnInvoice', 'Committed']]);

    await provider.commit(code);
    expect(held()).toEqual([['SalesInvoice', 'Committed'], ['ReturnInvoice', 'Committed']]);

    h.sandbox.requests.length = 0;
    await provider.commit(code);
    expect(posts()).toHaveLength(0);
  });

  it('cannot commit what was never calculated', async () => {
    expect(await failure(provider.commit(ref))).toMatchObject({ reason: 'not_found' });
  });

  it('cannot revive a voided document', async () => {
    await provider.calculate(document());
    await provider.void(voided);
    for (const work of [
      () => provider.calculate(document()),
      () => provider.commit(ref),
      () => provider.checkReopen(ref),
      () => provider.reopen(ref),
    ]) {
      expect(await failure(work())).toMatchObject({ reason: 'rejected', kind: 'needs_attention' });
    }
    expect(held()).toEqual([['SalesInvoice', 'Cancelled']]);
  });

  it('checkReopen verifies saved and committed documents without mutating or calling uncommit', async () => {
    // Missing document -> not_found.
    expect(await failure(provider.checkReopen(ref))).toMatchObject({ reason: 'not_found', kind: 'needs_attention' });

    // Saved document -> succeeds with zero POST calls and remains Saved.
    await provider.calculate(document());
    h.sandbox.requests.length = 0;
    await expect(provider.checkReopen(ref)).resolves.toBeUndefined();
    expect(posts()).toHaveLength(0);
    expect(held()).toEqual([['SalesInvoice', 'Saved']]);

    // Committed document -> succeeds with zero POST/uncommit calls and remains Committed.
    await provider.commit(ref);
    h.sandbox.requests.length = 0;
    await expect(provider.checkReopen(ref)).resolves.toBeUndefined();
    expect(posts()).toHaveLength(0);
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);

    // Locked document -> refused as locked with zero POST calls and remains Committed.
    h.sandbox.lock(h.sandbox.get('DEFAULT', 'INV-1'));
    h.sandbox.requests.length = 0;
    expect(await failure(provider.checkReopen(ref))).toMatchObject({ reason: 'locked', kind: 'needs_attention' });
    expect(posts()).toHaveLength(0);
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
  });

  it('checkReopen classifies typo company as bad_credentials and 503 on GET as retryable', async () => {
    await provider.calculate(document());
    await provider.commit(ref);

    failNext('GET /companies/:companyCode/transactions/:code', 503);
    expect(await failure(provider.checkReopen(ref))).toMatchObject({ kind: 'retryable', reason: 'unavailable' });
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);

    await h.store('tenant-a', { ...ACCOUNTS.sandbox, companyCode: 'TYPO' });
    const typo = await h.definition.forTenant('tenant-a');
    expect(await failure(typo.checkReopen(ref))).toMatchObject({ reason: 'bad_credentials', kind: 'needs_attention' });
  });

  it('reopens, safely twice and after a lost answer', async () => {
    await provider.calculate(document());
    await provider.commit(ref);
    loseNext('POST /companies/:companyCode/transactions/:code/uncommit');
    expect(await failure(provider.reopen(ref))).toMatchObject(UNKNOWN);
    await provider.reopen(ref);
    await provider.reopen(ref);
    expect(held()).toEqual([['SalesInvoice', 'Saved']]);
  });
});

describe('empty document', () => {
  it('is recorded as zero, so it commits, reopens and voids like any other', async () => {
    const empty = document({ lines: [] });
    expect((await provider.estimate(empty))).toMatchObject({ totalAmount: 0, taxAmount: 0, lines: [] });
    expect(posts()).toHaveLength(0);
    expect(await provider.calculate(empty)).toMatchObject({ totalAmount: 0, taxAmount: 0, lines: [] });
    await provider.commit(ref);
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
    await provider.reopen(ref);
    await provider.void(voided);
    expect(held()).toEqual([['SalesInvoice', 'Cancelled']]);
  });

  it('replaces the lines a draft used to have', async () => {
    await provider.calculate(document());
    await provider.calculate(document({ lines: [] }));
    await provider.commit(ref);
    expect(h.sandbox.transactions).toHaveLength(1);
    expect(h.sandbox.transactions[0]).toMatchObject({ totalAmount: 0, totalTax: 0 });
  });
});

describe('void', () => {
  it('counts an already voided and a never received document as done', async () => {
    await provider.void(voided);
    await provider.calculate(document());
    await provider.void({ ...voided, reason: 'deleted' });
    expect(posts().at(-1)?.body).toEqual({ code: 'DocDeleted' });
    await provider.void(voided);
    expect(held()).toEqual([['SalesInvoice', 'Cancelled']]);
  });

  it('counts a void that raced another one as done', async () => {
    await provider.calculate(document());
    failNext('POST /companies/:companyCode/transactions/:code/void', 400, 'TransactionAlreadyCancelled');
    await expect(provider.void(voided)).resolves.toBeUndefined();
  });

  it('voids a credit note, and both types under one code', async () => {
    await provider.refund(refund({ documentCode: 'INV-1' }));
    await provider.void(voided);
    expect(held()).toEqual([['ReturnInvoice', 'Cancelled']]);

    h.sandbox.transactions.length = 0;
    await provider.calculate(document());
    await provider.refund(refund({ documentCode: 'INV-1' }));
    await provider.void(voided);
    expect(held()).toEqual([['SalesInvoice', 'Cancelled'], ['ReturnInvoice', 'Cancelled']]);
  });

  it('does not take an unknown company for a missing document', async () => {
    await h.store('tenant-a', { ...ACCOUNTS.sandbox, companyCode: 'TYPO' });
    const typo = await h.definition.forTenant('tenant-a');
    expect(await failure(typo.void(voided))).toMatchObject({ reason: 'bad_credentials' });
    // Even when Avalara's wording does not say it is the company that is missing.
    h.intercept(async (url, _init, send) => {
      const response = await send();
      return response.status === 404 && url.pathname.includes('/transactions/')
        ? Response.json({ error: { code: 'EntityNotFoundError', message: 'Not found.' } }, { status: 404 })
        : response;
    });
    expect(await failure(typo.void(voided))).toMatchObject({ reason: 'bad_credentials' });
    expect(await failure(typo.commit(ref))).toMatchObject({ reason: 'bad_credentials' });
  });
});

describe('refunds', () => {
  beforeEach(async () => {
    await provider.calculate(document());
    await provider.commit(ref);
    h.sandbox.setRate({ region: 'DC', effectiveDate: '2026-10-01', jurisdictions: [{ jurisType: 'State', jurisCode: '11', jurisName: 'DC', rate: 0.1 }] });
    h.sandbox.requests.length = 0;
  });

  it('records a committed return, taxed at the original date, with negative results', async () => {
    const result = await provider.refund(refund());
    expect(result).toMatchObject({ documentCode: 'CM-1', totalAmount: -15000, taxableAmount: -15000, taxAmount: -1050 });
    expect(result.lines.map((entry) => entry.taxAmount)).toEqual([-600, -450]);
    expect(posts()[0]).toMatchObject({ path: '/transactions/createoradjust' });
    expect((posts()[0].body as { createTransactionModel: unknown }).createTransactionModel).toMatchObject({
      type: 'ReturnInvoice', commit: true, date: '2026-10-30', referenceCode: 'INV-1',
      taxOverride: { type: 'TaxDate', taxDate: '2026-06-26' },
    });
  });

  it('leaves one committed return after a lost answer and repeats', async () => {
    loseNext('POST /transactions/createoradjust');
    expect(await failure(provider.refund(refund()))).toMatchObject(UNKNOWN);
    const first = await provider.refund(refund());
    expect(await provider.refund(refund())).toEqual(first);
    expect(held()).toEqual([['SalesInvoice', 'Committed'], ['ReturnInvoice', 'Committed']]);
  });

  it('still answers a repeat once the return is filed', async () => {
    const first = await provider.refund(refund());
    h.sandbox.lock(h.sandbox.get('DEFAULT', 'CM-1', 'ReturnInvoice'));
    expect(await provider.refund(refund())).toEqual(first);
  });

  it('can be reopened and recorded again', async () => {
    await provider.refund(refund());
    await provider.reopen({ documentCode: 'CM-1' });
    expect(held()[1]).toEqual(['ReturnInvoice', 'Saved']);
    await provider.commit({ documentCode: 'CM-1' });
    expect(held()[1]).toEqual(['ReturnInvoice', 'Committed']);
    await provider.reopen({ documentCode: 'CM-1' });
    await provider.refund(refund());
    expect(held()[1]).toEqual(['ReturnInvoice', 'Committed']);
    expect(held()).toHaveLength(2);
  });

  it('refuses a code that holds a committed sale', async () => {
    expect(await failure(provider.refund(refund({ documentCode: 'INV-1' })))).toMatchObject({ reason: 'rejected' });
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
  });
});

describe('failures', () => {
  it.each([
    ['calculate', 'POST /transactions/create', () => provider.calculate(document()), 'Saved'],
    ['commit', 'POST /companies/:companyCode/transactions/:code/commit', () => provider.commit(ref), 'Committed'],
    ['void', 'POST /companies/:companyCode/transactions/:code/void', () => provider.void(voided), 'Cancelled'],
  ])('resolves a lost answer to %s by repeating it', async (name, operation, work, status) => {
    if (name !== 'calculate') await provider.calculate(document());
    loseNext(operation);
    expect(await failure(work())).toMatchObject(UNKNOWN);
    await work();
    expect(held()).toEqual([['SalesInvoice', status]]);
  });

  it('reports a filed document as locked and leaves it alone', async () => {
    await provider.calculate(document());
    await provider.commit(ref);
    h.sandbox.lock(h.sandbox.get('DEFAULT', 'INV-1'));
    for (const work of [
      () => provider.checkReopen(ref),
      () => provider.reopen(ref),
      () => provider.void(voided),
      () => provider.calculate(document()),
    ]) {
      expect(await failure(work())).toMatchObject({ reason: 'locked', kind: 'needs_attention' });
    }
    await expect(provider.commit(ref)).resolves.toBeUndefined();
    expect(held()).toEqual([['SalesInvoice', 'Committed']]);
  });

  it('reports a lock that Avalara only mentions on the write', async () => {
    await provider.calculate(document());
    failNext('POST /companies/:companyCode/transactions/:code/void', 400, 'CannotModifyLockedTransaction');
    expect(await failure(provider.void(voided))).toMatchObject({ reason: 'locked' });
  });

  it('carries the wait Avalara asks for when rate limited', async () => {
    h.intercept(async () => new Response('{"error":{"code":"RateLimit","message":"Slow down."}}', { status: 429, headers: { 'retry-after': '30' } }));
    for (const work of [() => provider.estimate(document()), () => provider.calculate(document()), () => provider.void(voided)]) {
      expect(await failure(work())).toMatchObject({ kind: 'retryable', reason: 'unavailable', retryAfterMs: 30_000 });
    }
  });

  it('knows a server error on a write may have recorded something, and on a read did not', async () => {
    failNext('POST /transactions/create', 503);
    expect(await failure(provider.calculate(document()))).toMatchObject(UNKNOWN);
    failNext('POST /transactions/create', 503);
    expect(await failure(provider.estimate(document()))).toMatchObject({ kind: 'retryable' });
    failNext('GET /companies/:companyCode/transactions/:code', 503);
    expect(await failure(provider.commit(ref))).toMatchObject({ kind: 'retryable' });
  });

  it('classifies what it did not expect', async () => {
    const input = document({ lines: [line('a', 100, { address: undefined as never })], sellerAddress: {} as never, currencyCode: 'NOPE!' });
    await failure(provider.calculate(input));
  });
});

describe('credentials', () => {
  it('tests the connection, including the company', async () => {
    await expect(provider.testConnection()).resolves.toBeUndefined();
    for (const wrong of [{ licenseKey: 'wrong-license-key' }, { companyCode: 'TYPO' }]) {
      await h.store('tenant-a', { ...ACCOUNTS.sandbox, ...wrong });
      const bad = await h.definition.forTenant('tenant-a');
      expect(await failure(bad.testConnection())).toMatchObject({ reason: 'bad_credentials', kind: 'needs_attention' });
    }
  });

  it('refuses a tenant that has none', async () => {
    expect(await failure(Promise.resolve(h.definition.forTenant('nobody')))).toMatchObject({ reason: 'bad_credentials' });
  });

  it.each([
    'not json top-secret-key',
    '{"licenseKey":"top-secret-key"}',
  ])('refuses a stored value that is not credentials without quoting it (%s)', async (stored) => {
    await h.store('tenant-a', stored);
    const error = await failure(Promise.resolve(h.definition.forTenant('tenant-a')));
    expect(error).toMatchObject({ reason: 'bad_credentials' });
    expect(error.cause).toBeUndefined();
    expect(`${error.message}${error.stack}`).not.toContain('top-secret');
  });

  it('keeps the license key out of errors and logs', async () => {
    const output: unknown[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation((...args) => { output.push(args); }));
    h.intercept(async () => new Response(`{"error":{"message":"bad ${ACCOUNTS.sandbox.licenseKey}"}}`, { status: 401 }));
    const error = await failure((await h.definition.forTenant('tenant-a')).testConnection());
    for (const spy of spies) spy.mockRestore();
    expect(error).toMatchObject({ reason: 'bad_credentials' });
    expect(JSON.stringify([output, error.message, String(error.cause)])).not.toContain(ACCOUNTS.sandbox.licenseKey);
  });

  it('treats an unreadable store as an outage, not as missing credentials', async () => {
    const spy = vi.spyOn(h.secrets, 'getTenantSecret').mockRejectedValueOnce(new Error('store down'));
    expect(await failure(Promise.resolve(h.definition.forTenant('tenant-a')))).toMatchObject({ reason: 'unavailable', kind: 'retryable' });
    expect(spy).toHaveBeenLastCalledWith('tenant-a', 'avalara_credentials', { strict: true });
    spy.mockRestore();
  });

  it('picks up changed and removed credentials without a restart', async () => {
    await provider.calculate(document());
    // Written straight to the store, as another process would.
    await h.store('tenant-a', ACCOUNTS.production);
    await (await h.definition.forTenant('tenant-a')).calculate(document());
    expect(h.production.transactions).toHaveLength(1);
    await h.store('tenant-a', null);
    expect(await failure(Promise.resolve(h.definition.forTenant('tenant-a')))).toMatchObject({ reason: 'bad_credentials' });
  });

  it('keeps two tenants apart while their calls are interleaved', async () => {
    const tenants = { sandbox: provider, production: await h.connect('tenant-b', 'production') };
    await Promise.all(Object.entries(tenants).flatMap(([environment, tenant]) => [1, 2, 3].map(async (index) => {
      const documentCode = `${environment}-${index}`;
      const own = await h.definition.forTenant(environment === 'sandbox' ? 'tenant-a' : 'tenant-b');
      await tenant.calculate(document({ documentCode, customer: { clientId: environment, name: environment } }));
      await own.commit({ documentCode });
    })));
    for (const environment of ['sandbox', 'production'] as const) {
      const core = h[environment];
      expect(core.transactions.map((doc) => [doc.code, doc.customerCode, doc.status]).sort())
        .toEqual([1, 2, 3].map((index) => [`${environment}-${index}`, environment, 'Committed']));
      // Each emulator accepts only its own account, and saw only its own codes and company.
      const other = environment === 'sandbox' ? 'production' : 'sandbox';
      expect(JSON.stringify(core.requests)).not.toContain(other);
      expect(JSON.stringify(core.requests)).not.toContain(ACCOUNTS[other].companyCode);
    }
  });
});
