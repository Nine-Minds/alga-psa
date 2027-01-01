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
const scenarios: Record<number, QuickViewScenario> = {
  101: 'authorized', 102: 'readonly', 103: 'redacted', 104: 'noclient',
  105: 'maskedProjectClient', 106: 'unrestricted',
};
let fixture: Awaited<ReturnType<typeof setupQuickViewIdentities>> | undefined;
const evidenceDir = process.env.PROJECT_SECURITY_EVIDENCE_DIR;
const canaries = ['PRIVATE-CLIENT-NOTES-3048', 'PRIVATE-TAX-3048', 'private3048@example.test', 'PRIVATE-ADDRESS-3048', 'PRIVATE-PROJECT-3048'];
const hiddenProjectFields = ['description', 'budgeted_hours', 'client_name'];
const fixtureBudget = 731304873;
const allowedProject = `${fixtureName} Allowed Project`;
const excludedProject = `${fixtureName} Excluded Project`;
const auditRevision = process.env.PROJECT_SECURITY_REVISION;
let db: Knex;
const records = (table: string) => db(table).where({ tenant });

// This is an opt-in owned-tenant replay rather than a CI skip: when no tenant
// is supplied, do not register environment-specific browser cases at all.
if (tenant) test.describe('Projects client quick view with real authorization and persistence', () => {
  test.describe.configure({ mode: 'serial', timeout: 240_000 });
  test.beforeAll(async () => {
    if (evidenceDir && !/^[a-f0-9]{40}$/.test(auditRevision ?? '')) {
      throw new Error('Set PROJECT_SECURITY_REVISION to the verified runtime Git SHA when collecting evidence');
    }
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
        await trx('projects').insert({ tenant, project_id: id(n + 10), project_name: n === 1 ? allowedProject : excludedProject, project_number: `${fixtureName}-${n}`,
          wbs_code: `${fixtureName}-${n}`, client_id: id(n), status: status.status_id, description: canaries[4], budgeted_hours: fixtureBudget, is_inactive: false });
      }
      await trx('client_locations').insert({ tenant, location_id: id(21), client_id: id(1), location_name: 'QuickView3048 HQ', address_line1: canaries[3], city: 'Tampa',
        country_code: 'US', country_name: 'United States', email: canaries[2], is_active: true, is_default: true });
      // Actual published bundles run through the production authorization kernel.
      for (const n of [101, 102, 103, 104, 105]) {
        const bundle = id(n + 200), revision = id(n + 300);
        await trx('authorization_bundles').insert({ tenant, bundle_id: bundle, name: `${fixtureName} ${n}`, bundle_key: `${fixtureName.toLowerCase()}-${n}` });
        await trx('authorization_bundle_revisions').insert({ tenant, bundle_id: bundle, revision_id: revision, revision_number: 1, lifecycle_state: 'published' });
        await trx('authorization_bundles').where({ tenant, bundle_id: bundle }).update({ published_revision_id: revision });
        for (const [offset, resource] of [[400, 'project'], [500, 'client']] as const) {
          const redactedFields = resource === 'project'
            ? (n === 105 ? hiddenProjectFields.map((field) => `fields.${field}`)
              : n === 102 || n === 103 ? ['fields.description', 'fields.budgeted_hours'] : [])
            : n === 105 ? ['fields.logoUrl', 'fields.client_type', 'fields.tags', 'fields.notes', 'fields.tax_id_number', 'fields.billing_email']
              : n === 103 ? ['fields.notes', 'fields.tax_id_number', 'fields.email', 'fields.billing_email', 'fields.location_email', 'fields.location_address'] : [];
          await trx('authorization_bundle_rules').insert({ tenant, rule_id: id(n + offset), bundle_id: bundle, revision_id: revision, resource_type: resource, action: 'read', template_key: 'selected_clients',
            constraint_key: redactedFields.length ? 'hide_sensitive_fields' : null,
            config: { selectedClientIds: [id(1)], redactedFields } });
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
    await expect(projectRow(page, allowedProject)).toBeVisible({ timeout: 120_000 });
  }
  function projectRow(page: Page, name: string) {
    return page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
  }
  async function open(page: Page) {
    await page.locator(`#project-client-summary-${id(11)}`).click();
    await expect(page.locator('#client-name-field-input')).toBeVisible({ timeout: 90_000 });
  }
  async function capture(page: Page, name: string) {
    if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, `${name}.png`), fullPage: true });
  }
  // Read the running Next action registry. IDs can change between builds.
  async function actionId(name: string) {
    const manifestPath = process.env.PROJECT_SECURITY_MANIFEST || '.next-dev/dev/server/app/msp/projects/page/server-reference-manifest.json';
    const manifest = JSON.parse(await readFile(path.resolve(manifestPath), 'utf8')) as {
      node: Record<string, { exportedName: string; workers: Record<string, unknown> }>;
    };
    const entry = Object.entries(manifest.node).find(([, value]) =>
      value.exportedName === name && Object.hasOwn(value.workers, 'app/msp/projects/page'));
    if (!entry) throw new Error(`Running Projects action is unavailable: ${name}`);
    return entry[0];
  }

  async function callAction(page: Page, name: string, args: unknown[]) {
    return page.request.post(`${baseURL}/msp/projects`, {
      headers: { 'Next-Action': await actionId(name), 'Content-Type': 'text/plain;charset=UTF-8', Accept: 'text/x-component', Origin: new URL(baseURL).origin },
      data: JSON.stringify(args),
    });
  }

  async function action(page: Page, name: string, args: unknown[]) {
    return (await callAction(page, name, args)).text();
  }

  // These actions return plain records in the Flight action result. Read the row
  // referenced by the root's "a" slot so page data cannot satisfy an assertion.
  async function serializedAction(response: Pick<Response, 'ok' | 'status' | 'text' | 'headers'>) {
    expect(response.ok(), `HTTP ${response.status()}`).toBe(true);
    expect(response.headers()['content-type']).toContain('text/x-component');
    const lines = (await response.text()).split('\n');
    const rootLine = lines.find((line) => line.startsWith('0:{'));
    expect(rootLine, 'Flight root record').toBeDefined();
    const { a } = JSON.parse(rootLine!.slice(2));
    expect(a, 'Flight action result reference').toMatch(/^\$@[0-9a-f]+$/);
    const prefix = `${a.slice(2)}:`;
    const resultLine = lines.find((line) => line.startsWith(prefix));
    expect(resultLine, 'Flight action result record').toBeDefined();
    const serialized = resultLine!.slice(prefix.length);
    return { serialized, result: JSON.parse(serialized) };
  }

  function expectNoClientDetails(serialized: string) {
    for (const secret of canaries.slice(0, 4)) expect(serialized).not.toContain(secret);
  }

  async function writeAudit(scenario: QuickViewScenario, summary: object) {
    if (!evidenceDir) return;
    await writeFile(path.join(evidenceDir, `projects-audit-${scenario}.json`), JSON.stringify({
      revision: auditRevision,
      source: 'signed-in Playwright',
      reader: { scenario, userId: fixture!.identities[scenario].userId },
      fixtures: {
        projectIds: [id(11), id(12)], projectNames: [allowedProject, excludedProject],
        clientIds: [id(1), id(2)], clientNames: [clientNames.allowedClient, clientNames.excludedClient],
      },
      ...summary,
    }, null, 2));
  }

  async function auditProjectResponses(page: Page, restricted: boolean) {
    const actionCalls = [
      { name: 'getProjects', args: [] },
      { name: 'loadProjectListItemsByIds', args: [[id(11), id(12)]] },
    ];
    const summaries = await Promise.all(actionCalls.map(async ({ name, args }) => {
      const { result, serialized } = await serializedAction(await callAction(page, name, args));
      const rows: Array<Record<string, unknown>> = name === 'getProjects' ? result : result.projects;
      expect(Array.isArray(rows), name).toBe(true);
      const allowed = rows.find((row) => row.project_id === id(11));
      const excluded = rows.find((row) => row.project_id === id(12));
      expect(allowed).toMatchObject({ project_id: id(11), project_name: allowedProject });
      if (restricted) {
        expect(excluded).toBeUndefined();
        for (const field of [...hiddenProjectFields, 'client_id']) expect(allowed).not.toHaveProperty(field);
        for (const value of [id(12), excludedProject, id(1), id(2), clientNames.allowedClient, clientNames.excludedClient, canaries[4], String(fixtureBudget)]) {
          expect(serialized).not.toContain(value);
        }
      } else {
        for (const [row, project_name, client_id, client_name] of [
          [allowed, allowedProject, id(1), clientNames.allowedClient],
          [excluded, excludedProject, id(2), clientNames.excludedClient],
        ] as const) {
          expect(row).toMatchObject({ project_name, client_id, client_name, description: canaries[4] });
          expect(String(row?.budgeted_hours)).toBe(String(fixtureBudget));
        }
      }
      return {
        action: name, args,
        expected: restricted ? 'Allowed fixture only, with project values and client identity omitted' : 'Both fixtures with visible project and client values',
        observed: {
          fixtureRows: [allowed, excluded].filter((row) => row !== undefined).map((row) => ({
            keys: Object.keys(row).sort(),
            ...Object.fromEntries(['project_id', 'project_name', 'client_id', ...hiddenProjectFields]
              .filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]])),
          })),
          protectedFixtureValuesAbsent: restricted ? true : undefined,
        },
        assertions: 'passed',
      };
    }));
    if (restricted) expect(summaries[1].observed.fixtureRows).toEqual(summaries[0].observed.fixtureRows);
    return summaries;
  }

  async function searchProjectsClientFilter(page: Page) {
    const trigger = page.locator('#projects-filter-client-id-trigger');
    const filtersToggle = page.locator('#projects-filters-toggle');
    await expect(trigger.or(filtersToggle)).toBeVisible();
    if (await filtersToggle.isVisible()) await filtersToggle.click();
    const pickerAction = await actionId('searchProjectClientsForPicker');
    await trigger.click();
    const matchingResponse = page.waitForResponse((response) => {
      const request = response.request();
      if (request.headers()['next-action'] !== pickerAction) return false;
      const body = request.postData();
      if (!body?.startsWith('[')) return false;
      const [params] = JSON.parse(body);
      return params?.search === fixtureName && params.page === 0 && params.status === 'all';
    });
    await page.getByPlaceholder('Search clients...').fill(fixtureName);
    const response = await matchingResponse;
    const [params] = JSON.parse(response.request().postData()!);
    expect(params.pageSize).toBeGreaterThanOrEqual(2);
    return { ...await serializedAction(response), params };
  }

  function expectedPickerClient(n: number, restricted: boolean) {
    return {
      client_id: id(n),
      client_name: n === 1 ? clientNames.allowedClient : clientNames.excludedClient,
      client_type: restricted ? null : 'company',
      is_inactive: false,
      logoUrl: null,
      ...(restricted ? {} : { displayTags: [] }),
    };
  }

  async function auditPickerPages(page: Page, restricted: boolean) {
    const expectedRows = restricted ? [expectedPickerClient(1, true)] : [expectedPickerClient(1, false), expectedPickerClient(2, false)];
    return Promise.all([0, 1, 2].map(async (pageNumber) => {
      const params = { search: fixtureName, status: 'all', page: pageNumber, pageSize: 1 };
      const { result, serialized } = await serializedAction(await callAction(page, 'searchProjectClientsForPicker', [params]));
      expect(result).toEqual({ clients: expectedRows.slice(pageNumber, pageNumber + 1), total: expectedRows.length });
      expectNoClientDetails(serialized);
      return { params, result, assertions: 'passed' };
    }));
  }

  test('Projects response audit: scoped reader sees the client in the picker but the project row stays masked', async ({ page }) => {
    await login(page, 105);
    const projects = await auditProjectResponses(page, true);
    const { result, serialized, params } = await searchProjectsClientFilter(page);
    expect(result).toEqual({ clients: [expectedPickerClient(1, true)], total: 1 });
    expectNoClientDetails(serialized);
    expect(serialized).not.toContain(id(2));
    expect(serialized).not.toContain(clientNames.excludedClient);
    const allowedOption = page.locator(`#projects-filter-client-id-option-${id(1)}`);
    await expect(allowedOption.getByText(clientNames.allowedClient, { exact: true })).toBeVisible();
    await expect(page.locator(`#projects-filter-client-id-option-${id(2)}`)).toHaveCount(0);
    if (evidenceDir) await allowedOption.screenshot({ path: path.join(evidenceDir, 'projects-scoped-picker.png') });
    await page.keyboard.press('Escape');

    const row = projectRow(page, allowedProject);
    const clientCell = row.getByRole('cell').filter({ hasText: 'No client' });
    await expect(clientCell).toBeVisible();
    await expect(row).not.toContainText(clientNames.allowedClient);
    await expect(clientCell.locator('img, a, button')).toHaveCount(0);
    await expect(row.locator(`#project-client-summary-${id(11)}`)).toHaveCount(0);
    await expect(projectRow(page, excludedProject)).toHaveCount(0);
    if (evidenceDir) await row.screenshot({ path: path.join(evidenceDir, 'projects-masked-client-row.png') });
    await writeAudit('maskedProjectClient', {
      projects,
      picker: {
        action: 'searchProjectClientsForPicker', expected: 'Only the readable client, with restricted type and logo null and tags omitted',
        params, result, pages: await auditPickerPages(page, true), assertions: 'passed',
      },
      row: { expected: 'No client presentation on the project', observed: 'No client placeholder without logo or drawer link', assertions: 'passed' },
    });
  });

  test('Projects response audit: client-read denial returns no picker records or metadata', async ({ page }) => {
    await login(page, 104);
    expect(await action(page, 'getProjectClientQuickView', [id(1), id(11)])).toContain('Permission denied');
    const { result, serialized, params } = await searchProjectsClientFilter(page);
    expect(result).toEqual({ clients: [], total: 0 });
    for (const value of [id(1), id(2), clientNames.allowedClient, clientNames.excludedClient]) expect(serialized).not.toContain(value);
    expectNoClientDetails(serialized);
    const empty = page.getByText('No clients found.', { exact: true });
    await expect(empty).toBeVisible();
    await expect(page.locator(`#project-client-summary-${id(11)}`)).toHaveCount(0);
    if (evidenceDir) await empty.screenshot({ path: path.join(evidenceDir, 'projects-denied-picker.png') });
    await writeAudit('noclient', {
      picker: { action: 'searchProjectClientsForPicker', expected: 'Empty successful result and zero total', params, result, assertions: 'passed' },
    });
  });

  test('Projects response audit: unrestricted reader can select a client and open the authorized drawer', async ({ page }) => {
    await login(page, 106);
    const projects = await auditProjectResponses(page, false);
    await expect(projectRow(page, excludedProject)).toBeVisible();
    const { result, serialized, params } = await searchProjectsClientFilter(page);
    expect(result).toEqual({ clients: [expectedPickerClient(1, false), expectedPickerClient(2, false)], total: 2 });
    expectNoClientDetails(serialized);
    for (const n of [1, 2]) await expect(page.locator(`#projects-filter-client-id-option-${id(n)}`)).toBeVisible();
    if (evidenceDir) await page.getByRole('listbox').screenshot({ path: path.join(evidenceDir, 'projects-unrestricted-picker.png') });
    await page.locator(`#projects-filter-client-id-option-${id(1)}`).click();
    await expect(projectRow(page, allowedProject)).toBeVisible();
    await expect(projectRow(page, excludedProject)).toHaveCount(0);
    await open(page);
    const drawerName = page.locator('#client-name-field-input');
    await expect(drawerName).toHaveValue(clientNames.allowedClient);
    if (evidenceDir) await drawerName.screenshot({ path: path.join(evidenceDir, 'projects-authorized-drawer.png') });
    await writeAudit('unrestricted', {
      projects,
      picker: {
        action: 'searchProjectClientsForPicker', expected: 'Both matching clients with permitted picker fields',
        params, result, pages: await auditPickerPages(page, false), selectionFilteredRows: true, assertions: 'passed',
      },
      drawer: { expected: 'Allowed project opens its client drawer', observed: { clientName: clientNames.allowedClient }, assertions: 'passed' },
    });
  });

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
    await Promise.all(pending);
    expect(bodies.length).toBeGreaterThan(5);
    for (const body of bodies) for (const secret of canaries) expect(body).not.toContain(secret);
    const client = await records('clients').where({ client_id: id(1) }).first(); expect(client.notes).toBe(canaries[0]); expect(client.tax_id_number).toBe(canaries[1]);
    const location = await records('client_locations').where({ location_id: id(21) }).first(); expect(location.address_line1).toBe(canaries[3]); expect(location.email).toBe(canaries[2]);
    if (evidenceDir) await writeFile(path.join(evidenceDir, 'quick-view-response-audit.json'), JSON.stringify({ responsesInspected: bodies.length, protectedCanariesAbsent: canaries, databaseValuesPreserved: true }, null, 2));
    page.off('response', inspect);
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
