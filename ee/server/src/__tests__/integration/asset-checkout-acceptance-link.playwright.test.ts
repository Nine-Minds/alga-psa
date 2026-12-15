/**
 * T017 (plan 2026-11-09-asset-checkout-parity, S33): the emailed acceptance link opens the public
 * /accept/[token] page and accepting it works.
 *
 * Skipped unless ACCEPT_E2E_RECIPIENT and one mail-sink URL are set. Pick ONE sink:
 *   ACCEPT_E2E_SMTP_SINK_URL  algasim smtp-sink control API base (the review stack), e.g. http://100.79.80.98:9500.
 *                             Read-only: GET <base>/control/smtp-sink/state/emails -> { ok, result: [{ to: string[], html, text, ... }] }
 *   ACCEPT_E2E_MAILHOG_URL    MailHog API base, e.g. http://127.0.0.1:8025
 * and:
 *   ACCEPT_E2E_RECIPIENT      contact (or user) email the requires-acceptance checkout was issued to
 *   (optional) PLAYWRIGHT_BASE_URL / app base URL as read by resolvePlaywrightBaseUrl(), e.g. http://$(tailscale ip -4):3000
 *
 * Fixture: with the `asset-checkout` flag on and the stack's SMTP (EMAIL_HOST) pointing at the sink, create a
 * checkout through the UI (asset > Check out > holder = that contact > "Requires acceptance"). The spec then
 * reads the newest email to RECIPIENT, opens its /accept/<token> link and accepts. The spec does not create
 * the checkout itself: that needs the CheckOutDialog UI and a feature-flagged tenant. Use a fresh checkout per
 * run; the link is single-use.
 *
 * Run (from the repo root):
 *   ACCEPT_E2E_SMTP_SINK_URL=http://100.79.80.98:9500 ACCEPT_E2E_RECIPIENT=jane@example.com \
 *     npx playwright test ee/server/src/__tests__/integration/asset-checkout-acceptance-link.playwright.test.ts
 *
 * The server-side half (email, token handling, decision, receipt document) is covered by
 * server/src/test/integration/assetCheckoutAcceptanceLink.integration.test.ts.
 */
import { test, expect, type APIRequestContext } from '@playwright/test';
import { applyPlaywrightAuthEnvDefaults, resolvePlaywrightBaseUrl } from './helpers/playwrightAuthSessionHelper';

applyPlaywrightAuthEnvDefaults();

const SINK = process.env.ACCEPT_E2E_SMTP_SINK_URL;
const MAILHOG = process.env.ACCEPT_E2E_MAILHOG_URL;
const RECIPIENT = process.env.ACCEPT_E2E_RECIPIENT;

/** Newest message body addressed to `recipient`, from whichever sink is configured. */
async function latestMailBody(request: APIRequestContext, recipient: string): Promise<string> {
  const wanted = recipient.toLowerCase();
  if (SINK) {
    const res = await request.get(`${SINK.replace(/\/$/, '')}/control/smtp-sink/state/emails`);
    expect(res.ok()).toBeTruthy();
    const emails: Array<{ to?: string[]; html?: string | null; text?: string }> = (await res.json()).result ?? [];
    const mine = emails.filter((m) => (m.to ?? []).some((a) => a.toLowerCase() === wanted));
    const last = mine[mine.length - 1]; // oldest first
    return `${last?.html ?? ''}\n${last?.text ?? ''}`;
  }
  const search = await request.get(`${MAILHOG}/api/v2/search`, { params: { kind: 'to', query: recipient, limit: 5 } });
  expect(search.ok()).toBeTruthy();
  const { items } = await search.json();
  return (items?.[0]?.Content?.Body ?? '').replace(/=\r?\n/g, '').replace(/=3D/g, '=');
}

test.describe('Checkout acceptance link (T017)', () => {
  test.skip(!(SINK || MAILHOG) || !RECIPIENT, 'needs ACCEPT_E2E_RECIPIENT and ACCEPT_E2E_SMTP_SINK_URL or ACCEPT_E2E_MAILHOG_URL');

  test('the emailed link opens /accept/[token] and accepting records the decision', async ({ page, request }) => {
    const body = await latestMailBody(request, RECIPIENT!);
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
