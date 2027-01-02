/**
 * Plan 2026-12-20-algapay-refunds-credits-accounting — S29 / T033.
 *
 * Client portal refunds and credit with `alga-pay` on: two billing profiles,
 * two currencies, a contact restricted to one profile and an unrestricted one.
 * Also shows that the portal offers no credit or refund write and that staff
 * mutations replayed from a portal session are refused.
 *
 * The app and this process must share one disposable, migrated database (the
 * test writes to it) and one local storage directory. Both need:
 *   DB_HOST DB_PORT DB_NAME_SERVER DB_USER_ADMIN DB_PASSWORD_ADMIN
 *   DB_USER_SERVER DB_PASSWORD_SERVER REDIS_HOST REDIS_PORT REDIS_PASSWORD
 *   NEXTAUTH_SECRET CREDENTIAL_ENCRYPTION_KEY STORAGE_LOCAL_BASE_PATH
 *   EDITION=enterprise NEXT_PUBLIC_EDITION=enterprise
 *   NEXT_PUBLIC_FORCE_FEATURE_FLAGS=alga-pay:true
 *   T033_E2E_TENANT_ID=<new uuid> FEATURE_FLAG_TENANTS__ALGA_PAY=<same uuid>
 * then, from `server/`:
 *   PORT=3300 BASE_URL=http://localhost:3300 NEXTAUTH_URL=http://localhost:3300 PW_REUSE=false \
 *     PLAYWRIGHT_SERVER_READY_URL=http://localhost:3300/auth/client-portal/signin \
 *     xvfb-run -a npx playwright test portal-refunds-credit
 * The dev server compiles pages on first use, so a cold run is slow. Against a
 * server you started yourself, add PLAYWRIGHT_SKIP_WEB_SERVER=true.
 * Use a new tenant uuid for each run against the same database.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';
import type { Knex } from 'knex';
import knexLib from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import {
  applyTestEnvDefaults,
  createTestTenant,
  getBaseUrl,
  setupAuthSession,
  setupClientAuthSession,
} from './helpers/testSetup';
import type { SeedResult } from './fixtures/portalRefundsCredit.types';

applyTestEnvDefaults();

const serverRoot = process.cwd();
const FIRST_LOAD = { timeout: 240_000 };

const AUTOMATIC = 'Credit is used automatically on eligible invoices.';
const BY_STAFF = "Your provider's staff apply your credit to invoices.";

/** Every table a credit, refund or allocation write would touch. */
const MONEY_TABLES = [
  'invoices', 'invoice_charges', 'invoice_payments', 'transactions', 'credit_tracking', 'credit_allocations',
  'algapay_adjustments', 'algapay_adjustment_legs', 'algapay_adjustment_attempts', 'algapay_adjustment_effects',
  'algapay_refund_credit_origins', 'algapay_command_outbox',
];

function adminConnection(): Knex {
  return knexLib({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: process.env.DB_NAME_SERVER,
      user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN,
    },
    pool: { min: 0, max: 3 },
  });
}

function seed(tenantId: string): SeedResult {
  const out = path.join(os.tmpdir(), `t033-${tenantId}.json`);
  execFileSync('npx', [
    'vitest', 'run', '--config', 'src/test/e2e/fixtures/portalRefundsCredit.seed.vitest.config.ts', '--coverage.enabled=false',
  ], {
    cwd: serverRoot,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'test', T033_SEED_TENANT: tenantId, T033_SEED_OUT: out },
  });
  const result = JSON.parse(fs.readFileSync(out, 'utf8')) as SeedResult;
  fs.rmSync(out);
  return result;
}

async function moneyRows(db: Knex, tenantId: string) {
  const rows: Record<string, string[]> = {};
  for (const name of MONEY_TABLES) {
    rows[name] = (await tenantDb(db, tenantId).table(name).select('*')).map((row) => JSON.stringify(row)).sort();
  }
  return rows;
}

/** One line per history row: label, amount and the seeded invoices it links to. */
async function eventRows(scope: Locator, numbers: Set<string>): Promise<string[]> {
  const rows = await scope.locator('li').all();
  return Promise.all(rows.map(async (row) => {
    const label = (await row.locator(':scope > div > p').first().innerText()).trim();
    const amount = row.locator(':scope > p');
    const links = (await row.locator('a').allInnerTexts()).filter((text) => numbers.has(text));
    return [label, (await amount.count()) ? (await amount.innerText()).trim() : '-', links.sort().join('+')].join(' | ');
  }));
}

