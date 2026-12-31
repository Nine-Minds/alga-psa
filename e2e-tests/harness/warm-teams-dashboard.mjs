import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(new URL('../package.json', import.meta.url));
const { request, chromium } = require('@playwright/test');

// The first route the Teams journey opens (e2e-tests/fixtures/microsoft-profile.ts)
// and the element it interacts with first.
export const teamsSettingsWarmupPath = '/msp/settings?tab=integrations&category=providers';
export const teamsSettingsWarmupMarker = '#provider-credentials-microsoft-tab';

export async function warmTeamsDashboard({ env = process.env, timeoutMs = 240_000 } = {}) {
  assert.equal(env.E2E_DATABASE_ISOLATED, 'true');
  assert.equal(env.E2E_TEAMS_DEVELOPMENT, 'true');
  assert.ok(env.E2E_USER_EMAIL && env.E2E_USER_PASSWORD);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 240_000);
  const base = new URL(env.E2E_BASE_URL);
  assert.ok(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password);
  assert.equal(base.pathname, '/');
  assert.ok(!base.search && !base.hash);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const diagnostics = { stage: 'context', code: 'request-failed' };
  const context = await request.newContext({ baseURL: base.origin, ignoreHTTPSErrors: false });
  const remaining = () => {
    const value = deadline - Date.now();
    assert.ok(value > 0, 'Dashboard warmup deadline exceeded');
    return value;
  };
  const fetch = async (path, options = {}) => {
    diagnostics.code = 'request-failed';
    delete diagnostics.httpStatus;
    const response = await context.fetch(path, { ...options, maxRedirects: 0, timeout: remaining() });
    diagnostics.httpStatus = response.status();
    diagnostics.code = 'unexpected-http-status';
    assert.equal(response.status(), 200, 'Warmup endpoint did not return HTTP 200');
    diagnostics.code = 'unexpected-origin';
    assert.equal(new URL(response.url()).origin, base.origin);
    diagnostics.code = 'invalid-response';
    return response;
  };
  let browser;
  try {
    diagnostics.stage = 'csrf';
    const csrf = await (await fetch('/api/auth/csrf')).json();
    assert.ok(typeof csrf.csrfToken === 'string' && csrf.csrfToken);
    const callbackUrl = `${base.origin}/msp/dashboard`;
    diagnostics.stage = 'credentials';
    const callback = await (await fetch('/api/auth/callback/credentials', { method: 'POST',
      headers: { 'X-Auth-Return-Redirect': '1' }, form: { csrfToken: csrf.csrfToken,
        email: env.E2E_USER_EMAIL, password: env.E2E_USER_PASSWORD, userType: 'internal',
        callbackUrl, redirect: 'false', json: 'true' } })).json();
    diagnostics.code = 'credentials-rejected';
    assert.equal(callback.error, undefined, 'Credentials were rejected');
    assert.equal(callback.url, callbackUrl, 'Credentials did not authorize the dashboard');
    diagnostics.stage = 'session';
    const session = await (await fetch('/api/auth/session')).json();
    diagnostics.code = 'session-identity-mismatch';
    assert.equal(session.user?.email, env.E2E_USER_EMAIL, 'Authenticated session identity mismatch');
    diagnostics.stage = 'dashboard';
    const dashboard = await fetch('/msp/dashboard');
    diagnostics.code = 'unexpected-content-type';
    assert.match(dashboard.headers()['content-type'] ?? '', /text\/html/i);
    const html = await dashboard.text();
    remaining();
    diagnostics.htmlLength = html.length;
    diagnostics.dashboardMarkerPresent = /data-automation-id=["']dashboard-main["']/.test(html);
    diagnostics.errorSentinelPresent = /__next_error__|NEXT_HTTP_ERROR_FALLBACK|NEXT_REDIRECT|\$RX\(|data-nextjs-error|Application error:/.test(html);
    // The shipped i18n provider emits a loading shell until its client effect
    // initializes translations. HTTP completion warms compilation, not hydration.
    diagnostics.code = 'dashboard-error-sentinel';
    assert.doesNotMatch(html, /__next_error__|NEXT_HTTP_ERROR_FALLBACK|NEXT_REDIRECT|\$RX\(|data-nextjs-error|Application error:/);
    diagnostics.stage = 'hydration';
    diagnostics.code = 'browser-launch-failed';
    browser = await chromium.launch({ headless: true, timeout: remaining() });
    const browserContext = await browser.newContext({ storageState: await context.storageState() });
    const page = await browserContext.newPage();
    diagnostics.code = 'dashboard-navigation-failed';
    const navigation = await page.goto(callbackUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });
    diagnostics.code = 'dashboard-navigation-status';
    assert.equal(navigation?.status(), 200);
    diagnostics.code = 'dashboard-navigation-redirect';
    assert.equal(page.url(), callbackUrl);
    diagnostics.code = 'dashboard-marker-missing';
    await page.locator('[data-automation-id="dashboard-main"]').waitFor({ state: 'visible', timeout: remaining() });
    diagnostics.code = 'dashboard-navigation-redirect';
    assert.equal(page.url(), callbackUrl);
    diagnostics.code = 'dashboard-error-ui';
    assert.equal(await page.locator('#__next_error__, [data-nextjs-error]').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText({ timeout: remaining() }), /Application error:/);
    // The Teams journey's first navigation is the provider settings route. In
    // development it compiles on first visit (server route plus the client chunks
    // of the integrations tab), which can exceed the journey's per-navigation
    // budget. Render it once here, under this step's larger budget, so the
    // journey starts against compiled routes.
    diagnostics.stage = 'settings';
    diagnostics.code = 'settings-navigation-failed';
    const settingsUrl = `${base.origin}${teamsSettingsWarmupPath}`;
    const settings = await page.goto(settingsUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });
    diagnostics.code = 'settings-navigation-status';
    assert.equal(settings?.status(), 200);
    // The app canonicalizes legacy `?tab=` links to their settings segment
    // (/msp/settings/integrations?category=providers), exactly as the journey
    // experiences it. Only a redirect that leaves settings or drops the provider
    // category means the journey's route was not the one warmed.
    const landedOnSettings = () => {
      const landed = new URL(page.url());
      return landed.origin === base.origin && /^\/msp\/settings(\/|$)/.test(landed.pathname)
        && landed.searchParams.get('category') === 'providers';
    };
    diagnostics.code = 'settings-navigation-redirect';
    assert.ok(landedOnSettings());
    diagnostics.code = 'settings-marker-missing';
    await page.locator(teamsSettingsWarmupMarker).waitFor({ state: 'visible', timeout: remaining() });
    diagnostics.code = 'settings-navigation-redirect';
    assert.ok(landedOnSettings());
    diagnostics.code = 'settings-error-ui';
    assert.equal(await page.locator('#__next_error__, [data-nextjs-error]').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText({ timeout: remaining() }), /Application error:/);
    remaining();
    return { schemaVersion: 1, scope: 'teams-development-dashboard-warmup', status: 'passed', authenticated: true };
  } catch (cause) {
    const error = new Error('Authenticated Teams dashboard warmup failed');
    // Every Playwright call receives the whole remaining budget, so its timeout
    // means the deadline was reached even when that timer fires a millisecond
    // before the wall clock agrees.
    const deadlineExceeded = Date.now() >= deadline || cause?.name === 'TimeoutError';
    error.diagnostics = { ...diagnostics, elapsedMs: Date.now() - startedAt,
      ...(deadlineExceeded ? { code: 'deadline-exceeded' } : {}) };
    throw error;
  } finally {
    try { await browser?.close(); } finally { await context.dispose(); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await warmTeamsDashboard())); }
  catch (error) {
    console.error(JSON.stringify({ scope: 'teams-development-dashboard-warmup', status: 'failed',
      ...(error.diagnostics ?? { stage: 'configuration', code: 'configuration-or-context-failed' }) }));
    process.exitCode = 1;
  }
}
