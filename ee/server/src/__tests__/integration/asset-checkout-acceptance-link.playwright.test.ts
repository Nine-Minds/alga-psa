/**
 * T017 (plan 2026-11-09-asset-checkout-parity, S33): the emailed acceptance link opens the public
 * /accept/[token] page and accepting it works.
 *
 * NOT RUN in the authoring slice (no app server was started). It is skipped unless the environment
 * provides a stack with a pending acceptance checkout and a MailHog/SMTP sink that received its email:
 *   ACCEPT_E2E_MAILHOG_URL   MailHog API base, e.g. http://127.0.0.1:8025
 *   ACCEPT_E2E_RECIPIENT     the contact email the checkout (requires-acceptance) was issued to
 * The checkout is created beforehand through the flagged UI (Check out -> Requires acceptance) or the engine.
 * The server-side half (email, token handling, decision, receipt document) is covered by
 * server/src/test/integration/assetCheckoutAcceptanceLink.integration.test.ts.
 */
import { test, expect } from '@playwright/test';
import { applyPlaywrightAuthEnvDefaults, resolvePlaywrightBaseUrl } from './helpers/playwrightAuthSessionHelper';

applyPlaywrightAuthEnvDefaults();

const MAILHOG = process.env.ACCEPT_E2E_MAILHOG_URL;
const RECIPIENT = process.env.ACCEPT_E2E_RECIPIENT;

test.describe('Checkout acceptance link (T017)', () => {
  test.skip(!MAILHOG || !RECIPIENT, 'needs ACCEPT_E2E_MAILHOG_URL and ACCEPT_E2E_RECIPIENT');

  test('the emailed link opens /accept/[token] and accepting records the decision', async ({ page, request }) => {
    const search = await request.get(`${MAILHOG}/api/v2/search`, { params: { kind: 'to', query: RECIPIENT!, limit: 5 } });
    expect(search.ok()).toBeTruthy();
    const { items } = await search.json();
    const body: string = (items?.[0]?.Content?.Body ?? '').replace(/=\r?\n/g, '').replace(/=3D/g, '=');
    const match = /\/accept\/([A-Za-z0-9_-]{43})/.exec(body);
    expect(match, 'acceptance email contains an /accept/<43 chars> link').toBeTruthy();

    await page.goto(`${resolvePlaywrightBaseUrl()}/accept/${match![1]}`);
    await expect(page.locator('#public-acceptance-items')).toBeVisible();
    await expect(page.locator('#public-acceptance-agreement')).not.toBeEmpty();
    await expect(page.locator('#public-acceptance-holder')).not.toBeEmpty();

    await page.locator('#public-acceptance-signer-name').fill('E2E Holder');
    await page.locator('#public-acceptance-accept').click();
    await expect(page.locator('#public-acceptance-done')).toBeVisible();

    // The link is single-use: reloading shows the used/decided outcome, never the form.
    await page.reload();
    await expect(page.locator('#public-acceptance-outcome')).toBeVisible();
  });
});
