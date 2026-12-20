import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { ALGAPAY_V1_FIXTURES, AlgaPayClient } from '@alga-psa/shared/lib/algapay';
import algapay from '../src/index';
import { HOSTED_TERMS, type AlgaPayEmulatorCore } from '../src/core';

let host: EmulatorHost;
let origin: string;
let core: AlgaPayEmulatorCore;

function client(accessToken?: string) {
  return new AlgaPayClient({
    environment: 'sandbox', baseUrl: origin + '/v1', accessToken, retry: { maxAttempts: 1 },
  });
}

beforeAll(async () => {
  vi.stubEnv('ALGASIM_ALGAPAY_HOSTED_ORIGIN', 'http://127.0.0.1');
  host = new EmulatorHost({ emulators: [algapay], ports: { algapay: 0 }, controlPort: 0 });
  const started = await host.start();
  core = host.instance('algapay').core as AlgaPayEmulatorCore;
  origin = 'http://127.0.0.1:' + started.ports.algapay;
});

beforeEach(async () => {
  host.clock.resetOffset();
  await host.reset('algapay');
});

afterAll(async () => {
  await host.stop();
  vi.unstubAllEnvs();
});

async function start() {
  const started = await client().createConnection(ALGAPAY_V1_FIXTURES.connections.createRequest);
  const path = new URL(started.approval_url).pathname;
  const url = origin + path;
  const initial = await fetch(url);
  const cookie = initial.headers.get('set-cookie')!.split(';')[0];
  const browser = cookie.split('=')[1];
  let current = url;
  const get = (suffix = '') => fetch(current + suffix, { headers: { cookie } });
  const post = async (action: string, input: Record<string, string> = {}) => {
    const response = await fetch(current, {
      method: 'POST', headers: { cookie }, redirect: 'manual',
      body: new URLSearchParams({ browser, action, ...input }),
    });
    if (response.status === 303) current = new URL(response.headers.get('location')!, current).href;
    return response;
  };
  const exchange = () => client().exchangeConnection({ poll_handle: started.poll_handle });
  const providerSession = async () => hiddenSession(await (await get('?provider=1')).text());
  return { initial, started, url, cookie, get, post, exchange, providerSession };
}

function hiddenSession(html: string) {
  const session = html.match(/name="providerSession" value="([^"]+)"/)?.[1];
  expect(session).toBeTruthy();
  return session!;
}

async function review(flow: Awaited<ReturnType<typeof start>>, name?: string) {
  await flow.post(name ? 'create-account' : 'sign-in');
  await flow.post('verify-identity');
  await flow.post('confirm-business', name ? { business: name } : {});
  return selection(await (await flow.get()).text());
}

function selection(html: string) {
  const review = html.match(/name="review" value="([^"]+)"/)?.[1];
  expect(review).toBeTruthy();
  const merchant = html.match(/name="merchant" value="([^"]+)"/)?.[1];
  expect(merchant).toBeTruthy();
  return { review: review!, merchant: merchant!, terms: HOSTED_TERMS.version };
}

it('formats hosted fees in the preferred supported language and keeps the merchant currency', async () => {
  const flow = await start();
  await review(flow, 'Localized fees');
  const response = await fetch(flow.url, {
    headers: { cookie: flow.cookie, 'Accept-Language': 'bad_tag, de-DE;q=0.9, en;q=0.5' },
  });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('0,30');
  expect(html).toContain('Amounts in USD');
  const fallback = await fetch(flow.url, { headers: { cookie: flow.cookie, 'Accept-Language': '*' } });
  expect(await fallback.text()).toContain('Sandbox processing fees');
});

