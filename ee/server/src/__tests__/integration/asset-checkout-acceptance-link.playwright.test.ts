/**
 * T017 (plan 2026-11-09-asset-checkout-parity, S33): a checkout that requires acceptance emails a link;
 * the link opens the public /accept/[token] page; accepting sets the checkout to accepted, files the
 * receipt document on the asset and the contact, and publishes CHECKOUT_ACCEPTED.
 *
 * Self-contained. The spec creates its own tenant, client, contact, asset and requires-acceptance checkout
 * (through the checkout engine, `checkOut`), seeds the tenant's SMTP settings to point at an in-process
 * SMTP capture (helpers/smtpCapture.ts), reads the /accept/<43-char token> link from the captured email,
 * drives the public page in the browser and asserts the outcomes in the Playwright database and Redis.
 *
 * Run with the committed config. The config is headed, so a display is needed (`sudo apt-get install -y xvfb`):
 *   cd ee/server && DISABLE_FEATURE_FLAGS=true PLAYWRIGHT_SKIP_WORKFLOW_WORKER=true \
 *     xvfb-run -a npx playwright test src/__tests__/integration/asset-checkout-acceptance-link.playwright.test.ts
 * DISABLE_FEATURE_FLAGS=true makes the server-side `asset-checkout` flag check pass (the harness already
 * sets NEXT_PUBLIC_DISABLE_FEATURE_FLAGS=true for the client).
 *
 * Server engine calls (`checkOut`, the receipt service) run in a child process through vite-node with the
 * server vitest config with REAL_REDIS=1 (otherwise that config stubs the `redis` client and events never publish) and EDITION=enterprise (the S3
 * storage provider the harness MinIO uses is EE-only) (helpers/acceptanceServerOps.mts): Playwright's own TS loader cannot load `@alga-psa/db`
 * ("exports is not defined in ES module scope"), which is why other specs only import `@alga-psa/db/tenantDb`.
 *
 * Prerequisites on this VM: run `npm run dev` through Nx needs server/.env.local with PORT=<webServer port> (the dev
 * script ignores $PORT), no Nx daemon started with E2E_AUTH_BYPASS=true in its env, and every packages/* workspace
 * linked in node_modules (`npm install`).
 *
 * How the email is sent: `checkOut` publishes ASSET_CHECKED_OUT to the harness Redis event bus; the app's
 * asset email subscriber (server/src/lib/eventBus/subscribers/assetEmailSubscriber.ts) in the managed
 * webServer mails the acceptance request through the tenant's SMTP provider (tenant_email_settings).
 *
 * How the receipt is filed: the accept route enqueues the `store-checkout-acceptance-receipt` job. In EE the
 * job runner is Temporal (JobRunnerFactory refuses pg-boss in EE) and the consumer of the `alga-jobs` queue
 * is the EE Temporal worker, which the Playwright webServer does not start (docker-compose.playwright-workflow-deps.yml
 * has no alga-jobs worker). So the app never executes the job under this harness. waitForReceipt()
 * first gives the app a short window to file it; if nothing did, it runs the SAME service the job handler
 * runs, `storeCheckoutAcceptanceReceipt(tenant, decisionId, { knex })` (real HTML, real headless-browser
 * PDF, real blob upload to the test MinIO, real documents/associations rows), via helpers/acceptanceServerOps.mts.
 * This is a documented fallback that replaces only the Temporal dispatch; no rows are faked. In production the
 * Temporal worker forwards the job to the server handler, which calls the same service.
 */
import { test, expect } from '@playwright/test';
import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { tenantDb } from '@alga-psa/db/tenantDb';

import { E2ETestContext } from '../utils/test-context-e2e';
import { applyPlaywrightAuthEnvDefaults, resolvePlaywrightBaseUrl } from './helpers/playwrightAuthSessionHelper';
import { seedPermissionsForTenant, grantAllPermissionsToRole } from './helpers/permissionTestHelper';
import { startSmtpCapture, type SmtpCapture } from './helpers/smtpCapture';

applyPlaywrightAuthEnvDefaults();

