import { expect, test, type Page } from '@playwright/test';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db/tenantDb';
import { createTestDbConnection } from '../../lib/testing/db-test-utils';
import { createTestTenant, type TenantTestData } from '../../lib/testing/tenant-test-factory';
import {
  applyPlaywrightAuthEnvDefaults,
  prepareTenantForPlaywright,
  resolvePlaywrightBaseUrl,
  setupAuthenticatedSession,
} from './helpers/playwrightAuthSessionHelper';

/**
 * The opening balances dialog around a background import: bad rows that are listed and left out, a row that goes bad after
 * the preview, closing and coming back, a new page load, stopping, and the same file again without doubling the stock. Like
 * records-import-dialogs.playwright.test.ts it needs a job runner that delivers: pg-boss in the Community web process, or
 * Temporal with the built worker in Enterprise.
 *
 * The last case compares the counts of a larger file with the database; RECORDS_IMPORT_ROWS=20000 makes that file big.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();
const LARGE = Number(process.env.RECORDS_IMPORT_ROWS || 2000);
const HEADER = 'sku,product,location,quantity,serial_number,mac_address,unit_cost';

test.use({ launchOptions: { headless: true } });

test.describe('opening balances import dialog', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  const table = (name: string) => tenantDb(db, tenant).table(name);

  /** On-hand stock of the products whose SKU starts with this. */
  async function stockOf(prefix: string): Promise<number> {
    const services = await table('service_catalog').where('sku', 'like', `${prefix}%`).pluck('service_id');
    const row = await table('stock_levels').whereIn('service_id', services).sum('quantity_on_hand as n').first() as { n: string | null };
    return Number(row.n ?? 0);
  }

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `Import stock ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{
        roleName: 'Admin',
        permissions: ['inventory', 'client', 'service', 'product'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
      }],
    });
    const serviceTypeId = uuidv4();
    await table('service_types').insert({ tenant, id: serviceTypeId, name: 'Import stock', is_active: true, order_number: 901 });
    const skus = ['CABLE', 'RADIO', ...Array.from({ length: 100 }, (_, index) => `LONG-${index}`), ...Array.from({ length: 100 }, (_, index) => `BULK-${index}`)];
    await table('service_catalog').insert(skus.map((sku) => ({
      tenant, service_id: uuidv4(), service_name: `Name of ${sku}`, sku, item_kind: 'product', billing_method: 'usage',
      custom_service_type_id: serviceTypeId, default_rate: 1000, unit_of_measure: 'unit', is_active: true,
    })));
    const shelves = Array.from({ length: Math.ceil(Math.max(LARGE, 1500) / 100) }, (_, index) => `Shelf ${index}`);
    await table('stock_locations').insert(['Main', 'Closing soon', ...shelves].map((name) => ({
      tenant, location_id: uuidv4(), name, location_type: 'warehouse', is_active: true,
    })));
  });
  test.afterAll(async () => { await db?.destroy(); });

  /** A session the app accepts is one it can find: the cookie names a row in `sessions`. */
  async function signIn(page: Page) {
    const session_id = uuidv4();
    await table('sessions').insert({
      tenant, session_id, user_id: tenantData.adminUser.userId, token: session_id, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await setupAuthenticatedSession(page, tenantData, { baseUrl, sessionClaims: { session_id } });
  }

  const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  const counts = (page: Page) => page.locator('#opening-balances-import-counts');
  const summary = (page: Page) => page.locator('#opening-balances-import-summary');
  const progress = (page: Page) => page.locator('#opening-balances-import-progress');
  const importButton = (page: Page) => page.locator('#import-apply');

  async function open(page: Page) {
    await page.goto(`${baseUrl}/msp/inventory/stock`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    // The button is in the server's HTML before it reacts to clicks.
    await expect(async () => {
      await page.locator('#import-opening-button').click({ timeout: 5_000 });
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
  }

  /** Chooses a file and stops at its preview. */
  async function preview(page: Page, rows: string[], name: string) {
    await expect(page.locator('#import-file-input')).toBeEnabled({ timeout: 120_000 });
    await page.locator('#import-file-input').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(`${HEADER}\n${rows.join('\n')}\n`) });
    await page.locator('#import-validate').click();
    await expect(page.locator('#import-preview')).toBeVisible({ timeout: 120_000 });
  }

  /** Waits for the dismissal to be saved too: the next test opens the dialog on what the server says. */
  async function importAnother(page: Page) {
    await page.locator('#opening-balances-import-another-btn').click();
    await expect(page.locator('#import-file-input')).toBeVisible();
    await expect.poll(async () => (await table('migration_jobs').where({ entity_type: 'opening_stock_balances' }).whereNotNull('records_import')
      .whereNull('records_import_dismissed_at')).length).toBe(0);
  }

  test('bad rows are listed and left out, a row that goes bad later fails, and a repeat adds nothing', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await open(page);
    const good = ['CABLE,,Main,5,,,1.50', ',Name of RADIO,Main,,SN-1,,20', 'CABLE,,Closing soon,3,,,'];
    await preview(page, [...good, 'NOPE,,Main,1,,,', 'CABLE,,Shelf 0,5,,,', 'CABLE,,Shelf 0,9,,,'], 'stock.csv');
    await expect(page.locator('#import-errors')).toContainText('Rows that cannot be imported: 3');
    await expect(page.locator('#import-errors')).toContainText('Row 4: Product not found');
    await expect(page.locator('#import-errors')).toContainText('Row 5: Same product and location as row 6');
    await expect(page.locator('#import-errors')).toContainText('Row 6: Same product and location as row 5');
    await expect(importButton(page)).toBeDisabled();
    await page.locator('#import-skip-invalid').click();
    await expect(importButton(page)).toHaveText('Import 3 rows');
    await shot(page, 'preview');

    await table('stock_locations').where({ name: 'Closing soon' }).update({ is_active: false });
    await importButton(page).click();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
    await expect(summary(page).getByText('Stock location not found, or you cannot add stock to it')).toBeVisible();
    await shot(page, 'failed-row');
    expect([await stockOf('CABLE'), await stockOf('RADIO')]).toEqual([5, 1]);

    await importAnother(page);
    await preview(page, [...good.slice(0, 2), 'CABLE,,Shelf 0,14,,,'], 'stock.csv');
    await expect(page.locator('#import-already-in')).toContainText('Rows that are already in and will be skipped: 2');
    await importButton(page).click();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('1 created, 0 updated, 2 already existed, 0 failed');
    await expect(page.locator('#opening-balances-import-skipped-hint')).toContainText('different batch label');
    await shot(page, 'repeated');
    expect([await stockOf('CABLE'), await stockOf('RADIO')]).toEqual([19, 1]);
    await importAnother(page);
  });

  test('closing or reloading does not stop an import, stopping does, and the same file then adds only the rest', async ({ page }) => {
    test.setTimeout(900_000);
    await signIn(page);
    await open(page);
    const rows = Array.from({ length: 1500 }, (_, index) => `LONG-${index % 100},,Shelf ${Math.floor(index / 100)},2,,,1`);
    await preview(page, rows, 'long.csv');
    await importButton(page).click();
    await expect(progress(page)).toContainText(/Importing: \d+ of 1500 rows/, { timeout: 180_000 });
    await page.locator('#opening-balances-import-close-btn').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.locator('#import-opening-button').click();
    await expect(progress(page)).toContainText(/of 1500 rows/, { timeout: 120_000 });
    await expect(page.locator('#import-file-input')).toHaveCount(0);

    await open(page); // a new page load
    await expect(progress(page)).toContainText(/of 1500 rows/, { timeout: 120_000 });
    await shot(page, 'running');
    await page.locator('#opening-balances-import-stop-btn').click();
    await expect(summary(page)).toContainText('Import stopped', { timeout: 180_000 });
    await expect(summary(page)).toContainText(/Rows not processed: [1-9]/);
    await shot(page, 'stopped');
    const saved = Number((await counts(page).textContent())!.match(/^(\d+) created/)![1]);
    expect(await stockOf('LONG-')).toBe(saved * 2);

    await importAnother(page);
    await preview(page, rows, 'long.csv');
    await expect(page.locator('#import-already-in')).toContainText(`will be skipped: ${saved}`);
    await importButton(page).click();
    await expect(summary(page)).toBeVisible({ timeout: 600_000 });
    await expect(counts(page)).toHaveText(`${1500 - saved} created, 0 updated, ${saved} already existed, 0 failed`);
    expect(await stockOf('LONG-')).toBe(3000);
    await importAnother(page);
  });

  test('a large file ends with the counts of the file', async ({ page }) => {
    test.setTimeout(90 * 60_000);
    await signIn(page);
    await open(page);
    // Of every 1,000 rows one names no known product.
    const rows = Array.from({ length: LARGE }, (_, index) =>
      `${index % 1000 === 999 ? 'NOPE' : `BULK-${index % 100}`},,Shelf ${Math.floor(index / 100)},3,,,2.50`);
    const unknown = Math.floor(LARGE / 1000);
    await preview(page, rows, 'large.csv');
    await page.locator('#import-skip-invalid').click();
    await expect(importButton(page)).toHaveText(`Import ${LARGE - unknown} rows`);
    const pressed = Date.now();
    await importButton(page).click();
    await expect(page.locator('#opening-balances-import-stop-btn')).toBeVisible({ timeout: 60_000 });
    console.log(`[records import] ${LARGE} stock rows: uploaded and started in ${Date.now() - pressed} ms`);
    await expect(summary(page)).toBeVisible({ timeout: 85 * 60_000 });
    console.log(`[records import] ${LARGE} stock rows: ended after ${Math.round((Date.now() - pressed) / 1000)} s: ${await counts(page).textContent()}`);
    await shot(page, 'large-file');
    await expect(counts(page)).toHaveText(`${LARGE - unknown} created, 0 updated, 0 already existed, 0 failed`);
    expect(await stockOf('BULK-')).toBe((LARGE - unknown) * 3);
  });
});
