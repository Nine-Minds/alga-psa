import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import qboEmulator from '../src/index';

let host: EmulatorHost;
let base: string;
let control: string;

async function controlPost(path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

async function authorizeRealm(realmId: string, clientId = 'alga-app', clientSecret = 'alga-secret') {
  const redirectUri = 'http://localhost/qbo/callback';
  const response = await fetch(`${base}/connect/oauth2?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, realmId })}`, { redirect: 'manual' });
  expect(response.status).toBe(302);
  const callback = new URL(response.headers.get('location')!);
  expect(callback.searchParams.get('realmId')).toBe(realmId);
  const exchange = await fetch(`${base}/oauth2/v1/tokens/bearer`, { method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri }) });
  expect(exchange.status).toBe(200);
  return exchange.json();
}

function api(path: string): string {
  return `${base}/v3/company/realm-sim${path}`;
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [qboEmulator], controlPort: 0, ports: { qbo: 0 } });
  const { controlPort, ports } = await host.start();
  base = `http://127.0.0.1:${ports.qbo}`;
  control = `http://127.0.0.1:${controlPort}`;
});

afterAll(async () => {
  await host.stop();
});

// Independent Intuit OAuth error contract:
// https://developers.intuit.com/app/developer/qbo/docs/develop/sdks-and-samples-collections/ruby/oauth-ruby-client
it.each([
  ['missing-auth', 'refresh_token', 401, 'invalid_client'],
  ['wrong-secret', 'refresh_token', 401, 'invalid_client'],
  ['valid', 'refresh_token', 400, 'invalid_grant'],
  ['valid', 'password', 400, 'unsupported_grant_type'],
])('returns OAuth errors separately from accounting faults (%s, %s)', async (credentials, grant, status, error) => {
  await controlPost('/control/qbo/seed/client', { clientId: 'contract-client', clientSecret: 'contract-secret' });
  const response = await fetch(`${base}/oauth2/v1/tokens/bearer`, {
    method: 'POST', headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(credentials === 'missing-auth' ? {} : { authorization: `Basic ${Buffer.from(`contract-client:${credentials === 'valid' ? 'contract-secret' : 'wrong'}`).toString('base64')}` }),
    },
    body: new URLSearchParams({ grant_type: String(grant), refresh_token: 'invalid-token' }),
  });
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body.error).toBe(error);
  expect(body.Fault).toBeUndefined();
});

