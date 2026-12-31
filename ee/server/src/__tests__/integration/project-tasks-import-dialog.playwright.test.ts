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
 * The project tasks import dialog around a background import: a row that fails, a new phase and status, telling the
 * assignees or not, the question before the same file is imported again, closing and coming back, an import that belongs
 * to another project, and stopping. Like records-import-dialogs.playwright.test.ts it needs a job runner that delivers:
 * pg-boss in the Community web process, or Temporal with the built worker in Enterprise.
 *
 * The last case compares the counts of a larger file with the database; RECORDS_IMPORT_ROWS=20000 makes that file big.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();
const LARGE = Number(process.env.RECORDS_IMPORT_ROWS || 2000);

test.use({ launchOptions: { headless: true } });

test.describe('project tasks import dialog', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  let projectStatusId: string;
  const assigneeId = uuidv4();
  const projects = { first: '', second: '' };
  const table = (name: string) => tenantDb(db, tenant).table(name);
  const countOf = async (query: Knex.QueryBuilder) => Number((await query.count('* as n').first() as { n: string }).n);
  const tasksLike = (pattern: string) => table('project_tasks').where('task_name', 'like', pattern);

  async function createProject(name: string, clientId: string, statusId: string): Promise<string> {
    const project_id = uuidv4();
    await table('projects').insert({
      tenant, project_id, project_name: name, client_id: clientId, status: projectStatusId, wbs_code: name, project_number: name, is_inactive: false,
    });
    await table('project_phases').insert({ tenant, phase_id: uuidv4(), project_id, phase_name: 'Planning', status: 'pending', order_number: 1, wbs_code: `${name}.1` });
    await table('project_status_mappings').insert({
      tenant, project_status_mapping_id: uuidv4(), project_id, status_id: statusId, display_order: 1, is_visible: true, is_standard: false,
    });
    return project_id;
  }

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `Import tasks ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{
        roleName: 'Admin',
        permissions: ['project', 'client', 'user', 'document'].flatMap((resource) => ['create', 'read', 'update'].map((action) => ({ resource, action }))),
      }],
    });
    const email = `assignee-${assigneeId.slice(0, 8)}@example.com`;
    await table('users').insert({
      tenant, user_id: assigneeId, username: email, email, first_name: 'Asa', last_name: 'Signee', user_type: 'internal', hashed_password: 'unused',
    });
    const [clientId, statusId] = [uuidv4(), uuidv4()];
    projectStatusId = uuidv4();
    await table('clients').insert({ tenant, client_id: clientId, client_name: 'Import Client', billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
    await table('statuses').insert([
      { tenant, status_id: projectStatusId, name: 'Import active', status_type: 'project', item_type: 'project', order_number: 901, is_closed: false },
      { tenant, status_id: statusId, name: 'Import to do', status_type: 'project_task', item_type: 'project_task', order_number: 901, is_closed: false },
    ]);
    projects.first = await createProject('IMP-1', clientId, statusId);
    projects.second = await createProject('IMP-2', clientId, statusId);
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
  const counts = (page: Page) => page.locator('#project-tasks-import-counts');
  const summary = (page: Page) => page.locator('#project-tasks-import-summary');
  const progress = (page: Page) => page.locator('#project-tasks-import-progress');

  async function open(page: Page, projectId: string) {
    await page.goto(`${baseUrl}/msp/projects/${projectId}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
    // The button is in the server's HTML before it reacts to clicks.
    await expect(async () => {
      await page.locator('#import-phases-tasks-button').filter({ visible: true }).click({ timeout: 5_000 });
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
  }

  /** Chooses a file, takes the suggested mapping, and stops at the preview. */
  async function preview(page: Page, csv: string, name: string) {
    await expect(page.locator('#phase-task-csv-upload')).toBeEnabled({ timeout: 120_000 });
    await page.locator('#phase-task-csv-upload').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#mapping-preview-btn').click();
    await page.locator('#preview-import-btn').waitFor({ timeout: 120_000 });
  }

  /** Waits for the dismissal to be saved too: the next test opens the dialog on what the server says. */
  async function importAnother(page: Page) {
    await page.locator('#project-tasks-import-another-btn').click();
    await expect(page.locator('#phase-task-csv-upload')).toBeVisible();
    await expect.poll(() => countOf(table('migration_jobs').where({ entity_type: 'project_tasks' }).whereNotNull('records_import')
      .whereNull('records_import_dismissed_at'))).toBe(0);
  }

  const notifications = () => countOf(table('internal_notifications').where({ user_id: assigneeId }));

  test('a failing row, a new phase and status, nobody told; then the same file again, telling the assignee', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await open(page, projects.first);
    const csv = `task_name,phase_name,assigned_to,status,task_description\nAlpha,Planning,Asa Signee,Import to do,\nBeta,Build,Asa Signee,Waiting on parts,\n`
      + `Gamma,Planning,,,![gone](/api/documents/view/${uuidv4()})\n`;
    await preview(page, csv, 'tasks.csv');
    await expect(page.locator('#phase-task-import-notify-assignees')).toHaveCount(0); // not the last step yet
    await page.locator('#preview-import-btn').click();
    await page.getByText('Create new status column "Waiting on parts"').click();
    await expect(page.locator('#phase-task-import-notify-assignees')).not.toBeChecked();
    await expect(page.locator('#phase-task-import-notify-help')).toContainText('No emails or notifications are sent');
    await shot(page, 'silent');
    await page.locator('#status-resolution-import-btn').click();
    await expect(progress(page)).toBeVisible();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
    await expect(summary(page).getByText('An image in this description is no longer available')).toBeVisible();
    await expect(page.locator('#phase-task-import-notify-status')).toHaveText('Assignees were not notified');
    await shot(page, 'failed-row');

    // Tasks have nothing to recognise a repeat by, so the dialog asks. Its status and phase exist by now.
    await importAnother(page);
    await preview(page, csv, 'tasks.csv');
    await expect(page.locator('#preview-import-btn')).toBeDisabled();
    await page.locator('#phase-task-import-repeat-confirm').check();
    await expect(page.locator('#phase-task-import-notify-assignees')).not.toBeChecked();
    await page.locator('#phase-task-import-notify-assignees').check();
    await expect(page.locator('#phase-task-import-notify-help')).toContainText('People who will get an email and a notification for each of their tasks: 1. Tasks: 2.');
    await shot(page, 'repeated-file');
    expect(await notifications()).toBe(0);
    await page.locator('#preview-import-btn').click();
    await expect(summary(page)).toBeVisible({ timeout: 180_000 });
    await expect(counts(page)).toHaveText('2 created, 0 updated, 0 already existed, 1 failed');
    await expect(page.locator('#phase-task-import-notify-status')).toHaveText('Assignees are notified as their tasks are created');
    await expect.poll(notifications, { timeout: 60_000 }).toBe(2);
    expect(await countOf(tasksLike('Alpha'))).toBe(2);
    expect(await countOf(table('project_phases').where({ project_id: projects.first }))).toBe(2);
    expect(await countOf(table('statuses').where({ name: 'Waiting on parts' }))).toBe(1);

    await importAnother(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Build').first()).toBeVisible({ timeout: 60_000 }); // the new phase, without a reload
  });

  test('closing does not stop an import, another project says whose it is, and it can be stopped', async ({ page }) => {
    test.setTimeout(600_000);
    await signIn(page);
    await open(page, projects.first);
    await preview(page, `task_name,phase_name\n${Array.from({ length: 1500 }, (_, index) => `Long ${index},Planning`).join('\n')}\n`, 'long.csv');
    await page.locator('#phase-task-import-large-confirm').check();
    await expect(page.locator('#phase-task-import-notify-assignees')).toHaveCount(0); // nobody is assigned
    await page.locator('#preview-import-btn').click();
    await expect(progress(page)).toContainText(/Importing: \d+ of 1500 rows/, { timeout: 180_000 });
    await shot(page, 'running');
    await page.locator('#project-tasks-import-close-btn').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await open(page, projects.second);
    await expect(page.locator('#phase-task-import-other-project')).toContainText('another project', { timeout: 120_000 });
    await expect(page.locator('#phase-task-import-other-project a')).toHaveAttribute('href', `/msp/projects/${projects.first}`);
    await expect(page.locator('#phase-task-csv-upload')).toHaveCount(0);
    await shot(page, 'other-project');

    await open(page, projects.first);
    await expect(progress(page)).toContainText(/of 1500 rows/, { timeout: 120_000 });
    await expect(page.locator('#phase-task-import-other-project')).toHaveCount(0);
    await page.locator('#project-tasks-import-stop-btn').click();
    await expect(summary(page)).toContainText('Import stopped', { timeout: 180_000 });
    await expect(summary(page)).toContainText(/Rows not processed: [1-9]/);
    await shot(page, 'stopped');

    const job = await table('migration_jobs').where({ entity_type: 'project_tasks' }).whereNotNull('records_import').orderBy('created_at', 'desc').first();
    const applied = await table('migration_job_entities').where({ migration_job_id: job.migration_job_id }).first();
    expect(await countOf(tasksLike('Long %'))).toBe(applied.applied_count);
    await importAnother(page);
    await expect(page.locator('#project-tasks-import-previous-btn')).toBeVisible();
  });

  test('a large file ends with the counts of the file', async ({ page }) => {
    test.setTimeout(90 * 60_000);
    await signIn(page);
    // Of every 1,000 rows one uses an image that does not exist.
    const rows = Array.from({ length: LARGE }, (_, index) =>
      `Bulk ${index},Bulk phase ${index % 10},${index % 2 ? 'Asa Signee' : ''},${index % 1000 === 999 ? `![gone](/api/documents/view/${uuidv4()})` : ''}`);
    const special = Math.floor(LARGE / 1000);
    const before = await notifications();
    await open(page, projects.second);
    await preview(page, `task_name,phase_name,assigned_to,task_description\n${rows.join('\n')}\n`, 'large.csv');
    await page.locator('#phase-task-import-large-confirm').check();
    const pressed = Date.now();
    await page.locator('#preview-import-btn').click();
    await expect(page.locator('#project-tasks-import-stop-btn')).toBeVisible({ timeout: 60_000 });
    console.log(`[records import] ${LARGE} task rows: uploaded and started in ${Date.now() - pressed} ms`);
    await expect(summary(page)).toBeVisible({ timeout: 85 * 60_000 });
    console.log(`[records import] ${LARGE} task rows: ended after ${Math.round((Date.now() - pressed) / 1000)} s: ${await counts(page).textContent()}`);
    await shot(page, 'large-file');
    await expect(counts(page)).toHaveText(`${LARGE - special} created, 0 updated, 0 already existed, ${special} failed`);
    expect(await countOf(tasksLike('Bulk %'))).toBe(LARGE - special);
    expect(await countOf(table('project_phases').where({ project_id: projects.second }))).toBe(11);
    expect(await notifications()).toBe(before);
  });
});
