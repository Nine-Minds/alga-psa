import { expect, test } from '@playwright/test';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../lib/testing/db-test-utils';
import { createTestTenant } from '../../lib/testing/tenant-test-factory';
import { LoginPage } from '../page-objects/LoginPage';
import {
  applyPlaywrightAuthEnvDefaults,
  prepareTenantForPlaywright,
  resolvePlaywrightBaseUrl,
} from './helpers/playwrightAuthSessionHelper';

/**
 * T18: Billing settings → Price books smoke: upload → map → preview → apply →
 * persisted publication → report download. Run with the standard Playwright
 * integration setup and the `catalog-price-books` flag enabled for the tenant.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();

const nextMonth = (() => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString().slice(0, 10);
})();
const displayDate = nextMonth.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1');
const pricesFile = {
  name: 'prices.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from('SKU,Name,Price,Price EUR\nSMOKE-1,Smoke Router,12.50,8.00\n'),
};

const normalizePgDate = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value ?? '');
  const calendarDate = /^(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  if (calendarDate) return calendarDate;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Unexpected PostgreSQL date value: ${text}`);
  return parsed.toISOString().slice(0, 10);
};

test('Price books: upload a CSV, map columns, preview, apply, and download the report', async ({ page }) => {
  test.setTimeout(300_000);
  const db = createTestDbConnection();
  try {
    const configuredTenantId = process.env.PRICEBOOK_SMOKE_TENANT_ID;
    if (configuredTenantId) {
      expect(await db('tenants').where({ tenant: configuredTenantId }).first('tenant')).toBeUndefined();
    }
    const tenantData = await createTestTenant(db, {
      tenantId: configuredTenantId,
      companyName: `Price Book Smoke ${uuidv4().slice(0, 8)}`,
    });
    const tenantId = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenantId, {
      completeOnboarding: { completedAt: new Date() },
      permissions: [{
        roleName: 'Admin',
        permissions: [
          { resource: 'import_export', action: 'manage' },
          { resource: 'billing', action: 'read' },
          { resource: 'service', action: 'update' },
          { resource: 'service', action: 'create' },
        ],
      }],
    });
    await db('default_billing_settings').insert({ tenant: tenantId, default_currency_code: 'CAD' }).onConflict('tenant').merge({ default_currency_code: 'CAD' });
    const serviceTypeId = uuidv4();
    await db('service_types').insert({ tenant: tenantId, id: serviceTypeId, name: 'Smoke type', is_active: true });
    const serviceId = uuidv4();
    await db('service_catalog').insert({
      tenant: tenantId, service_id: serviceId, service_name: 'Smoke Router', item_kind: 'product', sku: 'SMOKE-1',
      billing_method: 'usage', custom_service_type_id: serviceTypeId, default_rate: 1000, unit_of_measure: 'each', is_active: true,
    });
    await db('service_prices').insert([
      {
        tenant: tenantId, price_id: uuidv4(), service_id: serviceId, currency_code: 'CAD', rate: 1000,
        effective_date: '1970-01-01', display_order: 0, price_book_id: null,
      },
      {
        tenant: tenantId, price_id: uuidv4(), service_id: serviceId, currency_code: 'EUR', rate: 800,
        effective_date: '1970-01-01', display_order: 1, price_book_id: null,
      },
    ]);
    const snapshotCatalogPrices = async () => (await db('service_prices')
      .where({ tenant: tenantId })
      .select('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'price_book_id', 'price_id')
      .orderBy([{ column: 'service_id' }, { column: 'currency_code' }, { column: 'effective_date' }]))
      .map((row) => [row.service_id, row.currency_code, String(row.rate), normalizePgDate(row.effective_date), row.display_order, row.price_book_id, row.price_id]);

    const priceBooksPath = '/msp/settings/billing?section=price-books';
    const login = new LoginPage(page);
    await login.goto(`${baseUrl}/auth/msp/signin?callbackUrl=${encodeURIComponent(priceBooksPath)}`);
    await login.login(tenantData.adminUser.email, tenantData.adminUser.temporaryPassword);
    await page.waitForURL((url) => url.pathname.startsWith('/msp/'), { timeout: 60_000 });
    await page.goto(`${baseUrl}${priceBooksPath}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.locator('#price-book-new-from-csv').click();

    const dialog = page.locator('#price-book-import-dialog-dialog, #price-book-import-dialog');
    await expect(dialog.first()).toBeVisible();
    await page.locator('#price-book-import-file').setInputFiles(pricesFile);
    await page.locator('#price-book-import-name').fill('Smoke 2027');
    await page.locator('#price-book-effective-date').fill(displayDate);
    await page.locator('#price-book-effective-date').press('Tab');
    await page.locator('#price-book-import-inspect').click();

    // Map step: the inferred mapping is a default the operator can confirm.
    await expect(page.locator('[data-automation-id="price-book-import-mapping-table"]')).toBeVisible({ timeout: 30_000 });
    const beforePreview = await snapshotCatalogPrices();
    expect(beforePreview).toEqual([
      [serviceId, 'CAD', '1000', '1970-01-01', 0, null, expect.any(String)],
      [serviceId, 'EUR', '800', '1970-01-01', 1, null, expect.any(String)],
    ]);
    const firstUploadResponsePromise = page.waitForResponse((response) => response.url().includes('/api/migrations/price-books') && !response.url().includes('/inspect') && response.request().method() === 'POST');
    await page.locator('#price-book-import-upload').click();
    const firstUploadBody = await (await firstUploadResponsePromise).json();

    // Preview: counts and grid, nothing written yet.
    await expect(page.locator('[data-automation-id="price-book-preview-grid"]')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#price-book-preview-no-writes')).toBeVisible();
    // Compare identities and values: a row-count-only assertion misses in-place edits.
    expect(await snapshotCatalogPrices()).toEqual(beforePreview);

    await page.locator('#price-book-apply').click();
    await expect(page.locator('#price-book-result-counts')).toBeVisible({ timeout: 120_000 });
    const published = await db('catalog_price_books').where({ tenant: tenantId, name: 'Smoke 2027' }).first();
    expect(published?.status).toBe('scheduled');
    expect(normalizePgDate(published?.effective_date)).toBe(nextMonth);
    const appliedRows = await db('service_prices').where({ tenant: tenantId, service_id: beforePreview[0][0] })
      .orderBy(['currency_code', 'effective_date']).select('currency_code', 'rate', 'price_book_id');
    expect(appliedRows.map((row) => [row.currency_code, String(row.rate), row.price_book_id])).toEqual([
      ['CAD', '1000', null], ['CAD', '1250', published.price_book_id],
      ['EUR', '800', null], ['EUR', '800', published.price_book_id],
    ]);
    const afterApplyPrices = await snapshotCatalogPrices();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#price-book-download-report').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('price-book-import-report.csv');
    const initialReportStream = await download.createReadStream();
    let initialReportCsv = '';
    for await (const chunk of initialReportStream!) initialReportCsv += chunk.toString();
    expect(initialReportCsv).toContain('1,Smoke Router,product,match,CAD,updated,10.00,12.50,published');
    expect(initialReportCsv).toContain('1,Smoke Router,product,match,EUR,unchanged,8.00,8.00,published');

    await page.locator('#price-book-import-done').click();
    await expect(page.locator('[data-automation-id="price-books-table"]')).toContainText('Smoke 2027');

    // The real upload route must recover the same persisted job after an
    // operator repeats the exact upload following a lost response.
    await page.locator('#price-book-new-from-csv').click();
    await page.locator('#price-book-import-file').setInputFiles(pricesFile);
    await page.locator('#price-book-import-name').fill('Smoke 2027');
    await page.locator('#price-book-effective-date').fill(displayDate);
    await page.locator('#price-book-effective-date').press('Tab');
    await page.locator('#price-book-import-inspect').click();
    await expect(page.locator('[data-automation-id="price-book-import-mapping-table"]')).toBeVisible({ timeout: 30_000 });
    const retryResponsePromise = page.waitForResponse((response) => response.url().includes('/api/migrations/price-books') && !response.url().includes('/inspect') && response.request().method() === 'POST');
    await page.locator('#price-book-import-upload').click();
    const retryBody = await (await retryResponsePromise).json();
    expect(retryBody.migrationJobId).toBe(firstUploadBody.migrationJobId);
    await expect(page.locator('#price-book-result-counts')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-automation-id="price-book-preview-grid"]')).toHaveCount(0);
    const retryReportDownload = page.waitForEvent('download');
    await page.locator('#price-book-download-report').click();
    const retryReport = await retryReportDownload;
    const retryStream = await retryReport.createReadStream();
    let retryCsv = '';
    for await (const chunk of retryStream!) retryCsv += chunk.toString();
    expect(retryCsv).toBe(initialReportCsv);
    expect(await snapshotCatalogPrices()).toEqual(afterApplyPrices);
  } finally {
    await db.destroy();
  }
});