// Tests narrate one protocol session (OAuth flow mints the token the later
// entity tests reuse); opt out of the server suite's intra-file shuffle.
describe('qbo emulator', { shuffle: false }, () => {
  let accessToken: string;
  let refreshToken: string;
  let authed: { authorization: string; 'content-type': string };

  it('completes the Intuit OAuth flow: authorize, code exchange, refresh rotation', async () => {
    await controlPost('/control/qbo/seed/client', { clientId: 'alga-app', clientSecret: 'alga-secret' });

    const authorize = new URL(`${base}/connect/oauth2`);
    authorize.search = new URLSearchParams({
      client_id: 'alga-app',
      redirect_uri: 'http://localhost/qbo/callback',
      state: 'csrf',
    }).toString();
    const redirect = await fetch(authorize, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const callback = new URL(redirect.headers.get('location')!);
    expect(callback.searchParams.get('realmId')).toBe('realm-sim');
    const code = callback.searchParams.get('code')!;

    const basic = Buffer.from('alga-app:alga-secret').toString('base64');
    const exchanged = await fetch(`${base}/oauth2/v1/tokens/bearer`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'http://localhost/qbo/callback' }),
    });
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json();
    expect(tokens.x_refresh_token_expires_in).toBeGreaterThan(0);

    const refreshed = await fetch(`${base}/oauth2/v1/tokens/bearer`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
    });
    expect(refreshed.status).toBe(200);
    const rotated = await refreshed.json();
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const reuse = await fetch(`${base}/oauth2/v1/tokens/bearer`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
    });
    expect(reuse.status).toBe(400);

    accessToken = rotated.access_token;
    refreshToken = rotated.refresh_token;
    authed = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  });

  it('speaks the v3 entity protocol with QBO semantics', async () => {
    const created = await fetch(api('/customer'), {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ DisplayName: 'Acme Rockets' }),
    });
    expect(created.status).toBe(200);
    const customer = ((await created.json()) as any).Customer;
    expect(customer.SyncToken).toBe('0');

    const duplicate = await fetch(api('/customer'), {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ DisplayName: 'Acme Rockets' }),
    });
    expect(duplicate.status).toBe(400);
    expect(((await duplicate.json()) as any).Fault.Error[0].code).toBe('6240');

    const query = encodeURIComponent(
      "SELECT Id, DisplayName, SyncToken, PrimaryEmailAddr FROM Customer WHERE DisplayName = 'Acme Rockets'",
    );
    const queried = (await (await fetch(api(`/query?query=${query}`), { headers: authed })).json()) as any;
    expect(queried.QueryResponse.Customer[0].Id).toBe(customer.Id);

    const invoiceResponse = await fetch(api('/invoice'), {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({
        CustomerRef: { value: customer.Id },
        TotalAmt: 999999,
        Line: [
          { DetailType: 'SalesItemLineDetail', Amount: 150, SalesItemLineDetail: { ItemRef: { value: 'svc' } } },
          { DetailType: 'SalesItemLineDetail', Amount: 50, SalesItemLineDetail: { ItemRef: { value: 'svc' } } },
        ],
      }),
    });
    const invoice = ((await invoiceResponse.json()) as any).Invoice;
    expect(invoice.TotalAmt).toBe(200);
    expect(invoice.Balance).toBe(200);

    const payment = await controlPost('/control/qbo/actions/receive-payment', {
      invoiceId: invoice.Id,
      amountCents: 5_000,
    });
    expect(payment.ok).toBe(true);

    const read = (await (await fetch(api(`/invoice/${invoice.Id}`), { headers: authed })).json()) as any;
    expect(read.Invoice.Balance).toBe(150);
    expect(read.Invoice.SyncToken).toBe('1');

    const stale = await fetch(api('/invoice?operation=update'), {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ Id: invoice.Id, SyncToken: '0', PrivateNote: 'stale write' }),
    });
    expect(stale.status).toBe(400);
    expect(((await stale.json()) as any).Fault.Error[0].code).toBe('5010');

    const voided = await fetch(api('/invoice?operation=void'), {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ Id: invoice.Id, SyncToken: read.Invoice.SyncToken }),
    });
    expect(voided.status).toBe(200);
    expect(((await voided.json()) as any).Invoice.TotalAmt).toBe(0);

    const missing = await fetch(api('/invoice/nope'), { headers: authed });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).Fault.Error[0].code).toBe('610');
  });

  it('records a company-local invoice edit and rejects stale re-export until the live token is read', async () => {
    await controlPost('/control/qbo/seed/client', { clientId: 'drift-app', clientSecret: 'drift-secret' });
    const realms = ['drift-selected', 'drift-unselected'];
    for (const realmId of realms) {
      await controlPost('/control/qbo/seed/realm', { realmId });
      const customer = (await controlPost('/control/qbo/seed/customer', { realmId, name: 'Drift customer' })).result;
      await controlPost('/control/qbo/seed/invoice', { realmId, customerId: customer.Id, amountCents: 27500, docNumber: 'ORIGINAL' });
    }
    const tokens = await authorizeRealm(realms[0], 'drift-app', 'drift-secret');
    const headers = { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' };
    const entities = async (realmId: string) => (await controlPost('/control/qbo/actions/entities', { realmId, entityType: 'Invoice' })).result;
    const [original] = await entities(realms[0]);
    const other = await entities(realms[1]);
    expect(other[0].Id).toBe(original.Id);
    const renamed = await controlPost('/control/qbo/actions/rename-invoice', {
      realmId: realms[0], invoiceId: original.Id, docNumber: 'BOOKKEEPER-EDIT',
    });
    expect(renamed.ok).toBe(true);
    expect(renamed.result).toMatchObject({ Id: original.Id, DocNumber: 'BOOKKEEPER-EDIT', TotalAmt: 275, Balance: 275 });
    expect(renamed.result.SyncToken).not.toBe(original.SyncToken);
    const endpoint = `${base}/v3/company/${realms[0]}`;
    const update = (SyncToken: string) => fetch(`${endpoint}/invoice?operation=update`, {
      method: 'POST', headers, body: JSON.stringify({ Id: original.Id, SyncToken, DocNumber: 'ORIGINAL', sparse: true }),
    });
    const stale = await update(original.SyncToken);
    expect(stale.status).toBe(400);
    expect((await stale.json()).Fault.Error[0].code).toBe('5010');
    expect(await entities(realms[0])).toEqual([renamed.result]);
    const since = new Date(host.clock.now().getTime() - 60000).toISOString();
    const changed = await (await fetch(`${endpoint}/cdc?changedSince=${encodeURIComponent(since)}`, { headers })).json();
    expect(changed.CDCResponse[0].QueryResponse[0].Invoice).toEqual(expect.arrayContaining([
      expect.objectContaining({ Id: original.Id, DocNumber: 'BOOKKEEPER-EDIT', SyncToken: renamed.result.SyncToken }),
    ]));
    const live = await (await fetch(`${endpoint}/invoice/${original.Id}`, { headers })).json();
    const restored = await update(live.Invoice.SyncToken);
    expect(restored.status).toBe(200);
    expect((await restored.json()).Invoice).toMatchObject({ Id: original.Id, DocNumber: 'ORIGINAL', TotalAmt: 275, Balance: 275 });
    expect(await entities(realms[0])).toHaveLength(1);
    expect(await entities(realms[1])).toEqual(other);
  });

  // The customer bug: an Automated Sales Tax company carries a large,
  // auto-generated tax-code table, so the mapping catalog was truncated at
  // QBO's 100-row default and any code past it printed its bare backend Id.
  // This drives the whole readable-label + paging + AST path over the wire.
  it('serves a large AST tax-code catalog with readable labels, pages past 100, and computes AST tax', async () => {
    // Self-contained: own client + freshly minted token, so this test does not
    // depend on the OAuth test's ordering or the clock advances later tests make.
    await controlPost('/control/qbo/seed/client', { clientId: 'tax-app', clientSecret: 'tax-secret' });
    const minted = (await controlPost('/control/qbo/actions/mint-tokens', { clientId: 'tax-app' })).result;
    const taxAuthed = { authorization: `Bearer ${minted.access_token}`, 'content-type': 'application/json' };

    // A real California jurisdiction group: three rate components summing to 9%.
    await controlPost('/control/qbo/seed/tax-rate', { id: 'r-state', name: 'CA State', ratePercent: 6.25 });
    await controlPost('/control/qbo/seed/tax-rate', { id: 'r-county', name: 'Santa Clara County', ratePercent: 1 });
    await controlPost('/control/qbo/seed/tax-rate', { id: 'r-district', name: 'SC District', ratePercent: 1.75 });
    await controlPost('/control/qbo/seed/tax-code', {
      id: 'CA-GROUP',
      name: 'California Sales Tax',
      description: 'CA state + Santa Clara county + district',
      taxRateIds: ['r-state', 'r-county', 'r-district'],
    });

    // The auto-generated bulk an AST file carries: 120 codes push the catalog
    // well past the 100-row page the old single-shot query stopped at.
    for (let index = 1; index <= 120; index += 1) {
      await controlPost('/control/qbo/seed/tax-code', {
        id: `AUTO-${index}`,
        name: `Auto-generated Tax ${index}`,
        taxRateIds: ['r-state'],
      });
    }
    // The pseudo codes that only exist under AST, returned with no Active field.
    await controlPost('/control/qbo/seed/tax-code', { id: 'TAX', name: 'TAX', pseudo: true });
    await controlPost('/control/qbo/seed/tax-code', { id: 'NON', name: 'NON', pseudo: true });

    // --- Fix (a): paging + readable labels, exactly as the mapping UI reads them.
    const pageQuery = (start: number, max: number) =>
      encodeURIComponent(`SELECT * FROM TaxCode STARTPOSITION ${start} MAXRESULTS ${max}`);
    const firstPage = (await (await fetch(api(`/query?query=${pageQuery(1, 100)}`), { headers: taxAuthed })).json()) as any;
    const secondPage = (await (await fetch(api(`/query?query=${pageQuery(101, 100)}`), { headers: taxAuthed })).json()) as any;
    const page1 = firstPage.QueryResponse.TaxCode as any[];
    const page2 = secondPage.QueryResponse.TaxCode as any[];
    // The 100-row default would have hidden 23 codes; paging recovers every one.
    expect(page1).toHaveLength(100);
    expect(page2).toHaveLength(23);

    const all = [...page1, ...page2];
    // No row is a bare Id — every code carries a human-readable Name.
    for (const code of all) {
      expect(typeof code.Name).toBe('string');
      expect(code.Name.length).toBeGreaterThan(0);
    }
    const group = all.find((code) => code.Id === 'CA-GROUP');
    expect(group.Name).toBe('California Sales Tax');
    expect(group.Description).toContain('Santa Clara');
    // The rate components (what enrichment turns into "9%") ride under the group.
    expect(group.SalesTaxRateList.TaxRateDetail).toHaveLength(3);
    // TAX/NON pseudo codes land on the far page; Intuit omits Active on them.
    const pseudo = all.find((code) => code.Id === 'TAX');
    expect(pseudo.Name).toBe('TAX');
    expect(pseudo.Active).toBeUndefined();

    // --- Fix (b): under AST, a TAX-marked line is taxed at the resolved rate.
    await controlPost('/control/qbo/actions/configure', { automatedSalesTaxDefaultTaxCodeId: 'CA-GROUP' });
    const astCustomer = (await controlPost('/control/qbo/seed/customer', { name: 'AST Buyer' })).result;

    const taxedResp = await fetch(api('/invoice'), {
      method: 'POST',
      headers: taxAuthed,
      body: JSON.stringify({
        CustomerRef: { value: astCustomer.Id },
        Line: [
          {
            DetailType: 'SalesItemLineDetail',
            Amount: 200,
            SalesItemLineDetail: { ItemRef: { value: 'svc' }, TaxCodeRef: { value: 'TAX' } },
          },
        ],
      }),
    });
    const taxed = ((await taxedResp.json()) as any).Invoice;
    // 200 * (6.25 + 1 + 1.75)% = 18, split across the three jurisdiction lines.
    expect(taxed.TxnTaxDetail.TotalTax).toBe(18);
    expect(taxed.TxnTaxDetail.TaxLine.map((line: any) => line.Amount)).toEqual([12.5, 2, 3.5]);
    expect(taxed.TotalAmt).toBe(218);

    // A NON-marked line is exempt even while AST is on.
    const exemptResp = await fetch(api('/invoice'), {
      method: 'POST',
      headers: taxAuthed,
      body: JSON.stringify({
        CustomerRef: { value: astCustomer.Id },
        Line: [
          {
            DetailType: 'SalesItemLineDetail',
            Amount: 200,
            SalesItemLineDetail: { ItemRef: { value: 'svc' }, TaxCodeRef: { value: 'NON' } },
          },
        ],
      }),
    });
    expect(((await exemptResp.json()) as any).Invoice.TxnTaxDetail.TotalTax).toBe(0);

    // --- Turning AST off returns to a plain file: invoices carry no tax detail.
    await controlPost('/control/qbo/actions/configure', { automatedSalesTaxDefaultTaxCodeId: null });
    const plainResp = await fetch(api('/invoice'), {
      method: 'POST',
      headers: taxAuthed,
      body: JSON.stringify({
        CustomerRef: { value: astCustomer.Id },
        Line: [{ DetailType: 'SalesItemLineDetail', Amount: 200, SalesItemLineDetail: { ItemRef: { value: 'svc' } } }],
      }),
    });
    const plain = ((await plainResp.json()) as any).Invoice;
    expect(plain.TxnTaxDetail).toBeUndefined();
    expect(plain.TotalAmt).toBe(200);

    // The augmentation's state views expose the seeded catalog to the harness.
    const stateCodes = (await (await fetch(`${control}/control/qbo/state/tax-codes`)).json()) as any;
    expect(stateCodes.result.length).toBe(123);
    const stateRates = (await (await fetch(`${control}/control/qbo/state/tax-rates`)).json()) as any;
    expect(stateRates.result.map((rate: any) => rate.Id)).toContain('r-district');

    // Leave AST off so later tests see a clean company file.
  });

  it('serves preferences, companyinfo, and the CDC envelope', async () => {
    const prefs = (await (
      await fetch(api(`/query?query=${encodeURIComponent('SELECT * FROM Preferences')}`), { headers: authed })
    ).json()) as any;
    expect(prefs.QueryResponse.Preferences[0].SalesFormsPrefs.AutoApplyCredit).toBe(false);

    await controlPost('/control/qbo/actions/configure', { autoApplyCredits: true });
    const toggled = (await (
      await fetch(api(`/query?query=${encodeURIComponent('SELECT * FROM Preferences')}`), { headers: authed })
    ).json()) as any;
    expect(toggled.QueryResponse.Preferences[0].SalesFormsPrefs.AutoApplyCredit).toBe(true);
    await controlPost('/control/qbo/actions/configure', { autoApplyCredits: false });

    const companyInfo = (await (await fetch(api('/companyinfo/realm-sim'), { headers: authed })).json()) as any;
    expect(companyInfo.CompanyInfo.Id).toBe('realm-sim');

    const seededCm = await controlPost('/control/qbo/seed/credit-memo', {
      customerId: (await controlPost('/control/qbo/seed/customer', { name: 'CDC Co' })).result.Id,
      amountCents: 1_000,
    });
    const cdc = (await (
      await fetch(api(`/cdc?entities=Customer,Invoice,CreditMemo,Payment&changedSince=${new Date(0).toISOString()}`), {
        headers: authed,
      })
    ).json()) as any;
    const grouped = cdc.CDCResponse[0].QueryResponse[0];
    expect(grouped.Customer.length).toBeGreaterThan(0);
    expect(grouped.CreditMemo.map((row: any) => row.Id)).toContain(seededCm.result.Id);
  });

  // The catalog projections the hardened mapping/onboarding screens read:
  // allowlisted field lists only, paginated where the integration paginates.
  it('serves the allowlisted catalog projections the mapping screens issue', async () => {
    await controlPost('/control/qbo/seed/account', { id: 'acct-income', name: 'Service Income', accountType: 'Income' });
    await controlPost('/control/qbo/seed/class', { id: 'class-east', name: 'East Region' });
    await controlPost('/control/qbo/seed/department', { id: 'dept-sea', name: 'Seattle' });
    await controlPost('/control/qbo/seed/term', { id: 'term-net30', name: 'Net 30' });
    await controlPost('/control/qbo/seed/item', { name: 'Managed Desktop', type: 'Service' });
    await controlPost('/control/qbo/seed/customer', { name: 'Projection Co' });
    await controlPost('/control/qbo/seed/customer', { name: 'Retired Co', active: false });

    const run = async (q: string) =>
      (await (await fetch(api(`/query?query=${encodeURIComponent(q)}`), { headers: authed })).json()) as any;

    const accounts = await run('SELECT Id, Name, AccountType FROM Account');
    const income = accounts.QueryResponse.Account.find((row: any) => row.Id === 'acct-income');
    expect(income).toEqual({ Id: 'acct-income', Name: 'Service Income', AccountType: 'Income' });

    const classes = await run('SELECT Id, Name FROM Class');
    expect(classes.QueryResponse.Class).toContainEqual({ Id: 'class-east', Name: 'East Region' });

    const departments = await run('SELECT Id, Name FROM Department');
    expect(departments.QueryResponse.Department).toContainEqual({ Id: 'dept-sea', Name: 'Seattle' });

    const terms = await run('SELECT Id, Name FROM Term');
    expect(terms.QueryResponse.Term).toContainEqual({ Id: 'term-net30', Name: 'Net 30' });

    const items = await run('SELECT Id, Name FROM Item');
    const itemNames = items.QueryResponse.Item.map((row: any) => row.Name);
    expect(itemNames).toContain('Managed Desktop');
    // Projection rows carry only the allowlisted fields — no pricing or SKUs.
    for (const row of items.QueryResponse.Item) {
      expect(Object.keys(row).sort()).toEqual(['Id', 'Name']);
    }

    const company = await run('SELECT CompanyName FROM CompanyInfo');
    expect(company.QueryResponse.CompanyInfo).toEqual([{ CompanyName: 'Alga Emulated Co' }]);

    // Customer projection is paginated the way queryAllPages walks it, and
    // (like QBO) omits inactive customers by default.
    const pageOne = await run('SELECT Id, DisplayName, Active FROM Customer STARTPOSITION 1 MAXRESULTS 2');
    expect(pageOne.QueryResponse.Customer).toHaveLength(2);
    const pageRest = await run('SELECT Id, DisplayName, Active FROM Customer STARTPOSITION 3 MAXRESULTS 100');
    const allCustomers = [...pageOne.QueryResponse.Customer, ...(pageRest.QueryResponse.Customer ?? [])];
    const names = allCustomers.map((row: any) => row.DisplayName);
    expect(names).toContain('Projection Co');
    expect(names).not.toContain('Retired Co');
    for (const row of allCustomers) {
      expect(Object.keys(row).sort()).toEqual(['Active', 'DisplayName', 'Id']);
    }

    // Historical-onboarding invoice sweep: projected fields, TxnDate window.
    const buyer = (await controlPost('/control/qbo/seed/customer', { name: 'History Co' })).result;
    await controlPost('/control/qbo/seed/invoice', { customerId: buyer.Id, amountCents: 10_000, docNumber: 'H-1' });
    const invoices = await run(
      'SELECT Id, DocNumber, TotalAmt, SyncToken, CustomerRef FROM Invoice STARTPOSITION 1 MAXRESULTS 1000',
    );
    const hist = invoices.QueryResponse.Invoice.find((row: any) => row.DocNumber === 'H-1');
    expect(hist.TotalAmt).toBe(100);
    expect(hist.CustomerRef.value).toBe(buyer.Id);
    expect(Object.keys(hist).sort()).toEqual(['CustomerRef', 'DocNumber', 'Id', 'SyncToken', 'TotalAmt']);
    const windowed = await run(
      "SELECT Id, DocNumber, TotalAmt, SyncToken, CustomerRef FROM Invoice WHERE TxnDate >= '2099-01-01' STARTPOSITION 1 MAXRESULTS 1000",
    );
    expect(windowed.QueryResponse.Invoice).toBeUndefined();

    // An unmodeled projection still fails loud instead of leaking extra data.
    const unmodeled = await fetch(
      api(`/query?query=${encodeURIComponent('SELECT * FROM Customer')}`),
      { headers: authed },
    );
    expect(unmodeled.status).toBe(400);
    expect(((await unmodeled.json()) as any).Fault.Error[0].code).toBe('SIM_UNSUPPORTED');
  });

  it('answers the bulk mapping Id lookup with inactive items only when asked, and omits unknown ids', async () => {
    await controlPost('/control/qbo/seed/item', { id: '7001', name: 'Bulk Active', type: 'Service' });
    await controlPost('/control/qbo/seed/item', { id: '7002', name: 'Bulk Retired', type: 'Service', active: false });
    const run = async (q: string) =>
      (await (await fetch(api(`/query?query=${encodeURIComponent(q)}`), { headers: authed })).json()) as any;
    const where = `SELECT Id FROM Item WHERE Id IN ('7001', '7002', '99999999')`;

    const all = await run(`${where} AND Active IN (true, false) MAXRESULTS 1000`);
    expect(all.QueryResponse.Item).toEqual([{ Id: '7001' }, { Id: '7002' }]);
    const activeOnly = await run(`${where} MAXRESULTS 1000`);
    expect(activeOnly.QueryResponse.Item).toEqual([{ Id: '7001' }]);
    const capped = await run(`${where} AND Active IN (true, false) MAXRESULTS 1`);
    expect(capped.QueryResponse.Item).toHaveLength(1);
  });

  it('reads catalog items by ID through the vendor endpoint with realm isolation and missing-object faults', async () => {
    for (const realmId of ['catalog-one', 'catalog-two']) {
      await controlPost('/control/qbo/seed/realm', { realmId });
    }
    const first = (await controlPost('/control/qbo/seed/item', {
      realmId: 'catalog-one', name: 'Managed Desktop', type: 'Service', unitPrice: 275,
    })).result;
    const second = (await controlPost('/control/qbo/seed/item', {
      realmId: 'catalog-two', name: 'Different service', type: 'Service', unitPrice: 99,
    })).result;
    expect(first.Id).toBe(second.Id);
    const catalogHeaders: Record<string, { authorization: string }> = {};
    for (const [realm, item] of [['catalog-one', first], ['catalog-two', second]] as const) {
      const tokens = await authorizeRealm(realm);
      catalogHeaders[realm] = { authorization: `Bearer ${tokens.access_token}` };
      const response = await fetch(`${base}/v3/company/${realm}/item/${item.Id}`, { headers: catalogHeaders[realm] });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ Item: item });
    }
    const missing = await fetch(`${base}/v3/company/catalog-one/item/missing`, { headers: catalogHeaders['catalog-one'] });
    expect(missing.status).toBe(400);
    expect((await missing.json()).Fault.Error[0].code).toBe('610');
    const unsupported = await fetch(`${base}/v3/company/catalog-one/unmodeled/1`, { headers: catalogHeaders['catalog-one'] });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).Fault.Error[0].code).toBe('SIM_UNSUPPORTED');
  });

  it('rejects wrong realms and expired tokens (and refresh recovers)', async () => {
    const wrongRealm = await fetch(`${base}/v3/company/other-realm/customer/1`, { headers: authed });
    expect(wrongRealm.status).toBe(403);

    await controlPost('/control/clock/advance', { duration: '2h' });
    const expired = await fetch(api('/companyinfo/realm-sim'), { headers: authed });
    expect(expired.status).toBe(401);

    const basic = Buffer.from('alga-app:alga-secret').toString('base64');
    const refreshed = await fetch(`${base}/oauth2/v1/tokens/bearer`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    });
    expect(refreshed.status).toBe(200);
    const tokens = await refreshed.json();
    const recovered = await fetch(api('/companyinfo/realm-sim'), {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(recovered.status).toBe(200);
  });

  it('hosts multiple company files whose colliding ids stay isolated per realm', async () => {
    const realmHeaders: Record<string, { authorization: string }> = {};
    const realmApi = (realm: string, path: string) => `${base}/v3/company/${realm}${path}`;

    // Two fresh company files seeded in the same order → colliding entity ids.
    await controlPost('/control/qbo/seed/realm', { realmId: 'realm-one' });
    await controlPost('/control/qbo/seed/realm', { realmId: 'realm-two' });

    for (const realm of ['realm-one', 'realm-two']) {
      let tokens = await authorizeRealm(realm);
      const wrongRealm = realm === 'realm-one' ? 'realm-two' : 'realm-one';
      const deniedBeforeRefresh = await fetch(realmApi(wrongRealm, `/companyinfo/${wrongRealm}`), { headers: { authorization: `Bearer ${tokens.access_token}` } });
      expect(deniedBeforeRefresh.status).toBe(403);
      // Refresh must preserve the selected company boundary.
      const refreshed = await fetch(`${base}/oauth2/v1/tokens/bearer`, { method: 'POST',
        headers: { authorization: `Basic ${Buffer.from('alga-app:alga-secret').toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }) });
      expect(refreshed.status).toBe(200);
      tokens = await refreshed.json();
      realmHeaders[realm] = { authorization: `Bearer ${tokens.access_token}` };
      const denied = await fetch(realmApi(wrongRealm, `/companyinfo/${wrongRealm}`), { headers: realmHeaders[realm] });
      expect(denied.status).toBe(403);
      expect((await denied.json()).Fault.Error[0].code).toBe('SIM_REALM_MISMATCH');
      const before = (await controlPost('/control/qbo/actions/entities', { realmId: wrongRealm, entityType: 'Customer' })).result;
      const deniedWrite = await fetch(realmApi(wrongRealm, '/customer'), { method: 'POST',
        headers: { ...realmHeaders[realm], 'content-type': 'application/json' }, body: JSON.stringify({ DisplayName: 'Wrong company write' }) });
      expect(deniedWrite.status).toBe(403);
      expect((await deniedWrite.json()).Fault.Error[0].code).toBe('SIM_REALM_MISMATCH');
      expect((await controlPost('/control/qbo/actions/entities', { realmId: wrongRealm, entityType: 'Customer' })).result).toEqual(before);
      const response = await fetch(realmApi(realm, `/companyinfo/${realm}`), { headers: realmHeaders[realm] });
      expect(response.status).toBe(200);
      expect((await response.json()).CompanyInfo.Id).toBe(realm);
    }

    const customerA = (await controlPost('/control/qbo/seed/customer', { name: 'Twin Co', realmId: 'realm-one' })).result;
    const customerB = (await controlPost('/control/qbo/seed/customer', { name: 'Twin Co', realmId: 'realm-two' })).result;
    expect(customerA.Id).toBe(customerB.Id);
    const invoiceA = (await controlPost('/control/qbo/seed/invoice', {
      customerId: customerA.Id,
      amountCents: 10_000,
      realmId: 'realm-one',
    })).result;
    const invoiceB = (await controlPost('/control/qbo/seed/invoice', {
      customerId: customerB.Id,
      amountCents: 25_000,
      realmId: 'realm-two',
    })).result;
    expect(invoiceA.Id).toBe(invoiceB.Id);

    // A payment received in realm-two only changes realm-two's books.
    await controlPost('/control/qbo/actions/receive-payment', {
      invoiceId: invoiceB.Id,
      amountCents: 25_000,
      realmId: 'realm-two',
    });
    const readA = (await (await fetch(realmApi('realm-one', `/invoice/${invoiceA.Id}`), { headers: realmHeaders['realm-one'] })).json()) as any;
    const readB = (await (await fetch(realmApi('realm-two', `/invoice/${invoiceB.Id}`), { headers: realmHeaders['realm-two'] })).json()) as any;
    expect(readA.Invoice.Balance).toBe(100);
    expect(readB.Invoice.Balance).toBe(0);

    // Per-realm state assertion through the control API.
    const paymentsA = (await controlPost('/control/qbo/actions/entities', { entityType: 'Payment', realmId: 'realm-one' })).result;
    const paymentsB = (await controlPost('/control/qbo/actions/entities', { entityType: 'Payment', realmId: 'realm-two' })).result;
    expect(paymentsA).toHaveLength(0);
    expect(paymentsB).toHaveLength(1);

    // A realm with no company file still fails like Intuit does.
    const unknown = await fetch(realmApi('realm-nope', `/invoice/${invoiceA.Id}`), { headers: realmHeaders['realm-one'] });
    expect(unknown.status).toBe(403);
    expect(((await unknown.json()) as any).Fault.Error[0].code).toBe('3202');
  });

  it('mints tokens directly for harness wiring', async () => {
    const minted = await controlPost('/control/qbo/actions/mint-tokens', { clientId: 'alga-app' });
    expect(minted.ok).toBe(true);
    expect(minted.result.realmId).toBe('realm-sim');
    const ok = await fetch(api('/companyinfo/realm-sim'), {
      headers: { authorization: `Bearer ${minted.result.access_token}` },
    });
    expect(ok.status).toBe(200);
  });
});

it('serves journal entries on the wire: create, dated query, closed books and delete', async () => {
  await controlPost('/control/qbo/seed/client', { clientId: 'journal-app', clientSecret: 'journal-secret' });
  const tokens = await authorizeRealm('realm-sim', 'journal-app', 'journal-secret');
  const headers = { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' };
  const post = async (path: string, body: unknown) =>
    (await fetch(api(path), { method: 'POST', headers, body: JSON.stringify(body) })).json() as Promise<any>;
  const query = async (text: string) =>
    ((await (await fetch(api(`/query?query=${encodeURIComponent(text)}`), { headers })).json()) as any).QueryResponse;

  const customer = (await controlPost('/control/qbo/seed/customer', { name: 'Journal Buyer' })).result;
  const receivable = (await controlPost('/control/qbo/seed/account',
    { name: 'Journal A/R', accountType: 'Accounts Receivable' })).result;
  const clearing = (await controlPost('/control/qbo/seed/account', { name: 'Journal Bank', accountType: 'Bank' })).result;
  expect((await query("SELECT * FROM Account WHERE AccountType = 'Accounts Receivable'")).Account)
    .toEqual([expect.objectContaining({ Id: receivable.Id })]);
  const line = (PostingType: string, value: string, extra = {}) => ({
    Amount: 75, DetailType: 'JournalEntryLineDetail',
    JournalEntryLineDetail: { PostingType, AccountRef: { value }, ...extra },
  });
  const body = { TxnDate: '2026-03-01', Line: [
    line('Debit', receivable.Id, { Entity: { Type: 'Customer', EntityRef: { value: customer.Id } } }),
    line('Credit', clearing.Id),
  ] };

  await controlPost('/control/qbo/actions/configure', { bookCloseDate: '2026-12-31' });
  expect((await post('/journalentry', body)).Fault.Error[0].code).toBe('6210');
  expect((await query('SELECT * FROM Preferences')).Preferences[0].AccountingInfoPrefs)
    .toEqual({ BookCloseDate: '2026-12-31' });
  await controlPost('/control/qbo/actions/configure', { bookCloseDate: null });

  const entry = (await post('/journalentry', body)).JournalEntry;
  const dated = "SELECT * FROM JournalEntry WHERE TxnDate >= '2026-03-01' STARTPOSITION 1 MAXRESULTS 10";
  expect((await query(dated)).JournalEntry).toEqual([expect.objectContaining({ Id: entry.Id })]);
  await post('/journalentry?operation=delete', { Id: entry.Id, SyncToken: entry.SyncToken });
  expect(await query(dated)).toEqual({});
  const gone = await fetch(api(`/journalentry/${entry.Id}`), { headers });
  expect([gone.status, ((await gone.json()) as any).Fault.Error[0].code]).toEqual([400, '610']);
});