it('T001 fixture journey creates a new merchant and reports provider readiness through v1 after reload', async () => {
  const flow = await start();
  expect(await flow.initial.text()).toContain('Create sandbox account');
  expect((await flow.exchange()).status).toBe('pending_approval');
  const approval = await review(flow, 'Fresh Sandbox IT');
  await flow.post('approve', approval);
  expect(await (await flow.get('?provider=1')).text()).toContain('Verify with the sandbox provider');
  await flow.post('provider-ready', { providerSession: await flow.providerSession() });
  expect(await (await flow.get()).text()).toContain('Ready to collect sandbox payments');

  const result = await flow.exchange();
  expect(result.status).toBe('approved');
  if (result.status !== 'approved') throw new Error('Expected an approved connection.');
  const current = await client(result.credentials.access_token).getCurrentConnection();
  expect(current).toMatchObject({
    merchant: { merchant_id: approval.merchant, display_name: 'Fresh Sandbox IT' },
    status: 'active', verification_state: 'verified', enabled_capabilities: { card: true, ach_debit: true },
  });
  expect(await (await flow.get()).text()).toContain('Check status');
});

it('T002 resumes account verification, verifies membership and handles duplicate approval and exchange', async () => {
  const flow = await start();
  await flow.post('create-account');
  expect(await (await flow.get()).text()).toContain('Verify your sandbox account');
  await flow.post('switch-account');
  const approval = await review(flow);
  expect(approval.merchant).toBe('merch_sandbox_001');
  expect((await Promise.all([flow.post('approve', approval), flow.post('approve', approval)])).map(r => r.status))
    .toEqual([303, 303]);
  const result = await flow.exchange();
  expect(result).toMatchObject({ connection: { active_terms_reference: { version: HOSTED_TERMS.version } } });
  await expect(flow.exchange()).rejects.toMatchObject({ code: 'approval_already_exchanged' });
  expect(core.scopes.size).toBe(1);
});

it('T003 rejects expired, cancelled, consumed and mismatched approval attempts', async () => {
  const cancelled = await start();
  await cancelled.post('cancel');
  expect((await cancelled.get()).status).toBe(410);
  await expect(cancelled.exchange()).rejects.toMatchObject({ code: 'onboarding_abandoned' });

  const expired = await start();
  host.clock.advance('31m');
  expect((await expired.get()).status).toBe(410);
  await expect(expired.exchange()).rejects.toMatchObject({ code: 'onboarding_expired' });

  const fresh = await start();
  const approval = await review(fresh, 'Authorized Sandbox IT');
  expect((await fresh.post('approve', { ...approval, merchant: 'other-merchant' })).status).toBe(422);
  expect((await fetch(fresh.url)).status).toBe(410);
  expect((await fresh.exchange()).status).toBe('pending_approval');
  await fresh.post('approve', approval);
  const linked = await fresh.exchange();
  if (linked.status !== 'approved') throw new Error('Expected an approved connection.');
  expect((await fetch(fresh.url)).status).toBe(410);
  const statusUrl = origin + new URL(linked.connection.console_url!).pathname;
  for (const elapsed of ['1s', '31m']) {
    host.clock.advance(elapsed);
    expect((await fetch(fresh.url, { headers: { cookie: fresh.cookie } })).status).toBe(410);
    expect((await fresh.get()).url).toBe(statusUrl);
    expect(await (await fresh.get()).text()).toContain('Authorized Sandbox IT');
    expect((await fetch(statusUrl)).status).toBe(410);
  }
  expect(core.scopes.size).toBe(1);
});

it('T004 requires current terms and pricing before approval and honors optional PDF consent', async () => {
  const flow = await start();
  const approval = await review(flow, 'Consent Sandbox IT');
  expect((await flow.post('approve', { ...approval, terms: '' })).status).toBe(422);
  for (const operation of ['hosted-review', 'hosted-pricing', 'hosted-terms']) {
    core.armOperationFault({ operation, status: 503, remaining: 1 });
    const unavailable = await flow.post('approve', { ...approval, sharePdf: 'yes' });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).toContain('Your business selection is saved');
    expect((await flow.exchange()).status).toBe('pending_approval');
    const retry = await (await flow.get()).text();
    expect(retry).toContain('Consent Sandbox IT');
    expect(retry).toMatch(/id="sandbox-share"[^>]* checked/);
    expect(retry).not.toMatch(/id="sandbox-terms"[^>]* checked/);
  }
  await flow.post('approve', approval);
  expect(await flow.exchange()).toMatchObject({ connection: { enabled_capabilities: { pdf_transfer: false } } });

  const optional = await start();
  const otherApproval = await review(optional, 'PDF Sandbox IT');
  await optional.post('approve', { ...otherApproval, sharePdf: 'yes' });
  expect(await optional.exchange()).toMatchObject({ connection: { enabled_capabilities: { pdf_transfer: true } } });
});