const BASE_URL = resolvePlaywrightBaseUrl();
const AGREEMENT = 'I accept responsibility for this equipment and will return it on request.';
const CONTACT_EMAIL = 'jane.holder@acme-t017.example';
const ASSET_NAME = 'T017 Field Laptop';
const POLL = { timeout: 90_000, intervals: [500, 1000, 2000] };

test.describe('Checkout acceptance link (T017)', () => {
  let context: E2ETestContext;
  let smtp: SmtpCapture;
  let tenant: string;

  const table = (name: string) => tenantDb(context.db, tenant).table(name);

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    smtp = await startSmtpCapture();
    context = new E2ETestContext({ baseUrl: BASE_URL, browserOptions: { headless: false } });
    await context.initialize();
    tenant = context.tenantData.tenant.tenantId;
    await seedPermissionsForTenant(context.db, tenant);
    await grantAllPermissionsToRole(context.db, tenant, 'Admin');
  });

  test.afterAll(async () => {
    await smtp?.close();
    await context?.cleanup();
  });

  test('emailed link opens /accept/[token]; accepting records the decision, receipt and event', async ({ page }) => {
    test.setTimeout(300_000);
    const userId = context.tenantData.adminUser.userId;

    // ---- Fixture: client, contact, asset, SMTP settings, agreement ----------------------------------
    const clientId = randomUUID();
    const mspClientId = randomUUID();
    for (const [id, name] of [[mspClientId, 'T017 MSP Co'], [clientId, 'T017 Acme Corp']] as const) {
      await table('clients').insert({ tenant, client_id: id, client_name: name });
    }
    await table('tenant_companies').insert({ tenant, client_id: mspClientId, is_default: true });

    const contactId = randomUUID();
    await table('contacts').insert({
      tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Jane Holder', email: CONTACT_EMAIL, contact_kind: 'person',
    });
    await table('asset_statuses').insert([
      { tenant, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
    ]);
    const assetId = randomUUID();
    await table('assets').insert({
      tenant, asset_id: assetId, client_id: clientId, asset_type: 'unknown', asset_tag: `T017-${assetId.slice(0, 8)}`,
      name: ASSET_NAME, status: 'active',
    });

    // The tenant's own SMTP provider points at the capture, so the app's real mail pipeline delivers to it.
    await table('tenant_email_settings').insert({
      tenant, email_provider: 'smtp', default_from_domain: 'example.test', ticketing_from_email: 'desk@example.test',
      provider_configs: JSON.stringify([{
        providerId: `smtp-${tenant}`, providerType: 'smtp', isEnabled: true,
        config: { host: smtp.host, port: smtp.port, secure: false, rejectUnauthorized: false, from: 'desk@example.test' },
      }]),
    });
    await runServerOp('settings', { tenant, userId, agreementText: AGREEMENT });

    // ---- Checkout requiring acceptance ---------------------------------------------------------------
    const checkout = await runServerOp<{ checkoutId: string; acceptanceState: string }>('checkout', {
      tenant, assetId, contactId, userId,
    });
    expect(checkout.acceptanceState).toBe('pending');

    // ---- Email captured; read the link ---------------------------------------------------------------
    const mail = await smtp.waitFor(CONTACT_EMAIL, (m) => /\/accept\/[A-Za-z0-9_-]{43}/.test(m.html + m.text), 90_000);
    const match = /\/accept\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(`${mail.html}\n${mail.text}`);
    expect(match, 'acceptance email contains an /accept/<43 chars> link').toBeTruthy();
    const link = `${BASE_URL}/accept/${match![1]}`;

    // ---- Public page ---------------------------------------------------------------------------------
    await page.goto(link);
    await expect(page.locator('#public-acceptance-items')).toContainText(ASSET_NAME);
    await expect(page.locator('#public-acceptance-agreement')).toContainText('I accept responsibility');
    await expect(page.locator('#public-acceptance-holder')).toContainText('Jane Holder');

    await page.locator('#public-acceptance-signer-name').fill('Jane Holder');
    await page.locator('#public-acceptance-accept').click();
    // First hit of the decision route compiles it in the Next dev server, so allow for that.
    await expect(page.locator('#public-acceptance-done')).toBeVisible({ timeout: 90_000 });

    // The link is single-use: reloading shows the outcome, never the form.
    await page.reload();
    await expect(page.locator('#public-acceptance-outcome')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#public-acceptance-accept')).toHaveCount(0);

    // ---- Database outcomes ---------------------------------------------------------------------------
    await expect
      .poll(async () => (await table('checkouts').where({ checkout_id: checkout.checkoutId }).first())?.acceptance_state, POLL)
      .toBe('accepted');

    const decision = await table('acceptance_decisions')
      .where({ request_id: (await table('checkouts').where({ checkout_id: checkout.checkoutId }).first()).acceptance_request_id })
      .first();
    expect(decision, 'an acceptance decision was recorded').toBeTruthy();

    const receiptDocumentId = await waitForReceipt(decision.decision_id);
    for (const [entityType, entityId] of [['asset', assetId], ['contact', contactId]] as const) {
      const assoc = await table('document_associations')
        .where({ document_id: receiptDocumentId, entity_type: entityType, entity_id: entityId })
        .first();
      expect(assoc, `receipt document is associated with the ${entityType}`).toBeTruthy();
    }

    // ---- CHECKOUT_ACCEPTED published (durable Redis workflow stream) ---------------------------------
    await expect.poll(() => acceptedEventCount(checkout.checkoutId), POLL).toBeGreaterThan(0);
  });

  /**
   * Returns the receipt document id. Gives the app's job (if any runner executes it) 15s, then files the
   * receipt through the job's own service (see the header for why the Temporal worker is absent here).
   */
  async function waitForReceipt(decisionId: string): Promise<string> {
    const sourceTemplateId = `checkout-acceptance-receipt:${decisionId}`;
    const find = async () => (await table('documents').where({ source_template_id: sourceTemplateId }).first())?.document_id ?? '';

    const deadline = Date.now() + 15_000;
    let documentId = await find();
    while (!documentId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      documentId = await find();
    }
    if (!documentId) {
      const result = await runServerOp<{ status: string }>('receipt', { tenant, decisionId });
      expect(['stored', 'exists'], `receipt service result: ${JSON.stringify(result)}`).toContain(result.status);
      documentId = await find();
    }
    expect(documentId, 'receipt document was filed').not.toBe('');
    return documentId;
  }

  /** Runs one real server-side engine call in a child process and returns its JSON result. */
  function runServerOp<T>(command: 'checkout' | 'settings' | 'receipt', args: Record<string, string>): Promise<T> {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const script = path.resolve(__dirname, 'helpers/acceptanceServerOps.mts');
    return new Promise<T>((resolve, reject) => {
      execFile(
        'npx',
        ['vite-node', '-c', 'server/vitest.config.ts', script, command, JSON.stringify(args)],
        { cwd: repoRoot, env: { ...process.env, REAL_REDIS: '1', EDITION: 'enterprise', NEXT_PUBLIC_EDITION: 'enterprise' }, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          console.log(`[server op ${command}] ${(stdout + stderr).split('\n').filter((l) => /publish|EventBus|Redis|error|ASSET_|CHECKOUT_/i.test(l)).slice(-15).join(' | ').slice(0, 1500)}`);
          const hit = /@@RESULT@@(.*)/.exec(stdout);
          if (error || !hit) return reject(new Error(`server op ${command} failed: ${error?.message ?? 'no result'}\n${stdout.slice(-1500)}\n${stderr.slice(-1500)}`));
          resolve(JSON.parse(hit[1]) as T);
        },
      );
    });
  }

  async function acceptedEventCount(checkoutId: string): Promise<number> {
    const client = createClient({
      url: `redis://:${process.env.REDIS_PASSWORD || 'sebastian123'}@${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || '6379'}`,
    });
    await client.connect();
    try {
      const entries = await client.xRange('workflow:events:global', '-', '+');
      return entries.filter((e) => {
        const m = e.message as Record<string, string>;
        return m.event_type === 'CHECKOUT_ACCEPTED' && m.tenant === tenant && (m.payload_json ?? '').includes(checkoutId);
      }).length;
    } finally {
      await client.quit();
    }
  }
});