/** Every amount in the text. The portal writes CAD as C$ and USD as $. */
const money = (text: string) => (text.match(/(?:C)?\$[\d,]+\.\d{2}/g) ?? []).sort();

async function open(page: Page, route: string) {
  await page.goto(`${getBaseUrl()}${route}`, { waitUntil: 'domcontentloaded', ...FIRST_LOAD });
}

/** Leaves the app first: a request still in flight can write the old session cookie back. */
async function signOut(page: Page) {
  await page.goto('about:blank');
  await page.context().clearCookies();
}

/** The user the app takes this browser to be. */
const sessionUserId = (page: Page) => page.evaluate(async () => (await (await fetch('/api/auth/session')).json())?.user?.id);

async function signInPortal(page: Page, db: Knex, tenantId: string, user: { userId: string; email: string }) {
  await signOut(page);
  await setupClientAuthSession(page, user.userId, user.email, tenantId, getBaseUrl(), db);
}

async function openCreditCard(page: Page) {
  await open(page, '/client-portal/billing');
  const card = page.locator('#client-credit-card');
  await expect(card.locator('#client-credit-view-history-button')).toBeVisible(FIRST_LOAD);
  return card;
}

/** Opens the history dialog, reads every page, and checks it offers only paging and closing. */
async function readHistory(page: Page, numbers: Set<string>) {
  await page.locator('#client-credit-view-history-button').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('li').first()).toBeVisible(FIRST_LOAD);
  await expectNoWriteControls(dialog);

  const next = dialog.getByRole('button', { name: 'Next', exact: true });
  const previous = dialog.getByRole('button', { name: 'Previous', exact: true });
  await expect(dialog.getByText('Page 1 of 2')).toBeVisible();
  await expect(previous).toBeDisabled();
  await expect(dialog.getByRole('button')).toHaveText(['Previous', 'Next', '']);
  const first = await eventRows(dialog, numbers);
  await next.click();
  await expect(dialog.getByText('Page 2 of 2')).toBeVisible();
  await expect(next).toBeDisabled();
  await expect(dialog.locator('li').first()).toBeVisible(FIRST_LOAD);
  await expectNoWriteControls(dialog);
  const second = await eventRows(dialog, numbers);
  await previous.click();
  await expect(dialog.getByText('Page 1 of 2')).toBeVisible();
  await expect(dialog.locator('li').first()).toBeVisible(FIRST_LOAD);
  expect(await eventRows(dialog, numbers)).toEqual(first);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  return { first, second, rows: [...first, ...second] };
}

/** No form field, and no button or link that applies, allocates or moves money. */
async function expectNoWriteControls(scope: Locator) {
  await expect(scope.locator('input, select, textarea, [role="checkbox"], [role="switch"], [role="combobox"], [role="radio"]'))
    .toHaveCount(0);
  const names = /apply|allocat|transfer|expire|redeem|withdraw|issue|request|refund (this|now)|use credit|pay\b/i;
  await expect(scope.getByRole('button', { name: names })).toHaveCount(0);
  await expect(scope.getByRole('link', { name: names })).toHaveCount(0);
}

/** Every invoice number in the portal invoice table, across its pages of ten. */
async function listedInvoices(page: Page, pages: number): Promise<string[]> {
  await open(page, '/client-portal/billing?tab=invoices');
  await expect(page.getByRole('cell', { name: /^(T33|CM)-\d+/ }).first()).toBeVisible(FIRST_LOAD);
  await expect(page.getByRole('button', { name: String(pages + 1), exact: true })).toHaveCount(0);
  const found: string[] = [];
  for (let number = 1; number <= pages; number += 1) {
    if (number > 1) await page.getByRole('button', { name: String(number), exact: true }).click();
    const cells = await page.getByRole('cell').allInnerTexts();
    // A credit note's cell also carries its badge.
    found.push(...cells.flatMap((text) => text.trim().match(/^(?:T33|CM)-\d+/)?.[0] ?? []));
  }
  // Not deduplicated: a repeated row would show up in the comparison.
  return found.sort();
}

async function openInvoice(page: Page, invoiceId: string, numbers: Set<string>) {
  await open(page, `/client-portal/billing?tab=invoices&invoiceId=${invoiceId}`);
  const section = page.locator('#invoice-credit-history');
  await expect(section).toBeVisible(FIRST_LOAD);
  await expectNoWriteControls(section);
  await expect(section.getByRole('button')).toHaveCount(0);
  return (await eventRows(section, numbers)).sort();
}

