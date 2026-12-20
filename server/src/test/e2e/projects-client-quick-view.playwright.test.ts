import { test, expect, type Page, type Response } from '@playwright/test';
import knex, { type Knex } from 'knex';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setupAuthSession } from './helpers/testSetup';
import { createQuickViewFixtureNames, setupQuickViewIdentities, type QuickViewScenario } from './helpers/projectQuickViewIdentities';

// Opt in against an owned development tenant. Fixtures touch only this ID namespace.
const tenant = process.env.PROJECT_SECURITY_TENANT;
const baseURL = process.env.BASE_URL || 'http://localhost:3859';
const ids = new Map<number, string>();
const id = (n: number) => {
  const value = ids.get(n) ?? randomUUID();
  ids.set(n, value);
  return value;
};
const clientNames = createQuickViewFixtureNames();
const fixtureName = clientNames.runName;
const scenarios: Record<number, QuickViewScenario> = { 101: 'authorized', 102: 'readonly', 103: 'redacted', 104: 'noclient' };
let fixture: Awaited<ReturnType<typeof setupQuickViewIdentities>> | undefined;
const evidenceDir = process.env.PROJECT_SECURITY_EVIDENCE_DIR;
const canaries = ['PRIVATE-CLIENT-NOTES-3048', 'PRIVATE-TAX-3048', 'private3048@example.test', 'PRIVATE-ADDRESS-3048', 'PRIVATE-PROJECT-3048'];
let db: Knex;
const records = (table: string) => db(table).where({ tenant });