it('T004 scopes retry input and consent to the current business review', async () => {
  const flow = await start();
  const prior = await review(flow, 'First Draft');
  await flow.post('approve', { ...prior, terms: '', sharePdf: 'yes' });
  await flow.post('change-business');
  expect(await (await flow.get()).text()).toContain('First Draft');
  await flow.post('confirm-business', { business: 'Second Draft' });
  const revised = selection(await (await flow.get()).text());
  expect(revised.merchant).toBe(prior.merchant);
  expect(revised.review).not.toBe(prior.review);
  const stale = await flow.post('approve', { ...prior, sharePdf: 'yes' });
  expect(stale.status).toBe(422);
  expect(await stale.text()).not.toMatch(/id="sandbox-share"[^>]* checked/);
  expect((await flow.exchange()).status).toBe('pending_approval');

  await flow.post('approve', { ...revised, terms: '', sharePdf: 'yes' });
  await flow.post('switch-account');
  await flow.post('create-account');
  await flow.post('verify-identity');
  expect(await (await flow.get()).text()).not.toContain('Second Draft');
  await flow.post('confirm-business', { business: 'Other Business' });
  const current = await (await flow.get()).text();
  expect(selection(current).merchant).not.toBe(prior.merchant);
  expect(current).not.toMatch(/id="sandbox-share"[^>]* checked/);
  await flow.post('approve', selection(current));
  expect(await flow.exchange()).toMatchObject({ connection: {
    merchant: { display_name: 'Other Business' }, enabled_capabilities: { pdf_transfer: false },
  } });
});