/** Server action ids by file and export, read from the running app's build output. */
function serverActionId(file: string, exportedName: string): string | null {
  const candidates = [
    process.env.T033_SERVER_ACTION_MANIFEST,
    path.join(serverRoot, '.next-dev/dev/server/server-reference-manifest.json'),
    path.join(serverRoot, '.next-dev/server/server-reference-manifest.json'),
  ];
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
      node: Record<string, { filename?: string; exportedName?: string }>;
    };
    const found = Object.entries(manifest.node)
      .find(([, entry]) => entry.exportedName === exportedName && entry.filename?.endsWith(file));
    if (found) return found[0];
  }
  return null;
}

/** Calls a server action the way the browser does, with whatever session the page holds. */
async function callAction(page: Page, route: string, actionId: string, args: unknown[]) {
  return page.evaluate(async ({ url, id, body }) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Next-Action': id, Accept: 'text/x-component', 'Content-Type': 'text/plain;charset=UTF-8' },
      body,
    });
    return { status: response.status, body: await response.text() };
  }, { url: route, id: actionId, body: JSON.stringify(args) });
}

test.describe('Portal refunds and credit (S29)', () => {
  test('T033: profile scope, history, invoice views, labels, policy wording, document denial and no client writes', async ({ page }) => {
    test.setTimeout(1_500_000);
    const db = adminConnection();
    const tenantId = process.env.T033_E2E_TENANT_ID || uuidv4();

    try {
      const staff = await createTestTenant(db, { tenantId, companyName: `T033 ${tenantId.slice(0, 6)}` });
      const data = seed(tenantId);
      const { invoices, restricted, full } = data;
      const n = Object.fromEntries(Object.entries(invoices).map(([key, value]) => [key, value.number])) as
        Record<keyof SeedResult['invoices'], string>;
      const creditNotes = async (profileId: string) => (await tenantDb(db, tenantId).table('invoices')
        .where({ billing_profile_id: profileId }).where('invoice_number', 'not like', 'T33-%')
        .pluck('invoice_number')) as string[];
      const headNumbers = [n.split, n.restored, n.used, n.repayment, n.failed, n.pending, n.open,
        ...await creditNotes(data.profiles.head)].sort();
      const branchNumbers = [n.cashOnly, n.branchCredit, n.branchSource, ...await creditNotes(data.profiles.branch)].sort();
      const numbers = new Set(Object.values(n));
      const before = await moneyRows(db, tenantId);

      // --- Restricted contact: balances ---
      await signInPortal(page, db, tenantId, restricted);
      let card = await openCreditCard(page);
      await expect(card.getByRole('heading', { level: 4 })).toHaveText(['CAD', 'USD']);
      await expect(card).not.toContainText('Branch');
      // The repayment due (40.00 CAD), then each currency on its own. Refund credit is 50.00 - 8.00 used;
      // ordinary CAD is 25.10 + 3.10 + 3.20. No figure combines the two currencies or the two kinds.
      await expect(card.locator('#client-credit-repayments-due')).toContainText('C$40.00');
      const balance = (heading: string) => card.getByRole('heading', { level: 4, name: heading, exact: true }).locator('..');
      expect(money(await balance('CAD').innerText())).toEqual(money('C$42.00 C$42.00 C$31.40 C$25.10 C$3.10 C$3.20'));
      expect(money(await balance('USD').innerText())).toEqual(money('$11.30 $11.30'));
      expect(money(await card.innerText())).toHaveLength(9);

      // --- Labels: refund credit never expires and sits apart from expiring credit ---
      const cad = balance('CAD');
      const refundBlock = cad.getByText('Refund credit (never expires)').locator('..');
      const ordinaryBlock = cad.getByText('Available credit', { exact: true }).locator('..');
      await expect(refundBlock).toContainText('C$42.00');
      await expect(refundBlock).not.toContainText(/Expires /);
      await expect(refundBlock).not.toContainText('Available credit');
      await expect(ordinaryBlock).toContainText('Outage service credit');
      await expect(ordinaryBlock.getByText(/^Expires /)).toHaveCount(3);
      await expect(ordinaryBlock).not.toContainText('never expires');

      // --- Policy wording, each under its own setting, naming no invoice and offering no allocation ---
      for (const [autoApply, shown, hidden] of [[false, BY_STAFF, AUTOMATIC], [true, AUTOMATIC, BY_STAFF]] as const) {
        await tenantDb(db, tenantId).table('client_billing_settings')
          .where({ client_id: data.clientId }).update({ credit_auto_apply_enabled: autoApply });
        card = await openCreditCard(page);
        const policy = card.getByText(shown, { exact: true });
        await expect(policy).toBeVisible();
        await expect(card.getByText(hidden, { exact: true })).toHaveCount(0);
        await expect(policy.locator('a')).toHaveCount(0);
        await expectNoWriteControls(card);
        await expect(card.getByRole('button')).toHaveText(['View history']);
        // The only invoices the card names are where credit came from and what is owed, never a target.
        for (const target of [n.used, n.restored, n.open]) await expect(card).not.toContainText(target);
      }

      // --- Paged history ---
      const headEvents = [
        `Returned to the original card | C$30.00 | ${n.split}`,
        `Refund credit issued | C$50.00 | ${n.split}`,
        `Credit issued | C$7.00 | `,
        `Credit used | C$20.00 | ${[n.split, n.restored].sort().join('+')}`,
        `Credit restored | C$20.00 | ${[n.split, n.restored].sort().join('+')}`,
        `Credit used | C$15.00 | ${[n.split, n.used].sort().join('+')}`,
        `Repayment: returned to the original card | C$40.00 | ${n.repayment}`,
        `Refund to the original card not completed | - | ${n.failed}`,
        `Refund to the original card in progress | - | ${n.pending}`,
        'Credit issued | C$25.10 | ',
        'Credit issued | C$3.10 | ',
        'Credit issued | C$3.20 | ',
        'Credit issued | $11.30 | ',
      ].sort();
      const own = await readHistory(page, numbers);
      expect(own.first).toHaveLength(10);
      expect(own.second).toHaveLength(3);
      // Exactly the 13 head office rows: none repeated, missing or from the sibling profile.
      expect(headEvents).toHaveLength(13);
      expect([...own.rows].sort()).toEqual(headEvents);

      // --- Invoice lists and source / consuming invoice views ---
      expect(await listedInvoices(page, 1)).toEqual(headNumbers);

      const sourceRows = await openInvoice(page, invoices.split.invoiceId, numbers);
      expect(sourceRows).toEqual(headEvents.filter((row) => row.includes(n.split)).sort());
      expect(await openInvoice(page, invoices.restored.invoiceId, numbers))
        .toEqual(headEvents.filter((row) => row.includes(n.restored)).sort());
      expect(await openInvoice(page, invoices.used.invoiceId, numbers))
        .toEqual(headEvents.filter((row) => row.includes(n.used)).sort());

      // A sibling profile's invoice opens nothing, like one that does not exist.
      for (const invoiceId of [invoices.cashOnly.invoiceId, uuidv4()]) {
        await open(page, `/client-portal/billing?tab=invoices&invoiceId=${invoiceId}`);
        await expect(page.getByRole('cell', { name: n.split, exact: true })).toBeVisible(FIRST_LOAD);
        await page.waitForLoadState('networkidle');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.locator('#invoice-credit-history')).toHaveCount(0);
      }

      // --- Document URLs ---
      const fetchDocument = (url: string) => page.evaluate(async (target) => {
        const response = await fetch(target);
        return { status: response.status, body: await response.text() };
      }, url);
      const nothing = uuidv4();
      for (const route of ['view', 'download']) {
        const missing = await fetchDocument(`/api/documents/${route}/${nothing}`);
        expect(missing.status).toBe(404);
        for (const id of [data.documents.branch.fileId, data.documents.branch.documentId]) {
          expect(await fetchDocument(`/api/documents/${route}/${id}`)).toEqual(missing);
        }
        expect(await fetchDocument(`/api/documents/${route}/${data.documents.head.fileId}`))
          .toEqual({ status: 200, body: data.documents.head.body });
      }

      // --- Full contact: both profiles, currencies apart ---
      await signInPortal(page, db, tenantId, full);
      card = await openCreditCard(page);
      await expect(card.getByRole('heading', { level: 4 }))
        .toHaveText(['Head office · CAD', 'Head office · USD', 'Branch · CAD', 'Branch · USD']);
      for (const [heading, amounts] of [
        ['Head office · CAD', 'C$42.00 C$42.00 C$31.40 C$25.10 C$3.10 C$3.20'],
        ['Head office · USD', '$11.30 $11.30'],
        ['Branch · CAD', 'C$20.00 C$20.00'],
        ['Branch · USD', '$9.00 $9.00'],
      ]) {
        expect(money(await balance(heading).innerText())).toEqual(money(amounts));
      }
      // Those and the repayment due are every figure on the card: nothing is totalled across them.
      expect(money(await card.innerText())).toHaveLength(13);
      await expectNoWriteControls(card);

      const all = await readHistory(page, numbers);
      expect(all.second).toHaveLength(6);
      expect([...all.rows].sort()).toEqual([
        ...headEvents,
        `Returned to the original bank account | $25.00 | ${n.cashOnly}`,
        `Refund credit issued | C$20.00 | ${n.branchCredit}`,
        `Credit issued | $9.00 | ${n.branchSource}`,
      ].sort());
      expect(await listedInvoices(page, 2)).toEqual([...headNumbers, ...branchNumbers].sort());
      expect(await openInvoice(page, invoices.cashOnly.invoiceId, numbers))
        .toEqual([`Returned to the original bank account | $25.00 | ${n.cashOnly}`]);
      expect((await fetchDocument(`/api/documents/view/${data.documents.branch.fileId}`)).status).toBe(200);

      // --- Using the surfaces wrote nothing ---
      expect(await moneyRows(db, tenantId)).toEqual(before);

      // --- Staff mutations attempted from a portal session ---
      // Give a staff user the grants, and let the app build the screens that call these actions.
      const staffRole = (await tenantDb(db, tenantId).table('roles').where({ role_name: 'Test Admin' }).first()).role_id;
      for (const [resource, action] of [
        ['billing', 'read'], ['invoice', 'read'], ['credit', 'read'], ['credit', 'update'], ['algapay', 'refund'],
      ]) {
        const permissionId = uuidv4();
        await tenantDb(db, tenantId).table('permissions')
          .insert({ tenant: tenantId, permission_id: permissionId, resource, action, msp: true, client: false });
        await tenantDb(db, tenantId).table('role_permissions')
          .insert({ tenant: tenantId, role_id: staffRole, permission_id: permissionId });
      }
      await signOut(page);
      await setupAuthSession(page, staff, getBaseUrl(), db);
      for (const tab of ['invoicing', 'payments']) {
        await open(page, `/msp/billing?tab=${tab}`);
        await page.waitForLoadState('networkidle', FIRST_LOAD);
      }
      const ids: { apply?: string; refund?: string } = {};
      await expect.poll(() => {
        ids.apply = serverActionId('billing/src/actions/creditActions.ts', 'applyCreditToInvoice') ?? undefined;
        ids.refund = serverActionId('billing/src/actions/algapayOperationsActions.ts', 'refundAlgaPayPaymentAction') ?? undefined;
        return Boolean(ids.apply && ids.refund);
      }, FIRST_LOAD).toBe(true);
      const applyArgs = [data.clientId, invoices.open.invoiceId, 100];
      const refundArgs = [{
        invoiceId: invoices.split.invoiceId, paymentId: invoices.split.paymentId, amountMinor: 100, reason: 'T033',
      }];

      await signInPortal(page, db, tenantId, restricted);
      await openCreditCard(page);
      expect(await sessionUserId(page)).toBe(restricted.userId);
      const applied = await callAction(page, '/client-portal/billing', ids.apply!, applyArgs);
      expect(applied.body).toContain('Permission denied: Cannot apply credits to invoices');
      const refunded = await callAction(page, '/client-portal/billing', ids.refund!, refundArgs);
      expect(refunded.body).toContain('Permission denied: operation not available in client portal');
      expect(await moneyRows(db, tenantId)).toEqual(before);

      // Control: the same request from staff does write, so the refusals above reached a working action.
      await signOut(page);
      await setupAuthSession(page, staff, getBaseUrl(), db);
      await open(page, '/msp/billing?tab=invoicing');
      expect(await sessionUserId(page)).toBe(staff.adminUser.userId);
      const control = await callAction(page, '/msp/billing', ids.apply!, applyArgs);
      expect(control.body).not.toContain('Permission denied');
      const after = await moneyRows(db, tenantId);
      expect(after.credit_allocations.length).toBeGreaterThan(before.credit_allocations.length);
      expect(after.transactions.length).toBeGreaterThan(before.transactions.length);
    } finally {
      await db.destroy();
    }
  });
});