// This is an opt-in owned-tenant replay rather than a CI skip: when no tenant
// is supplied, do not register environment-specific browser cases at all.
if (tenant) test.describe('Projects client quick view with real authorization and persistence', () => {
  test.describe.configure({ mode: 'serial', timeout: 240_000 });
  test.beforeAll(async () => {
    db = knex({ client: 'pg', connection: { host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
      user: process.env.DB_USER_ADMIN || process.env.DB_USER_SERVER, password: process.env.DB_PASSWORD_ADMIN || process.env.DB_PASSWORD_SERVER,
      database: process.env.DB_NAME_SERVER }, pool: { min: 0, max: 3 } });
    fixture = await setupQuickViewIdentities(db, tenant, async (trx, identities) => {
      const status = await trx('statuses').where({ tenant, status_type: 'project', is_closed: false }).first('status_id');
      if (!status) throw new Error('The test tenant needs an open project status');
      await trx('priorities').insert({ tenant, priority_id: id(33), priority_name: `${fixtureName} Normal`, item_type: 'ticket', order_number: 1 });
      await trx('boards').insert({ tenant, board_id: id(31), board_name: `${fixtureName} Support`, priority_type: 'custom', default_priority_id: id(33), is_inactive: false });
      await trx('statuses').insert({ tenant, status_id: id(32), name: 'QuickView3048 New', status_type: 'ticket', board_id: id(31), order_number: 1, is_default: true, is_closed: false });
      for (const n of [1, 2]) {
        await trx('clients').insert({ tenant, client_id: id(n), client_name: n === 1 ? clientNames.allowedClient : clientNames.excludedClient, client_type: 'company', is_inactive: false,
          notes: canaries[0], tax_id_number: canaries[1], billing_email: canaries[2] });
        await trx('projects').insert({ tenant, project_id: id(n + 10), project_name: `${fixtureName} ${n === 1 ? 'Allowed' : 'Excluded'} Project`, project_number: `${fixtureName}-${n}`,
          wbs_code: `${fixtureName}-${n}`, client_id: id(n), status: status.status_id, description: canaries[4], budgeted_hours: 731, is_inactive: false });
      }
      await trx('client_locations').insert({ tenant, location_id: id(21), client_id: id(1), location_name: 'QuickView3048 HQ', address_line1: canaries[3], city: 'Tampa',
        country_code: 'US', country_name: 'United States', email: canaries[2], is_active: true, is_default: true });
      // Actual published bundles run through the production authorization kernel.
      for (const n of [101, 102, 103, 104]) {
        const bundle = id(n + 200), revision = id(n + 300);
        await trx('authorization_bundles').insert({ tenant, bundle_id: bundle, name: `${fixtureName} ${n}`, bundle_key: `${fixtureName.toLowerCase()}-${n}` });
        await trx('authorization_bundle_revisions').insert({ tenant, bundle_id: bundle, revision_id: revision, revision_number: 1, lifecycle_state: 'published' });
        await trx('authorization_bundles').where({ tenant, bundle_id: bundle }).update({ published_revision_id: revision });
        for (const [offset, resource] of [[400, 'project'], [500, 'client']] as const) {
          await trx('authorization_bundle_rules').insert({ tenant, rule_id: id(n + offset), bundle_id: bundle, revision_id: revision, resource_type: resource, action: 'read', template_key: 'selected_clients',
            constraint_key: (resource === 'project' && (n === 102 || n === 103)) || n === 103 ? 'hide_sensitive_fields' : null,
            config: { selectedClientIds: [id(1)], redactedFields: resource === 'project' ? (n === 102 || n === 103 ? ['fields.description', 'fields.budgeted_hours'] : [])
              : n === 103 ? ['fields.notes', 'fields.tax_id_number', 'fields.email', 'fields.billing_email', 'fields.location_email', 'fields.location_address'] : [] } });
        }
        await trx('authorization_bundle_assignments').insert({ tenant, assignment_id: id(n + 600), bundle_id: bundle, target_type: 'user', target_id: identities[scenarios[n]].userId });
      }
      if (evidenceDir) { await mkdir(evidenceDir, { recursive: true }); await writeFile(path.join(evidenceDir, 'quick-view-fixtures.json'), JSON.stringify({ tenant, users: Object.values(identities).map(({ userId }) => userId), clientId: id(1), projectId: id(11), locationId: id(21) }, null, 2)); }
    });
  });
  test.afterAll(async () => {
    try {
      await fixture?.cleanup();
    } finally {
      await db?.destroy();
    }
  });
  async function login(page: Page, n: number) {
    await page.context().clearCookies();
    const identity = fixture?.identities[scenarios[n]];
    if (!identity) throw new Error('Quick-view fixture identity was not initialized');
    await setupAuthSession(page, { tenant: { tenantId: tenant!, tenantName: fixtureName }, adminUser: identity }, baseURL, db);
    await page.goto(`${baseURL}/msp/projects?searchQuery=${fixtureName}`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    if (page.url().includes('/auth/')) throw new Error('Fixture session was rejected');
    if (n !== 104) await expect(page.locator(`#project-client-summary-${id(11)}`)).toBeVisible({ timeout: 120_000 });
  }
  async function open(page: Page) {
    await page.locator(`#project-client-summary-${id(11)}`).click();
    await expect(page.locator('#client-name-field-input')).toBeVisible({ timeout: 90_000 });
  }
  async function capture(page: Page, name: string) {
    if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${name}.png`), fullPage: true });
  }
  // Resolve the running Next action registry, then exercise real HTTP authorization.
  async function action(page: Page, name: string, args: unknown[]) {
    const manifest = JSON.parse(await readFile(path.resolve(process.env.PROJECT_SECURITY_MANIFEST || '.next-dev/dev/server/app/msp/projects/page/server-reference-manifest.json'), 'utf8'));
    const entry = Object.entries(manifest.node).find(([, value]: [string, any]) => value.exportedName === name);
    if (!entry) throw new Error(`Running action is unavailable: ${name}`);
    const response = await page.request.post(`${baseURL}/msp/projects`, { headers: { 'Next-Action': entry[0], 'Content-Type': 'text/plain;charset=UTF-8', Origin: baseURL }, data: JSON.stringify(args) });
    return response.text();
  }
  test('authorized reader retains client editing, location management and ticket creation', async ({ page }) => {
    await login(page, 101); await open(page);
    for (const selector of ['#save-client-changes-btn', '#locations-button', '#add-ticket-btn']) await expect(page.locator(selector)).toBeEnabled();
    await capture(page, '11-authorized-full-quick-view');
    await page.locator('#client-name-field-input').fill(clientNames.savedClient); await page.locator('#client-name-field-input').press('Tab');
    await page.locator('#save-client-changes-btn').click();
    await expect.poll(async () => (await records('clients').where({ client_id: id(1) }).first()).client_name).toBe(clientNames.savedClient);
    await page.locator('#locations-button').click(); await page.locator(`#edit-location-${id(21)}-button`).click();
    await page.locator('#location-name-input').fill('QuickView3048 Saved HQ'); await page.locator('#save-location-button').click();
    await expect.poll(async () => (await records('client_locations').where({ location_id: id(21) }).first()).location_name).toBe('QuickView3048 Saved HQ');
    await expect(page.getByRole('dialog', { name: 'Edit Location', exact: true })).toBeHidden();
    await capture(page, '12-authorized-manage-locations'); await page.getByRole('dialog', { name: 'Manage Locations', exact: true }).locator('[data-dialog-close-button]').click();
    await page.locator('#add-ticket-btn').click();
    const title = `QuickView3048 persisted ticket ${Date.now()}`;
    await page.locator('#client-drawer-details-quick-add-ticket-title').fill(title);
    await page.locator('#client-drawer-details-quick-add-ticket-board-picker').click();
    await page.locator(`#client-drawer-details-quick-add-ticket-board-picker-board-picker-board-${id(31)}`).click();
    await expect(page.locator('#client-drawer-details-quick-add-ticket[role=combobox]')).toContainText('QuickView3048 New');
    await page.locator('#client-drawer-details-quick-add-ticket-submit-btn').click();
    await expect.poll(async () => (await records('tickets').where({ title, client_id: id(1) }).first())?.ticket_id, { timeout: 60_000 }).toBeTruthy();
    await capture(page, '13-authorized-created-ticket'); await page.reload(); await open(page);
    await expect(page.locator('#client-name-field-input')).toHaveValue(clientNames.savedClient);
  });
  test('reader without mutation capabilities is denied by both controls and server actions', async ({ page }) => {
    await login(page, 102); await open(page); await expect(page.locator('#client-name-field-input')).toBeDisabled();
    for (const selector of ['#save-client-changes-btn', '#locations-button', '#add-ticket-btn']) await expect(page.locator(selector)).toBeDisabled();
    await capture(page, '14-readonly-capabilities-denied');
    const forbiddenClientName = `${fixtureName} Forbidden Client`;
    for (const [name, args] of [
      ['updateProjectClientQuickView', [id(1), { client_name: forbiddenClientName }, id(11)]],
      ['updateProjectClientLocationQuickView', [id(1), id(21), { location_name: 'FORBIDDEN' }, id(11)]],
      ['mutateProjectClientLocationQuickView', [id(1), { kind: 'delete', locationId: id(21) }, id(11)]],
      ['addTicket', [{ title: 'FORBIDDEN', client_id: id(1) }]],
    ] as const) expect(await action(page, name, [...args])).toContain('Permission denied');
    expect((await records('clients').where({ client_id: id(1) }).first()).client_name).not.toBe(forbiddenClientName);
    expect((await records('client_locations').where({ location_id: id(21) }).first()).location_name).not.toBe('FORBIDDEN');
  });
  test('redacted client fields stay out of every drawer, location, save and ticket-form response', async ({ page }) => {
    const bodies: string[] = [], pending: Promise<unknown>[] = [];
    const inspect = (response: Response) => {
      if (response.url().startsWith(baseURL) && /text\/x-component|text\/html|application\/json/.test(response.headers()['content-type'] || ''))
        pending.push(response.text().then(body => bodies.push(body)).catch(() => undefined));
    };
    page.on('response', inspect); await login(page, 103); await open(page); await capture(page, '15-redacted-full-quick-view');
    await page.locator('#locations-button').click(); await page.locator(`#edit-location-${id(21)}-button`).click();
    await expect(page.locator('#address-line1-input')).toBeDisabled(); await expect(page.locator('#address-line1-input')).toHaveValue('');
    await page.locator('#location-name-input').fill('QuickView3048 Redacted Saved HQ'); await page.locator('#save-location-button').click();
    await expect.poll(async () => (await records('client_locations').where({ location_id: id(21) }).first()).location_name).toBe('QuickView3048 Redacted Saved HQ');
    await expect(page.getByRole('dialog', { name: 'Edit Location', exact: true })).toBeHidden();
    await capture(page, '16-redacted-location-edit'); await page.getByRole('dialog', { name: 'Manage Locations', exact: true }).locator('[data-dialog-close-button]').click();
    await page.locator('#client-name-field-input').fill(clientNames.redactedSavedClient); await page.locator('#client-name-field-input').press('Tab'); await page.locator('#save-client-changes-btn').click();
    await expect.poll(async () => (await records('clients').where({ client_id: id(1) }).first()).client_name).toBe(clientNames.redactedSavedClient);
    await page.locator('#add-ticket-btn').click(); await expect(page.locator('#client-drawer-details-quick-add-ticket-title')).toBeVisible(); await capture(page, '17-redacted-ticket-form');
    await page.locator('#client-drawer-details-quick-add-ticket-location').click();
    await expect(page.getByRole('option', { name: /QuickView3048 Redacted Saved HQ/ })).toBeVisible();
    await page.keyboard.press('Escape');
    for (const [name, args] of [['getProjects', []], ['loadProjectListItemsByIds', [[id(11), id(12)]]]] as const) {
      const body = await action(page, name, [...args]); expect(body).not.toContain(id(12)); expect(body).not.toContain(canaries[4]); expect(body).toContain('"budgeted_hours":null'); bodies.push(body);
    }
    bodies.push(await action(page, 'getAllClientsForProjects', [])); await Promise.all(pending);
    expect(bodies.length).toBeGreaterThan(5);
    for (const body of bodies) for (const secret of canaries) expect(body).not.toContain(secret);
    const client = await records('clients').where({ client_id: id(1) }).first(); expect(client.notes).toBe(canaries[0]); expect(client.tax_id_number).toBe(canaries[1]);
    const location = await records('client_locations').where({ location_id: id(21) }).first(); expect(location.address_line1).toBe(canaries[3]); expect(location.email).toBe(canaries[2]);
    if (evidenceDir) await writeFile(path.join(evidenceDir, 'quick-view-response-audit.json'), JSON.stringify({ responsesInspected: bodies.length, protectedCanariesAbsent: canaries, databaseValuesPreserved: true }, null, 2));
    page.off('response', inspect);
  });
  test('client-read denial blocks direct quick-view requests and returns an empty picker', async ({ page }) => {
    await login(page, 104);
    expect(await action(page, 'getProjectClientQuickView', [id(1), id(11)])).toContain('Permission denied');
    expect(await action(page, 'getAllClientsForProjects', [])).toContain('1:[]');
    await expect(page.locator(`#project-client-summary-${id(11)}`)).toHaveCount(0); await capture(page, '18-no-client-read');
  });
  test('location commands persist creation, default selection and deletion without returning records', async ({ page }) => {
    await login(page, 101);
    const locationName = `QuickView3048 Branch ${Date.now()}`;
    const created = await action(page, 'mutateProjectClientLocationQuickView', [id(1), { kind: 'create', data: {
      client_id: id(1), location_name: locationName, address_line1: '100 Public Test Road', city: 'Tampa',
      country_code: 'US', country_name: 'United States', is_active: true, is_default: false,
    } }, id(11)]);
    expect(created).not.toContain('"location_id"');
    const location = await records('client_locations').where({ client_id: id(1), location_name: locationName }).first();
    expect(location).toBeTruthy();
    await action(page, 'mutateProjectClientLocationQuickView', [id(1), { kind: 'setDefault', locationId: location.location_id }, id(11)]);
    expect((await records('client_locations').where({ location_id: location.location_id }).first()).is_default).toBe(true);
    await action(page, 'mutateProjectClientLocationQuickView', [id(1), { kind: 'setDefault', locationId: id(21) }, id(11)]);
    await action(page, 'mutateProjectClientLocationQuickView', [id(1), { kind: 'delete', locationId: location.location_id }, id(11)]);
    expect((await records('client_locations').where({ location_id: location.location_id }).first())?.is_active).not.toBe(true);
    await login(page, 102);
    expect(await action(page, 'getProjectClientQuickView', [id(2), id(12)])).toContain('Permission denied');
  });
});
