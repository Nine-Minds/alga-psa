import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { ALGAPAY_V1_FIXTURES, AlgaPayClient } from '@alga-psa/shared/lib/algapay';
import algapay from '../src/index';
import { HOSTED_TERMS, type AlgaPayEmulatorCore } from '../src/core';

let host: EmulatorHost;
let origin: string;
let controlOrigin: string;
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
  controlOrigin = 'http://127.0.0.1:' + started.controlPort;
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
  const get = (suffix = '') => fetch(url + suffix, { headers: { cookie } });
  const post = (action: string, input: Record<string, string> = {}) => fetch(url, {
    method: 'POST', headers: { cookie }, redirect: 'manual',
    body: new URLSearchParams({ browser, action, ...input }),
  });
  const exchange = () => client().exchangeConnection({ poll_handle: started.poll_handle });
  return { initial, started, url, cookie, get, post, exchange };
}

async function review(flow: Awaited<ReturnType<typeof start>>, name?: string) {
  await flow.post(name ? 'create-account' : 'sign-in');
  await flow.post('verify-identity');
  await flow.post('confirm-business', name ? { business: name } : {});
  const merchant = (await (await flow.get()).text()).match(/name="merchant" value="([^"]+)"/)?.[1];
  expect(merchant).toBeTruthy();
  return { merchant: merchant!, terms: HOSTED_TERMS.version };
}

it('T001 fixture journey creates a new merchant and reports provider readiness through v1 after reload', async () => {
  const flow = await start();
  expect(await flow.initial.text()).toContain('Create sandbox account');
  expect((await flow.exchange()).status).toBe('pending_approval');
  const approval = await review(flow, 'Fresh Sandbox IT');
  await flow.post('approve', approval);
  expect(await (await flow.get('?provider=1')).text()).toContain('Verify with the sandbox provider');
  await flow.post('provider-ready');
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
  await fresh.exchange();
  expect((await fetch(fresh.url)).status).toBe(410);
  expect(core.scopes.size).toBe(1);
});

it('T004 requires current terms and pricing before approval and honors optional PDF consent', async () => {
  const flow = await start();
  const approval = await review(flow, 'Consent Sandbox IT');
  expect((await flow.post('approve', { ...approval, terms: '' })).status).toBe(422);
  core.armOperationFault({ operation: 'hosted-review', status: 503, remaining: 1 });
  const unavailable = await flow.post('approve', approval);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.text()).toContain('Your business selection is saved');
  expect((await flow.exchange()).status).toBe('pending_approval');
  expect(await (await flow.get()).text()).toContain('Consent Sandbox IT');
  await flow.post('approve', approval);
  expect(await flow.exchange()).toMatchObject({ connection: { enabled_capabilities: { pdf_transfer: false } } });

  const optional = await start();
  const otherApproval = await review(optional, 'PDF Sandbox IT');
  await optional.post('approve', { ...otherApproval, sharePdf: 'yes' });
  expect(await optional.exchange()).toMatchObject({ connection: { enabled_capabilities: { pdf_transfer: true } } });
});

it('T005 resumes via the merchant console and keeps pending review, restricted and ready distinct', async () => {
  const flow = await start();
  await flow.post('approve', await review(flow, 'Recovery Sandbox IT'));
  const exchanged = await flow.exchange();
  if (exchanged.status !== 'approved') throw new Error('Expected an approved connection.');
  const api = client(exchanged.credentials.access_token);
  expect(await api.getCurrentConnection()).toMatchObject({ verification_state: 'unverified' });
  const consoleUrl = origin + new URL(exchanged.connection.console_url).pathname;
  const reopened = await fetch(consoleUrl, { headers: { cookie: flow.cookie } });
  expect(await reopened.text()).toContain('Continue to sandbox provider');
  expect((await fetch(consoleUrl)).status).toBe(410);
  await flow.post('provider-review');
  expect(await (await flow.get()).text()).toContain('Verification under review');
  expect(await api.getCurrentConnection()).toMatchObject({ verification_state: 'pending', pending_requirements: [] });
  const resolved = await fetch(controlOrigin + '/control/algapay/actions/resolve-hosted-verification', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ onboardingId: flow.started.onboarding_id, decision: 'restricted' }),
  });
  expect(resolved.ok).toBe(true);
  expect((await api.getCurrentConnection()).status).toBe('restricted');
  await flow.post('provider-ready');
  const ready = await api.getCurrentConnection();
  expect(ready).toMatchObject({ status: 'active', merchant: exchanged.connection.merchant });
});

it('T006 exercises keyboard focus, validation and narrow viewport in Chromium', {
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
    await page.getByRole('button', { name: 'Complete sandbox verification' }).click();
    expect(await page.getByRole('status').textContent()).toContain('Browser Sandbox IT');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      expect(await page.getByRole('heading', { name: 'Ready to collect sandbox payments' }).isVisible()).toBe(true);
    }
  } finally {
    await browser.close();
  }
});
