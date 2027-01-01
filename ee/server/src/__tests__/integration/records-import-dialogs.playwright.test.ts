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
 * The Clients and Contacts import dialogs around a background import: start, progress, results, closing and coming
 * back, stopping, and a user without the right to update. One case imports through Settings. Needs a job runner that
 * delivers: pg-boss in the Community web process, or Temporal with the built worker in Enterprise.
 *
 * The last case compares the counts of a larger Clients import with its file; RECORDS_IMPORT_ROWS=20000 makes that file big.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();
const LARGE = Number(process.env.RECORDS_IMPORT_ROWS || 2000);

test.use({ launchOptions: { headless: true } });

const SCREENS = {
  clients: {
    path: '/msp/clients', menu: '#clients-actions-button', file: '#client-csv-upload', preview: '#mapping-preview-btn', start: '#preview-import-btn',
  },
  contacts: {
    path: '/msp/contacts', menu: '#contacts-actions-button', file: 'input[type="file"]', preview: '#preview-import', start: '#import-contacts',
  },
} as const;
type Screen = keyof typeof SCREENS;

test.describe('records import dialogs', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  const table = (name: string) => tenantDb(db, tenant).table(name);

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `Import dialogs ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{
        roleName: 'Admin',
        permissions: [
          ...['client', 'contact'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
          { resource: 'tag', action: 'create' }, { resource: 'tag', action: 'read' }, { resource: 'billing', action: 'update' },
          { resource: 'import_export', action: 'read' }, { resource: 'import_export', action: 'manage' },
        ],
      }],
    });
  });
  test.afterAll(async () => { await db?.destroy(); });

  /** A session the app accepts is one it can find: the cookie names a row in `sessions`. */
  async function signIn(page: Page, user: TenantTestData['adminUser'] = tenantData.adminUser) {
    const session_id = uuidv4();
    await table('sessions').insert({
      tenant, session_id, user_id: user.userId, token: session_id, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await setupAuthenticatedSession(page, { ...tenantData, adminUser: user }, { baseUrl, sessionClaims: { session_id } });
  }

  const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });

  /** While the page streams in, a hidden copy of the list is in the document too. */
  const menu = (page: Page, screen: Screen) => page.locator(SCREENS[screen].menu).filter({ visible: true });

  async function openDialog(page: Page, screen: Screen) {
    const item = page.getByRole('menuitem', { name: 'Upload CSV' });
    // The button is in the server's HTML before it reacts to clicks.
    await expect(async () => {
      if (!await item.isVisible()) await menu(page, screen).click();
      await expect(item).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 120_000 });
    await item.click();
  }

  async function open(page: Page, screen: Screen) {
    await page.goto(`${baseUrl}${SCREENS[screen].path}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    await menu(page, screen).waitFor({ timeout: 120_000 });
    await openDialog(page, screen);
  }

  /** Chooses a file, confirms the mapping and stops at the preview. */
  async function preview(page: Page, screen: Screen, csv: string | Buffer, beforePreview?: () => Promise<void>) {
    const dialog = page.getByRole('dialog').first();
    await expect(dialog.locator(SCREENS[screen].file)).toBeEnabled({ timeout: 60_000 });
    await dialog.locator(SCREENS[screen].file).setInputFiles({ name: `${screen}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await beforePreview?.();
    await page.locator(SCREENS[screen].preview).click();
    await page.locator(SCREENS[screen].start).waitFor({ timeout: 120_000 });
  }

  /** Waits for the dismissal to be saved too: the next test opens the dialog on what the server says. */
  async function importAnother(page: Page, screen: Screen) {
    await page.locator(`#${screen}-import-another-btn`).click();
    await expect(page.locator(SCREENS[screen].file)).toBeVisible();
    await expect.poll(async () => Number((await table('migration_jobs').where({ entity_type: screen }).whereNotNull('records_import')
      .whereNull('records_import_dismissed_at').count('* as n').first() as { n: string }).n)).toBe(0);
  }

  const counts = (page: Page, screen: Screen) => page.locator(`#${screen}-import-counts`);
  const summary = (page: Page, screen: Screen) => page.locator(`#${screen}-import-summary`);

  for (const screen of ['clients', 'contacts'] as const) {
    const csv = (rows: Array<[name: string, value: string]>) => (screen === 'clients'
      ? `client_name,notes,country\n${rows.map(([name, value]) => `${name},${value},${value === 'bad' ? 'Narnia' : ''}`).join('\n')}\n`
      : `full_name,email,phone_number\n${rows.map(([name, value]) => `${name},${name.replaceAll(' ', '.').toLowerCase()}@x.example,${value === 'bad' ? '1.23457E+11' : ''}`).join('\n')}\n`);

    test(`${screen}: a small file, bad rows, and existing records with and without update`, async ({ page }) => {
      test.setTimeout(600_000);
      await signIn(page);
      await open(page, screen);
      await preview(page, screen, csv([['Alpha One', 'a'], ['Beta Two', 'b'], ['Gamma Three', 'bad']]));
      await page.locator(SCREENS[screen].start).click();
      await expect(page.locator(`#${screen}-import-progress`)).toBeVisible();
      await expect(summary(page, screen)).toBeVisible({ timeout: 180_000 });
      await expect(counts(page, screen)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
      await expect(summary(page, screen).getByText(screen === 'clients' ? 'Unknown country: Narnia' : /Please enter a valid phone number/)).toBeVisible();
      await shot(page, `${screen}-bad-row`);

      // The same names again, in other capitals: left alone, and then updated.
      await importAnother(page, screen);
      await preview(page, screen, csv([['ALPHA ONE', 'changed']]));
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.locator(SCREENS[screen].start).click();
      await expect(summary(page, screen)).toBeVisible({ timeout: 180_000 });
      await expect(counts(page, screen)).toHaveText('0 created, 0 updated, 1 already existed, 0 failed');

      await importAnother(page, screen);
      await preview(page, screen, csv([['ALPHA ONE', 'changed']]));
      await page.getByRole('button', { name: 'Update', exact: true }).click();
      await page.locator(SCREENS[screen].start).click();
      await expect(summary(page, screen)).toBeVisible({ timeout: 180_000 });
      await expect(counts(page, screen)).toHaveText('0 created, 1 updated, 0 already existed, 0 failed');
      if (screen === 'clients') {
        expect(await table('clients').whereRaw('lower(client_name) = ?', ['alpha one']).pluck('notes')).toEqual(['changed']);
      }
      await importAnother(page, screen);
    });

    test(`${screen}: closing and leaving do not stop an import, coming back shows it, and it can be stopped`, async ({ page }) => {
      test.setTimeout(600_000);
      await signIn(page);
      await open(page, screen);
      await preview(page, screen, csv(Array.from({ length: 1500 }, (_, index) => [`Long ${index}`, 'n'])));
      await page.locator(SCREENS[screen].start).click();
      await expect(page.locator(`#${screen}-import-progress`)).toContainText(/Importing: \d+ of 1500 rows/, { timeout: 180_000 });
      await shot(page, `${screen}-running`);
      await page.locator(`#${screen}-import-close-btn`).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await openDialog(page, screen);
      await expect(page.locator(`#${screen}-import-progress`)).toContainText(/of 1500 rows/);

      await open(page, screen); // a new page load
      await expect(page.locator(`#${screen}-import-progress`)).toContainText(/of 1500 rows/);
      await page.locator(`#${screen}-import-stop-btn`).click();
      await expect(summary(page, screen)).toContainText('Import stopped', { timeout: 180_000 });
      await expect(summary(page, screen)).toContainText(/Rows not processed: [1-9]/);
      await shot(page, `${screen}-stopped`);

      const job = await table('migration_jobs').where({ entity_type: screen }).whereNotNull('records_import').orderBy('created_at', 'desc').first();
      const progress = await table('migration_job_entities').where({ migration_job_id: job.migration_job_id }).first();
      const saved = screen === 'clients'
        ? table('clients').where('client_name', 'like', 'Long %') : table('contacts').where('full_name', 'like', 'Long %');
      expect(Number((await saved.count('* as n').first() as { n: string }).n)).toBe(progress.applied_count);
      await importAnother(page, screen);
      await expect(page.locator(`#${screen}-import-previous-btn`)).toBeVisible();
    });
  }

  test('files that Excel saves in Europe: semicolons, Windows-1252 text and a row that is too short', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    for (const [screen, text, name] of [
      ['clients', 'client_name;notes\nGrün & Söhne;Büro\nZu kurz\n', 'Grün & Söhne'],
      ['contacts', 'full_name;email;notes\nJörg Weiß;joerg@x.example;Büro\nZu kurz\n', 'Jörg Weiß'],
    ] as const) {
      await open(page, screen);
      // The mapping step already names the row that will be left out.
      await preview(page, screen, Buffer.from(text, 'latin1'), async () => {
        await expect(page.locator(`#${screen}-import-csv-uneven-rows`)).toContainText('Row 3 has the wrong number of columns: 1 instead of');
        await shot(page, `${screen}-windows-1252`);
        if (screen !== 'clients') return;
        // A wrong encoding is refused and says so. Going back to the one in use takes the message away.
        const encoding = page.locator('#clients-import-csv-encoding');
        await encoding.click();
        await page.getByRole('option', { name: 'UTF-8', exact: true }).click();
        await expect(page.locator('#clients-import-csv-format-error')).toContainText('The text encoding of this file could not be read');
        await expect(encoding).toContainText('Windows-1252');
        await encoding.click();
        await page.getByRole('option', { name: 'Windows-1252' }).click();
        await expect(page.locator('#clients-import-csv-format-error')).toHaveCount(0);
        await expect(page.locator('#clients-import-csv-sample')).toContainText('Grün & Söhne');
      });
      // Clients starts with a bad row in the file only when the user allows leaving it out; Contacts always leaves it out.
      if (screen === 'clients') {
        await expect(page.locator(SCREENS.clients.start)).toBeDisabled();
        await page.getByRole('dialog').first().getByRole('switch').nth(1).click();
      }
      await page.locator(SCREENS[screen].start).click();
      await expect(summary(page, screen)).toBeVisible({ timeout: 180_000 });
      await expect(counts(page, screen)).toHaveText('1 created, 0 updated, 0 already existed, 0 failed');
      expect(await table(screen).where({ notes: 'Büro' }).pluck(screen === 'clients' ? 'client_name' : 'full_name')).toEqual([name]);
      await importAnother(page, screen);
    }
  });

  // Settings stops at a row with the wrong number of columns, so this file has none.
  test('the same kind of clients file through Settings > Import/Export', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await page.goto(`${baseUrl}/msp/settings/import-export`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    const file = page.locator('#amp-package-file-input');
    await expect(async () => {
      if (!await file.isVisible()) await page.locator('#amp-upload-package-button').filter({ visible: true }).click();
      await expect(file).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 120_000 });
    await file.setInputFiles({ name: 'clients.csv', mimeType: 'text/csv', buffer: Buffer.from('client_name;notes\nMüller & Söhne;Büro\n', 'latin1') });
    await page.locator('#amp-spreadsheet-entity').click();
    await page.getByRole('option', { name: 'Organizations', exact: true }).click();
    await page.locator('#amp-upload-next-button').click();
    await page.locator('#amp-upload-submit-button').click();

    await expect(page.getByTestId('amp-job-conversion-notes')).toContainText(
      'text encoding Windows-1252, column separator ;', { timeout: 180_000 });
    await shot(page, 'settings-windows-1252');
    await page.locator('#amp-save-configuration-button').click();
    await page.locator('#amp-run-preflight-button').click({ timeout: 60_000 });
    await expect(page.locator('#amp-run-migration-button')).toBeEnabled({ timeout: 180_000 });
    await page.locator('#amp-run-migration-button').click();
    await expect.poll(() => table('clients').where('client_name', 'like', 'M%ller%').pluck('client_name'), { timeout: 180_000 })
      .toEqual(['Müller & Söhne']);
  });

  test('a user without the right to update is refused in both dialogs, and sees nobody else\'s import', async ({ page }) => {
    test.setTimeout(600_000);
    const userId = uuidv4();
    const email = `creator-${userId.slice(0, 8)}@example.com`;
    const roleId = uuidv4();
    await table('users').insert({
      tenant, user_id: userId, username: email, email, first_name: 'Cree', last_name: 'Ator', user_type: 'internal', hashed_password: 'unused',
    });
    await table('roles').insert({ tenant, role_id: roleId, role_name: `Import creator ${userId.slice(0, 8)}`, msp: true, client: false });
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    for (const resource of ['client', 'contact']) {
      for (const action of ['create', 'read']) {
        const { permission_id } = await table('permissions').where({ resource, action, msp: true }).first('permission_id');
        await table('role_permissions').insert({ tenant, role_id: roleId, permission_id });
      }
    }
    await signIn(page, { ...tenantData.adminUser, userId, email, firstName: 'Cree', lastName: 'Ator' });

    for (const [screen, csv] of [
      ['clients', 'client_name,notes\nAlpha One,taken over\n'],
      ['contacts', 'full_name,email,notes\nAlpha One,alpha.one@x.example,taken over\n'],
    ] as const) {
      await open(page, screen);
      await expect(page.locator(SCREENS[screen].file)).toBeVisible();
      await expect(page.locator(`#${screen}-import-previous-btn`)).toHaveCount(0);
      await preview(page, screen, csv);
      await page.getByRole('button', { name: 'Update', exact: true }).click();
      await page.locator(SCREENS[screen].start).click();
      await expect(page.getByText('You do not have permission to import these records.')).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(SCREENS[screen].start)).toBeVisible();
      await shot(page, `restricted-update-${screen}`);
      expect(await table(screen).where({ notes: 'taken over' })).toEqual([]);
    }
  });

  test('a large Clients file ends with the counts of the file', async ({ page }) => {
    test.setTimeout(45 * 60_000);
    await signIn(page);
    // Of every 1,000 rows one repeats a name in other capitals and one names a country that does not exist.
    const rows = Array.from({ length: LARGE }, (_, index) => {
      if (index % 1000 === 998) return `BULK ${index - 1},Springfield,`;
      if (index % 1000 === 999) return `Bulk ${index},Springfield,Narnia`;
      return `Bulk ${index},Springfield,`;
    });
    const special = Math.floor(LARGE / 1000);
    await open(page, 'clients');
    await preview(page, 'clients', `client_name,city,country\n${rows.join('\n')}\n`);
    const pressed = Date.now();
    await page.locator(SCREENS.clients.start).click();
    await expect(page.locator('#clients-import-stop-btn')).toBeVisible({ timeout: 60_000 });
    console.log(`[records import] ${LARGE} rows: uploaded and started in ${Date.now() - pressed} ms`);
    await expect(summary(page, 'clients')).toBeVisible({ timeout: 40 * 60_000 });
    console.log(`[records import] ${LARGE} rows: ended after ${Math.round((Date.now() - pressed) / 1000)} s: ${await counts(page, 'clients').textContent()}`);
    await shot(page, 'large-file');
    const created = LARGE - 2 * special;
    await expect(counts(page, 'clients')).toHaveText(`${created} created, 0 updated, ${special} already existed, ${special} failed`);
    const bulk = () => table('clients').where('client_name', 'like', 'Bulk %');
    expect(Number((await bulk().count('* as n').first() as { n: string }).n)).toBe(created);
    expect(Number((await bulk().countDistinct('client_name as n').first() as { n: string }).n)).toBe(created);
  });
});
