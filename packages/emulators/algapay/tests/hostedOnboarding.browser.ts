import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { ALGAPAY_V1_FIXTURES, AlgaPayClient } from '@alga-psa/shared/lib/algapay';
import algapay from '../src/index';

let host: EmulatorHost;
let origin: string;

function client(accessToken?: string) {
  return new AlgaPayClient({
    environment: 'sandbox', baseUrl: origin + '/v1', accessToken, retry: { maxAttempts: 1 },
  });
}

beforeAll(async () => {
  vi.stubEnv('ALGASIM_ALGAPAY_HOSTED_ORIGIN', 'http://127.0.0.1');
  host = new EmulatorHost({ emulators: [algapay], ports: { algapay: 0 }, controlPort: 0 });
  const started = await host.start();
  origin = 'http://127.0.0.1:' + started.ports.algapay;
});

afterAll(async () => {
  await host.stop();
  vi.unstubAllEnvs();
});

it('T006 exercises keyboard focus, validation and hosted recovery in Chromium', {
  timeout: 30_000,
}, async () => {
  const { chromium, expect: browserExpect } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const started = await client().createConnection(ALGAPAY_V1_FIXTURES.connections.createRequest);
    const page = await browser.newPage({ viewport: { width: 360, height: 700 } });
    await page.goto(origin + new URL(started.approval_url).pathname);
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
    const initial = await client().exchangeConnection({ poll_handle: started.poll_handle });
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
