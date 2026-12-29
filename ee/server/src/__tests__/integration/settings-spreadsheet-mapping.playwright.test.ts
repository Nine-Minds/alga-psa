import { expect, test, type Page } from '@playwright/test';
import ExcelJS from 'exceljs';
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
 * Settings > Imports & exports with German spreadsheets: the columns are shown, matched by hand where no name is known,
 * and the records arrive under the fields the user chose. Needs a job runner that delivers, like
 * records-import-dialogs.playwright.test.ts.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();

test.describe('matching spreadsheet columns in Settings', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  const table = (name: string) => tenantDb(db, tenant).table(name);

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `Column mapping ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{
        roleName: 'Admin',
        permissions: [
          ...['client', 'contact'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
          { resource: 'import_export', action: 'read' }, { resource: 'import_export', action: 'manage' },
        ],
      }],
    });
  });
  test.afterAll(async () => { await db?.destroy(); });

  async function signIn(page: Page) {
    const session_id = uuidv4();
    await table('sessions').insert({
      tenant, session_id, user_id: tenantData.adminUser.userId, token: session_id, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await setupAuthenticatedSession(page, tenantData, { baseUrl, sessionClaims: { session_id } });
  }

  /** Chooses a file and its record type, and stops at the columns. */
  async function readColumns(page: Page, file: { name: string; mimeType: string; buffer: Buffer }, recordType: string) {
    await page.goto(`${baseUrl}/msp/settings/import-export`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    const input = page.locator('#amp-package-file-input');
    await expect(async () => {
      if (!await input.isVisible()) await page.locator('#amp-upload-package-button').filter({ visible: true }).click();
      await expect(input).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 120_000 });
    await input.setInputFiles(file);
    await page.locator('#amp-spreadsheet-entity').click();
    await page.getByRole('option', { name: recordType, exact: true }).click();
    await page.locator('#amp-upload-next-button').click();
    await expect(page.locator('#amp-spreadsheet-mapping')).toBeVisible({ timeout: 60_000 });
  }

  async function map(page: Page, column: number, field: string) {
    await page.locator(`#amp-spreadsheet-mapping-select-${column}`).click();
    await page.getByRole('option', { name: field, exact: true }).click();
  }

  async function runMigration(page: Page, defaultClient?: string) {
    await page.locator('#amp-upload-submit-button').click();
    if (defaultClient) {
      // A spreadsheet carries the client name, but has no organization package ID.
      // Preflight requires a fallback client before apply resolves the name.
      const picker = page.locator('#amp-config-default-client-select-trigger');
      await picker.click({ timeout: 180_000 });
      await page.getByRole('option').filter({ hasText: defaultClient }).click();
      await expect(picker).toContainText(defaultClient);
    }
    await page.locator('#amp-save-configuration-button').click({ timeout: 180_000 });
    await page.locator('#amp-run-preflight-button').click({ timeout: 60_000 });
    await expect(page.locator('#amp-run-migration-button')).toBeEnabled({ timeout: 180_000 });
    await page.locator('#amp-run-migration-button').click();
  }

  test('a semicolon CSV from Excel, with columns no name says anything about', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await readColumns(page, {
      name: 'kunden.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Spalte A;Spalte B;Betreuer\nMüller & Söhne;https://mueller.example;Jörg\n', 'latin1'),
    }, 'Organizations');
    await expect(page.locator('#amp-spreadsheet-format')).toContainText('Windows');
    await expect(page.locator('#amp-spreadsheet-encoding-assumed')).toBeVisible();
    await expect(page.locator('#amp-spreadsheet-mapping')).toContainText('Müller & Söhne');
    await expect(page.locator('#amp-spreadsheet-mapping-required')).toContainText('Name');
    await expect(page.locator('#amp-upload-submit-button')).toBeDisabled();
    await map(page, 0, 'Name');
    await map(page, 1, 'Website');
    await expect(page.locator('#amp-spreadsheet-mapping-required')).toBeHidden();
    await page.screenshot({ path: test.info().outputPath('csv-mapping.png') });
    await runMigration(page);
    await expect.poll(() => table('clients').where('client_name', 'like', 'M%ller%').select('client_name', 'url'), { timeout: 180_000 })
      .toEqual([{ client_name: 'Müller & Söhne', url: 'https://mueller.example' }]);
    // Not by file name: once converted, the job is named after its package.
    const job = await table('migration_jobs').where({ source_type: 'generic', entity_type: 'organizations' }).first('column_mapping');
    expect(job.column_mapping).toEqual({ 'Spalte A': 'name', 'Spalte B': 'website' });
    await readColumns(page, {
      name: 'kunden-next.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Spalte A;Spalte B;Betreuer\nExample;https://example.invalid;Alex\n'),
    }, 'Organizations');
    await expect(page.getByText('A saved mapping was applied.')).toBeVisible();
    await expect(page.locator('#amp-spreadsheet-mapping-select-0')).toContainText('Name');
    await page.getByRole('button', { name: 'Reset to automatic' }).click();
    await expect(page.locator('#amp-spreadsheet-mapping-select-0')).toContainText('Do not import');
    await expect(page.locator('#amp-upload-submit-button')).toBeDisabled();
  });

  test('a workbook with German column names, one of them matched by hand', async ({ page }) => {
    test.setTimeout(600_000);
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Kontakte').addRows([
      ['Vorname', 'Name', 'E-Mail-Adresse', 'Firma', 'Aufgabengebiet'],
      ['Jürgen', 'Größe', 'juergen@mueller.example', 'Müller & Söhne', 'Einkauf'],
    ]);
    await signIn(page);
    await readColumns(page, {
      name: 'kontakte.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
    }, 'Contacts');
    await expect(page.locator('#amp-spreadsheet-encoding-assumed')).toBeHidden();
    for (const [column, field] of ['First name', 'Last name', 'Email', 'Client name', 'Do not import'].entries()) {
      await expect(page.locator(`#amp-spreadsheet-mapping-select-${column}`)).toContainText(field);
    }
    await map(page, 4, 'Job title');
    await page.screenshot({ path: test.info().outputPath('xlsx-mapping.png') });
    await runMigration(page, 'Müller & Söhne');
    await expect.poll(() => table('contacts').where({ email: 'juergen@mueller.example' }).select('full_name', 'role'), { timeout: 180_000 })
      .toEqual([{ full_name: 'Jürgen Größe', role: 'Einkauf' }]);
  });
});
