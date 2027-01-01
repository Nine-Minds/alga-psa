import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { parseCSV } from '@alga-psa/core/lib/csvParser';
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
 * Every list with a background export: start it, leave the page, come back, download the file and compare its rows
 * with the database. It needs a job runner that delivers: pg-boss in the Community web process, or Temporal with the
 * built worker in Enterprise.
 */
applyPlaywrightAuthEnvDefaults();
const baseUrl = resolvePlaywrightBaseUrl();

test.use({ launchOptions: { headless: true } });

test.describe('list exports', () => {
  test.describe.configure({ mode: 'serial' });
  let db: Knex;
  let tenantData: TenantTestData;
  let tenant: string;
  let customer: string;
  const [projectId, otherProjectId] = [uuidv4(), uuidv4()];
  const table = (name: string) => tenantDb(db, tenant).table(name);

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    db = createTestDbConnection();
    tenantData = await createTestTenant(db, { companyName: `List exports ${uuidv4().slice(0, 8)}` });
    tenant = tenantData.tenant.tenantId;
    await prepareTenantForPlaywright(db, tenant, {
      completeOnboarding: true,
      permissions: [{ roleName: 'Admin', permissions: ['client', 'contact', 'ticket', 'project', 'project_task', 'import_export'].map((resource) => ({ resource, action: 'read' })) }],
    });
    const { userId } = tenantData.adminUser;
    const [clientId, boardId, openId, priorityId, projectStatusId, taskStatusId, mappingId, phaseId] = Array.from({ length: 8 }, () => uuidv4());
    await table('clients').insert([
      { tenant, client_id: clientId, client_name: 'Acme, "Ltd"', billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false },
      { tenant, client_id: uuidv4(), client_name: 'Globex', billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false },
    ]);
    await table('contacts').insert(['Ada', 'Bea', 'Cyd'].map((full_name) => (
      { tenant, contact_name_id: uuidv4(), full_name, client_id: clientId, email: `${full_name}-${clientId.slice(0, 8)}@example.com`.toLowerCase(), is_inactive: false })));

    await table('boards').insert({ tenant, board_id: boardId, board_name: 'Export board', is_inactive: false });
    await table('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'Export priority', item_type: 'ticket', color: '#EF4444', order_number: 901, created_by: userId });
    await table('statuses').insert([
      { tenant, status_id: openId, board_id: boardId, name: 'Export open', status_type: 'ticket', order_number: 901, is_closed: false, is_default: true },
      { tenant, status_id: projectStatusId, name: 'Export active', status_type: 'project', item_type: 'project', order_number: 901, is_closed: false },
      { tenant, status_id: taskStatusId, name: 'Export to do', status_type: 'project_task', item_type: 'project_task', order_number: 901, is_closed: false },
    ]);
    await table('tickets').insert([1, 2, 3].map((n) => ({
      tenant, ticket_id: uuidv4(), ticket_number: `EXP-${n}`, title: `Export ticket ${n}`, client_id: clientId, board_id: boardId,
      status_id: openId, priority_id: priorityId, entered_by: userId, entered_at: new Date(Date.UTC(2026, 0, n)), is_closed: false,
    })));

    await table('projects').insert(([[projectId, 'Export project', 'EXP'], [otherProjectId, 'Other project', 'OTH']] as const).map(([project_id, project_name, code]) => ({
      tenant, project_id, project_name, client_id: clientId, status: projectStatusId, wbs_code: code, project_number: code, is_inactive: false,
    })));
    await table('project_phases').insert({ tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Planning', status: 'pending', order_number: 1, wbs_code: 'EXP.1' });
    await table('project_status_mappings').insert({
      tenant, project_status_mapping_id: mappingId, project_id: projectId, status_id: taskStatusId, display_order: 1, is_visible: true, is_standard: false,
    });
    await table('project_tasks').insert([1, 2].map((n) => ({
      tenant, task_id: uuidv4(), phase_id: phaseId, task_name: `Export task ${n}`, wbs_code: `EXP.1.${n}`, project_status_mapping_id: mappingId,
    })));

    customer = await shareCustomerWorkspace(clientId, boardId);
  });
  test.afterAll(async () => { await db?.destroy(); });

  /** A co-managed workspace that shares one board, with two tickets, with the tenant of this test. */
  async function shareCustomerWorkspace(sponsorClientId: string, escalationBoardId: string): Promise<string> {
    const shared = await createTestTenant(db, { companyName: `Shared ${uuidv4().slice(0, 8)}` });
    const owner = shared.tenant.tenantId;
    const theirs = (name: string) => tenantDb(db, owner).table(name);
    const [relationship_id, board_id, status_id, priority_id, client_id] = Array.from({ length: 5 }, () => uuidv4());
    await theirs('tenants').update({ product_code: 'co_managed' });
    await theirs('clients').insert({ tenant: owner, client_id, client_name: 'Home', billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
    await theirs('boards').insert({ tenant: owner, board_id, board_name: 'Shared', is_inactive: false });
    await theirs('statuses').insert({ tenant: owner, status_id, board_id, name: 'Shared open', status_type: 'ticket', order_number: 901, is_closed: false });
    await theirs('priorities').insert({ tenant: owner, priority_id, priority_name: 'Shared normal', item_type: 'ticket', color: '#EF4444', order_number: 901 });
    await theirs('co_management_relationships').insert({
      tenant: owner, relationship_id, sponsor_tenant: tenant, sponsor_client_id: sponsorClientId, state: 'active',
      visibility_mode: 'board_scope', escalation_board_id: escalationBoardId, accepted_by: shared.adminUser.userId, accepted_at: new Date(),
    });
    await theirs('co_management_board_scopes').insert({ tenant: owner, relationship_id, board_id, can_collaborate: true });
    await table('co_management_staff_assignments').insert({
      tenant, customer_tenant: owner, relationship_id, principal_type: 'user', principal_id: tenantData.adminUser.userId, relationship_role: 'technician',
    });
    await theirs('tickets').insert([1, 2].map((n) => ({
      tenant: owner, ticket_id: uuidv4(), ticket_number: `SHR-${n}`, title: `Shared ticket ${n}`, client_id, board_id, status_id, priority_id,
      entered_by: shared.adminUser.userId, entered_at: new Date(), updated_at: new Date(), is_closed: false,
    })));
    return owner;
  }

  /** A session the app accepts is one it can find: the cookie names a row in `sessions`. */
  test.beforeEach(async ({ page }) => {
    test.setTimeout(600_000);
    const session_id = uuidv4();
    await table('sessions').insert({
      tenant, session_id, user_id: tenantData.adminUser.userId, token: session_id, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await setupAuthenticatedSession(page, tenantData, { baseUrl, sessionClaims: { session_id } });
  });

  const visible = (page: Page, id: string) => page.locator(`#${id}`).filter({ visible: true });
  const goto = (page: Page, path: string) => page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });

  /** Opens a menu and chooses an item. The button is in the server's HTML before it reacts to clicks. */
  async function choose(page: Page, menu: string, item: string) {
    await expect(async () => {
      if (!await visible(page, item).isVisible()) await visible(page, menu).click({ timeout: 5_000 });
      await visible(page, item).click({ timeout: 5_000 });
    }).toPass({ timeout: 180_000 });
  }

  /** After the start: leaves for another page, comes back, and returns the downloaded rows by column name. */
  async function leaveReturnAndDownload(page: Page, path: string, idPrefix: string): Promise<Array<Record<string, string>>> {
    await expect(visible(page, `${idPrefix}-export-status`)).toBeVisible({ timeout: 60_000 });
    // An open menu would block the buttons of the notice.
    await expect(page.getByRole('menu')).toHaveCount(0);
    await goto(page, '/msp/profile');
    await goto(page, path);
    await expect(visible(page, `${idPrefix}-export-status`)).toHaveAttribute('data-state', 'completed', { timeout: 180_000 });
    await page.screenshot({ path: test.info().outputPath(`${idPrefix}.png`) });
    const download = page.waitForEvent('download', { timeout: 120_000 });
    await visible(page, `${idPrefix}-export-download`).click();
    const text = await readFile(await (await download).path(), 'utf8');
    const [headers, ...lines] = parseCSV(text.replace(/^\uFEFF/, ''), { delimiter: ',' }) as string[][];
    return lines.map((line) => Object.fromEntries(headers.map((header, index) => [header, line[index]])));
  }

  const sorted = (values: Array<string | undefined>) => [...values].sort();

  test('clients: nothing ticked exports what the filters show, after saying how many', async ({ page }) => {
    const names: string[] = await table('clients').where({ is_inactive: false }).pluck('client_name');
    await goto(page, '/msp/clients');
    await choose(page, 'clients-actions-button', 'clients-actions-download-csv');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(`all ${names.length} clients`);
    await dialog.getByRole('button', { name: 'Export', exact: true }).click();
    const rows = await leaveReturnAndDownload(page, '/msp/clients', 'clients');
    expect(sorted(rows.map((row) => row.client_name))).toEqual(sorted(names));
  });

  test('contacts', async ({ page }) => {
    await goto(page, '/msp/contacts');
    await choose(page, 'contacts-actions-button', 'contacts-actions-download-csv');
    const rows = await leaveReturnAndDownload(page, '/msp/contacts', 'contacts');
    expect(sorted(rows.map((row) => row.full_name))).toEqual(sorted(await table('contacts').where({ is_inactive: false }).pluck('full_name')));
  });

  test('tickets: the ticked ones', async ({ page }) => {
    await goto(page, '/msp/tickets');
    await expect(async () => {
      await visible(page, 'ticketing-dashboard-select-all').check({ timeout: 5_000 });
      await expect(visible(page, 'ticketing-dashboard-select-all')).toBeChecked({ timeout: 2_000 });
    }).toPass({ timeout: 180_000 });
    await choose(page, 'ticketing-dashboard-share-actions', 'ticketing-dashboard-share-export');
    await page.locator('#export-tickets-btn').click({ timeout: 180_000 });
    const rows = await leaveReturnAndDownload(page, '/msp/tickets', 'tickets');
    expect(sorted(rows.map((row) => row['Ticket Number']))).toEqual(sorted(await table('tickets').pluck('ticket_number')));
  });

  test('project tasks', async ({ page }) => {
    const path = `/msp/projects/${projectId}`;
    await goto(page, path);
    await choose(page, 'project-actions-more', 'export-tasks-button-menu-item');
    await page.locator('#export-tasks-btn').click({ timeout: 60_000 });
    const rows = await leaveReturnAndDownload(page, path, 'project-tasks');
    expect(sorted(rows.map((row) => row['Task Name']))).toEqual(['Export task 1', 'Export task 2']);
    await expect(visible(page, 'project-tasks-export-status')).toContainText('EXP-Export-project');

    // Another project does not offer this file as its own.
    await goto(page, `/msp/projects/${otherProjectId}`);
    await expect(page.getByRole('heading', { name: 'Other project' })).toBeVisible({ timeout: 180_000 });
    await expect(visible(page, 'project-actions-more')).toBeVisible();
    await page.waitForTimeout(3_000);
    await expect(visible(page, 'project-tasks-export-status')).toHaveCount(0);
  });

  test('customer tickets, and every export on the Exports screen', async ({ page }) => {
    const path = '/msp/tickets/customer?queueView=oversight';
    await goto(page, path);
    await choose(page, 'customer-tickets-share', 'customer-tickets-export');
    const rows = await leaveReturnAndDownload(page, path, 'customer-tickets');
    expect(sorted(rows.map((row) => row.ticket_number))).toEqual(sorted(await tenantDb(db, customer).table('tickets').pluck('ticket_number')));

    const exports = await table('tenant_export_jobs').whereNotNull('export_kind').select('export_kind', 'state');
    expect(sorted(exports.map((row) => `${row.export_kind} ${row.state}`))).toEqual(
      ['clients', 'co_managed_tickets', 'contacts', 'project_tasks', 'tickets'].map((source) => `${source} completed`));
    await goto(page, '/msp/settings/import-export?view=exports');
    for (const label of ['Clients list', 'Contacts list', 'Tickets list', 'Project tasks – Export project', 'Co-managed tickets']) {
      await expect(page.getByRole('row').filter({ hasText: label }).filter({ visible: true })).toHaveCount(1, { timeout: 120_000 });
    }
  });
});