it('T005 opens single-use hosted recovery and rejects stale, expired and unauthorized requests', async () => {
  const flow = await start();
  await flow.post('approve', { ...await review(flow, 'Recovery Sandbox IT'), sharePdf: 'yes' });
  const stale = await flow.providerSession();
  const original = await flow.exchange();
  if (original.status !== 'approved') throw new Error('Expected an approved connection.');
  const api = client(original.credentials.access_token);
  const before = await api.getCurrentConnection();
  const input = { installation_reference: original.connection.installation_reference, reason: 'recovery' } as const;
  await expect(client().reauthorizeConnection(input)).rejects.toMatchObject({ status: 401 });
  await expect(api.reauthorizeConnection({ ...input, installation_reference: 'different' })).rejects.toMatchObject({ status: 403 });

  const expired = await api.reauthorizeConnection(input);
  host.clock.advance('31m');
  expect((await fetch(origin + new URL(expired.approval_url).pathname)).status).toBe(410);
  await expect(client().exchangeConnection({ poll_handle: expired.poll_handle })).rejects.toMatchObject({ code: 'onboarding_expired' });

  const initiate = (key: string) => api.reauthorizeConnection(input, { idempotencyKey: key });
  const abandoned = await initiate('abandoned');
  const recovery = await initiate('recovery');
  expect(await initiate('recovery')).toEqual(recovery);
  expect(new URL(recovery.approval_url).origin).toBe('http://127.0.0.1');
  expect((await fetch(origin + new URL(abandoned.approval_url).pathname)).status).toBe(410);
  const poll = () => client().exchangeConnection({ poll_handle: recovery.poll_handle });
  expect((await poll()).status).toBe('pending_approval');

  const link = origin + new URL(recovery.approval_url).pathname;
  const opened = await fetch(link, { redirect: 'manual' });
  expect(opened.status).toBe(303);
  const cookie = opened.headers.get('set-cookie')!.split(';')[0];
  const target = new URL(opened.headers.get('location')!, origin);
  const provider = await fetch(target, { headers: { cookie } });
  const html = await provider.text();
  expect(html).toContain('Verify with the sandbox provider');
  const session = hiddenSession(html);
  expect(session).not.toBe(stale);
  expect((await fetch(link)).status).toBe(410);
  expect((await flow.post('provider-ready', { providerSession: stale })).status).toBe(409);
  expect(await poll()).toMatchObject({ status: 'approved', connection: before });
  await expect(poll()).rejects.toMatchObject({ code: 'approval_already_exchanged' });
  expect((await fetch(link, { headers: { cookie } })).status).toBe(410);

  host.clock.advance('11m');
  const submit = (action: string, providerSession = session) => fetch(origin + target.pathname, {
    method: 'POST', headers: { cookie }, redirect: 'manual',
    body: new URLSearchParams({ browser: cookie.split('=')[1], action, providerSession }),
  });
  const timedOut = await submit('provider-ready');
  expect(timedOut.status).toBe(409);
  const retryPath = (await timedOut.text()).match(/id="sandbox-provider"[^>]*href="([^"]+)"/)?.[1];
  if (!retryPath) throw new Error('Expected a provider retry link.');
  const retryUrl = new URL(retryPath, origin);
  expect((await fetch(retryUrl)).status).toBe(410);
  const originalBrowserSession = await flow.providerSession();
  const retry = await fetch(retryUrl, { headers: { cookie } });
  const renewedSession = hiddenSession(await retry.text());
  expect(renewedSession === session || renewedSession === originalBrowserSession).toBe(false);
  expect((await submit('provider-ready')).status).toBe(409);
  expect((await flow.post('provider-ready', { providerSession: originalBrowserSession })).status).toBe(409);
  expect(await api.getCurrentConnection()).toEqual(before);
  const next = await initiate('after-expiry');
  expect(next.onboarding_id).not.toBe(recovery.onboarding_id);
  expect((await submit('provider-ready', renewedSession)).status).toBe(410);
  expect((await fetch(retryUrl, { headers: { cookie } })).status).toBe(410);

  const nextLink = new URL(new URL(next.approval_url).pathname, origin);
  const nextOpened = await fetch(nextLink, { redirect: 'manual' });
  expect(nextOpened.status).toBe(303);
  const nextCookie = nextOpened.headers.get('set-cookie')!.split(';')[0];
  const nextTarget = new URL(nextOpened.headers.get('location')!, origin);
  core.revokeConnectionByControl(original.connection.connection_id);
  expect((await fetch(nextLink)).status).toBe(410);
  expect((await fetch(nextTarget, { headers: { cookie: nextCookie } })).status).toBe(410);
  await expect(initiate('after-expiry')).rejects.toMatchObject({ code: 'connection_revoked' });
  await expect(client().exchangeConnection({ poll_handle: next.poll_handle })).rejects.toMatchObject({ code: 'onboarding_abandoned' });
  expect(core.scopes.size).toBe(1);
});

it('rotates the writer on transfer and invalidates the old hosted recovery', async () => {
  const flow = await start();
  await flow.post('approve', await review(flow, 'Transfer Sandbox IT'));
  const original = await flow.exchange();
  if (original.status !== 'approved') throw new Error('Expected an approved connection.');
  const api = client(original.credentials.access_token);
  const input = { installation_reference: original.connection.installation_reference, reason: 'recovery' } as const;
  const recovery = await api.reauthorizeConnection(input);
  const transfer = await api.reauthorizeConnection(ALGAPAY_V1_FIXTURES.connections.reauthorizeRequest);
  expect(new URL(transfer.approval_url).hostname).toBe('sandbox.console.algapay.com');
  core.approveOnboarding({ pollHandle: transfer.poll_handle });
  const transferred = await api.exchangeConnection({ poll_handle: transfer.poll_handle });
  if (transferred.status !== 'approved') throw new Error('Expected an approved transfer.');
  expect(transferred.connection).toMatchObject({
    writer_generation: original.connection.writer_generation + 1, status: 'pending_verification',
    enabled_capabilities: { card: false, ach_debit: false }, merchant: original.connection.merchant,
  });
  expect((await fetch(origin + new URL(recovery.approval_url).pathname)).status).toBe(410);
  await expect(api.exchangeConnection({ poll_handle: recovery.poll_handle })).rejects.toMatchObject({ code: 'onboarding_abandoned' });
  await expect(api.reauthorizeConnection({ ...input, installation_reference: transferred.connection.installation_reference }))
    .rejects.toMatchObject({ code: 'stale_writer_generation' });
  const resumed = await client(transferred.credentials.access_token).reauthorizeConnection({
    ...input, installation_reference: transferred.connection.installation_reference,
  });
  expect(new URL(resumed.approval_url).origin).toBe('http://127.0.0.1');
});

