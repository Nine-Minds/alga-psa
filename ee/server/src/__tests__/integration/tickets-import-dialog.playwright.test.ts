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
 * The Tickets import dialog around a background import: bad rows, new statuses and who may create them, closing and
 * coming back, stopping, and the question before the same file is imported again. Like
 * records-import-dialogs.playwright.test.ts it needs a job runner that delivers: pg-boss in the Community web process,
 * or Temporal with the built worker in Enterprise.
 *
 * The last case compares the counts of a larger file with the database; RECORDS_IMPORT_ROWS=20000 makes that file big.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();
const LARGE = Number(process.env.RECORDS_IMPORT_ROWS || 2000);

test.use({ launchOptions: { headless: true } });

test.describe('tickets import dialog', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  const table = (name: string) => tenantDb(db, tenant).table(name);
  const countOf = async (query: Knex.QueryBuilder) => Number((await query.count('* as n').first() as { n: string }).n);

  const SETTINGS = [{ resource: 'ticket_settings', action: 'update' }, { resource: 'priority', action: 'create' }];
  const TICKETS = [
    { resource: 'ticket', action: 'create' }, { resource: 'ticket', action: 'read' }, { resource: 'client', action: 'read' },
    { resource: 'contact', action: 'read' }, { resource: 'user', action: 'read' },
  ];

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `Import tickets ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{ roleName: 'Admin', permissions: [...TICKETS, ...SETTINGS] }],
    });
    const created_by = tenantData.adminUser.userId;
    const board_id = uuidv4();
    await table('boards').update({ is_default: false });
    await table('boards').insert({ tenant, board_id, board_name: 'Import board', is_default: true });
    await table('statuses').insert({
      tenant, status_id: uuidv4(), board_id, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false, created_by,
    });
    if (!await table('priorities').where({ item_type: 'ticket' }).first()) {
      await table('priorities').insert({ tenant, priority_id: uuidv4(), priority_name: 'Normal', item_type: 'ticket', order_number: 1, color: '#808080', created_by });
    }
    await table('clients').insert({ tenant, client_id: uuidv4(), client_name: 'Import Client', billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
    await table('teams').insert({ tenant, team_id: uuidv4(), team_name: 'No Lead', manager_id: null });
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
  const open = (page: Page) => page.goto(`${baseUrl}/msp/tickets/import`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  const counts = (page: Page) => page.locator('#tickets-import-counts');
  const summary = (page: Page) => page.locator('#tickets-import-summary');

  /** Chooses a file, takes the default board and mapping, and stops at the preview. */
  async function preview(page: Page, csv: string, name = 'tickets.csv') {
    await expect(page.locator('#ticket-csv-upload')).toBeEnabled({ timeout: 120_000 });
    await page.locator('#ticket-csv-upload').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#board-next-btn').click();
    await page.locator('#mapping-preview-btn').click();
    await page.locator('#preview-next-btn').waitFor({ timeout: 120_000 });
  }

  /** Waits for the dismissal to be saved too: the next test opens the dialog on what the server says. */
  async function importAnother(page: Page) {
    await page.locator('#tickets-import-another-btn').click();
    await expect(page.locator('#ticket-csv-upload')).toBeVisible();
    await expect.poll(() => countOf(table('migration_jobs').where({ entity_type: 'tickets' }).whereNotNull('records_import')
      .whereNull('records_import_dismissed_at'))).toBe(0);
  }

  test('a small file, a bad row, a new status, and the same file again', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await open(page);
    const csv = 'title,client,status,assigned_team\nAlpha,Import Client,Open,\nBeta,Import Client,Waiting on parts,\nGamma,Import Client,Open,No Lead\n';
    await preview(page, csv);
    await page.locator('#preview-next-btn').click();
    await expect(page.getByText('"Waiting on parts"')).toBeVisible();
    await shot(page, 'resolve');
    await page.locator('#resolve-import-btn').click();
    await expect(page.locator('#tickets-import-progress')).toBeVisible();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
    await expect(summary(page).getByText('Team "No Lead" has no team lead')).toBeVisible();
    await shot(page, 'bad-row');
    expect(await countOf(table('statuses').where({ name: 'Waiting on parts' }))).toBe(1);

    // Tickets have nothing to recognise a repeat by, so the dialog asks.
    await importAnother(page);
    await preview(page, csv);
    await expect(page.locator('#preview-next-btn')).toBeDisabled();
    await shot(page, 'repeated-file');
    await page.locator('#ticket-import-repeat-confirm').check();
    await page.locator('#preview-next-btn').click();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
    expect(await countOf(table('tickets').where({ title: 'Alpha' }))).toBe(2);
    expect(await countOf(table('statuses').where({ name: 'Waiting on parts' }))).toBe(1);
    await importAnother(page);
  });

  test('closing and leaving do not stop an import, coming back shows it, and it can be stopped', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await open(page);
    await preview(page, `title,client\n${Array.from({ length: 1500 }, (_, index) => `Long ${index},Import Client`).join('\n')}\n`, 'long.csv');
    await page.getByRole('checkbox').check(); // the large import
    await page.locator('#preview-next-btn').click();
    await expect(page.locator('#tickets-import-progress')).toContainText(/Importing: \d+ of 1500 rows/, { timeout: 180_000 });
    await shot(page, 'running');
    await page.locator('#tickets-import-close-btn').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await open(page);
    await expect(page.locator('#tickets-import-progress')).toContainText(/of 1500 rows/, { timeout: 120_000 });
    await page.locator('#tickets-import-stop-btn').click();
    await expect(summary(page)).toContainText('Import stopped', { timeout: 180_000 });
    await expect(summary(page)).toContainText(/Rows not processed: [1-9]/);
    await shot(page, 'stopped');

    const job = await table('migration_jobs').where({ entity_type: 'tickets' }).whereNotNull('records_import').orderBy('created_at', 'desc').first();
    const progress = await table('migration_job_entities').where({ migration_job_id: job.migration_job_id }).first();
    expect(await countOf(table('tickets').where('title', 'like', 'Long %'))).toBe(progress.applied_count);
    await importAnother(page);
    await expect(page.locator('#tickets-import-previous-btn')).toBeVisible();
  });

  test('a user who may not change ticket settings is offered no new statuses', async ({ page }) => {
    test.setTimeout(600_000);
    const [userId, roleId] = [uuidv4(), uuidv4()];
    const email = `creator-${userId.slice(0, 8)}@example.com`;
    await table('users').insert({
      tenant, user_id: userId, username: email, email, first_name: 'Cree', last_name: 'Ator', user_type: 'internal', hashed_password: 'unused',
    });
    await table('roles').insert({ tenant, role_id: roleId, role_name: `Ticket creator ${userId.slice(0, 8)}`, msp: true, client: false });
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    for (const { resource, action } of TICKETS) {
      const { permission_id } = await table('permissions').where({ resource, action, msp: true }).first('permission_id');
      await table('role_permissions').insert({ tenant, role_id: roleId, permission_id });
    }
    await signIn(page, { ...tenantData.adminUser, userId, email, firstName: 'Cree', lastName: 'Ator' });
    await open(page);
    await expect(page.locator('#tickets-import-previous-btn')).toHaveCount(0); // nobody else's import
    await preview(page, 'title,client,status\nRestricted,Import Client,Brand new\n');
    await page.locator('#preview-next-btn').click();
    await expect(page.getByText('No permission to create')).toBeVisible();
    await expect(page.getByText('Create new')).toHaveCount(0);
    await shot(page, 'restricted');
    await page.locator('#resolve-import-btn').click();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('1 created, 0 updated, 0 already existed, 0 failed');
    expect(await countOf(table('statuses').where({ name: 'Brand new' }))).toBe(0);
  });

  test('a large file ends with the counts of the file', async ({ page }) => {
    test.setTimeout(45 * 60_000);
    await signIn(page);
    // Of every 1,000 rows one belongs to a client the user skips and one names a team without a lead.
    const rows = Array.from({ length: LARGE }, (_, index) =>
      `Bulk ${index},${index % 1000 === 998 ? 'Nobody' : 'Import Client'},${index % 1000 === 999 ? 'No Lead' : ''}`);
    const special = Math.floor(LARGE / 1000);
    await open(page);
    await preview(page, `title,client,assigned_team\n${rows.join('\n')}\n`, 'large.csv');
    await page.locator('#preview-next-btn').click();
    await page.getByText(/^Skip \(\d+ tickets? dropped\)$/).click();
    await page.getByRole('checkbox').check(); // the large import
    const pressed = Date.now();
    await page.locator('#resolve-import-btn').click();
    await expect(page.locator('#tickets-import-stop-btn')).toBeVisible({ timeout: 60_000 });
    console.log(`[records import] ${LARGE} ticket rows: uploaded and started in ${Date.now() - pressed} ms`);
    await expect(summary(page)).toBeVisible({ timeout: 40 * 60_000 });
    console.log(`[records import] ${LARGE} ticket rows: ended after ${Math.round((Date.now() - pressed) / 1000)} s: ${await counts(page).textContent()}`);
    await shot(page, 'large-file');
    const created = LARGE - 2 * special;
    await expect(counts(page)).toHaveText(`${created} created, 0 updated, 0 already existed, ${special} failed`);
    expect(await countOf(table('tickets').where('title', 'like', 'Bulk %'))).toBe(created);
  });
});