it('T006 exercises keyboard focus, validation and hosted recovery in Chromium', {
  skip: process.env.ALGASIM_BROWSER_TESTS !== '1',
  timeout: 30_000,
}, async () => {
  const { chromium, expect: browserExpect } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const flow = await start();
    const page = await browser.newPage({ viewport: { width: 360, height: 700 } });
    await page.goto(flow.url);
    await page.keyboard.press('Tab');
    const create = page.getByRole('button', { name: 'Create sandbox account' });
    await browserExpect(create).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Verify demo account' }).click();
    await page.getByRole('button', { name: 'Continue to review' }).click();
    const name = page.getByRole('textbox', { name: 'Demo business name' });
    expect(await name.getAttribute('aria-invalid')).toBe('true');
    await browserExpect(name).toBeFocused();
    await name.fill('Browser Sandbox IT');
    await page.getByRole('button', { name: 'Continue to review' }).click();
    await page.getByRole('button', { name: 'Approve AlgaPay access' }).click();
    const terms = page.getByRole('checkbox', { name: 'Accept sandbox terms' });
    await browserExpect(terms).toBeFocused();
    await terms.check();
    await page.getByRole('button', { name: 'Approve AlgaPay access' }).click();
    await page.getByRole('link', { name: 'Continue to sandbox provider' }).click();
    await browserExpect(page.getByRole('heading', { name: 'Verify with the sandbox provider' })).toBeVisible();
    const initial = await flow.exchange();
    if (initial.status !== 'approved') throw new Error('Expected an approved connection.');
    const api = client(initial.credentials.access_token);
    const recovery = await api.reauthorizeConnection({
      installation_reference: initial.connection.installation_reference, reason: 'recovery',
    });
    await page.goto(origin + new URL(recovery.approval_url).pathname);
    await browserExpect(page.getByRole('heading', { name: 'Verify with the sandbox provider' })).toBeVisible();
    await browserExpect(page.getByText('Browser Sandbox IT')).toBeVisible();
    expect(await client().exchangeConnection({ poll_handle: recovery.poll_handle })).toMatchObject({
      status: 'approved', connection: { status: 'pending_verification', merchant: initial.connection.merchant },
    });
    await page.getByRole('button', { name: 'Simulate a restriction' }).click();
    await browserExpect(page.getByRole('heading', { name: 'Resolve a verification restriction' })).toBeVisible();
    const restricted = await api.getCurrentConnection();
    expect(restricted).toMatchObject({ status: 'restricted', enabled_capabilities: { card: false, ach_debit: false } });
    await page.getByRole('link', { name: 'Continue to sandbox provider' }).click();
    await browserExpect(page.getByRole('heading', { name: 'Verify with the sandbox provider' })).toBeVisible({ timeout: 2000 });
    const providerUrl = page.url();
    host.clock.advance('11m');
    await page.getByRole('button', { name: 'Complete sandbox verification' }).click();
    await browserExpect(page.getByRole('alert')).toContainText('This provider session is unavailable');
    await page.getByRole('link', { name: 'Continue to sandbox provider' }).click();
    await page.getByRole('button', { name: 'Complete sandbox verification' }).click();
    await browserExpect(page.getByRole('status')).toContainText('Browser Sandbox IT');
    await browserExpect(page.getByText('Refresh status', { exact: true })).toBeVisible();
    expect(await api.getCurrentConnection()).toMatchObject({
      status: 'active', connection_id: initial.connection.connection_id, merchant: initial.connection.merchant,
      grants: initial.connection.grants, active_terms_reference: initial.connection.active_terms_reference,
      enabled_capabilities: { card: true, ach_debit: true, pdf_transfer: false },
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      expect(await page.getByRole('heading', { name: 'Ready to collect sandbox payments' }).isVisible()).toBe(true);
    }
    host.clock.advance('20m');
    expect((await page.goto(providerUrl))?.status()).toBe(410);
  } finally {
    await browser.close();
  }
});
