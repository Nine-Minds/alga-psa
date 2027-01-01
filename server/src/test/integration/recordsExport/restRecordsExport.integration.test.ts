/**
 * `GET /api/v1/{contacts,projects,time-entries,time-sheets,assets,invoices}/export` through the real routes: the file
 * as before when it is ready in time, otherwise an address to fetch it from, and never for another key.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, deliverExport, queuedExports, runExport, startExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createTestApiKey } from '../../e2e/utils/apiTestHelpers';

const store = vi.hoisted(() => ({ provider: null as any }));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => store.provider },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined), publishWorkflowEvent: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { mintUserSessionKey } from '@ee/lib/mcp/oauth/userSession';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { GET as contacts } from '../../../app/api/v1/contacts/export/route';
import { GET as projects } from '../../../app/api/v1/projects/export/route';
import { GET as timeEntries } from '../../../app/api/v1/time-entries/export/route';
import { GET as timeSheets } from '../../../app/api/v1/time-sheets/export/route';
import { GET as assets } from '../../../app/api/v1/assets/export/route';
import { GET as invoices } from '../../../app/api/v1/invoices/export/route';
import { DELETE as cancelExport, GET as exportStatus } from '../../../app/api/v1/exports/[exportId]/route';
import { GET as downloadExport } from '../../../app/api/v1/exports/[exportId]/download/route';

const ROUTES = { contacts, projects, 'time-entries': timeEntries, 'time-sheets': timeSheets, assets, invoices } as unknown as Record<string, (req: NextRequest, route: object) => Promise<Response>>;
const RESOURCES = ['contact', 'project', 'time_entry', 'time_sheet', 'asset', 'invoice'];
const INVOICES = 27; // more than the page of 25 the list answers with

describe('REST exports', () => {
  let db: Knex;
  let tenant: string;
  let owner: string;
  let role: string;
  let key: { api_key: string; api_key_id: string };
  let otherKey: { api_key: string; api_key_id: string };
  let storage: ReturnType<typeof temporaryStorage>;
  const id = { acme: '', globex: '', contact: randomUUID(), sheet: randomUUID(), entry: randomUUID(), laptop: randomUUID(), server: randomUUID(), project: randomUUID() };

  const request = (path: string, apiKey = key.api_key, headers: Record<string, string> = {}) =>
    new NextRequest(`https://psa.example/api/v1/${path}`, { headers: { 'x-api-key': apiKey, ...headers } });
  const get = (path: string, apiKey?: string, headers?: Record<string, string>) => ROUTES[path.split('/')[0]](request(path, apiKey, headers), { params: Promise.resolve({}) });
  const at = (exportId: string) => ({ params: Promise.resolve({ exportId }) });
  const follow = (route: typeof exportStatus, exportId: string, apiKey?: string) => route(request(`exports/${exportId}`, apiKey), at(exportId));
  const callers = () => grantUserPermissions(db, tenant, owner, RESOURCES.map((resource) => ({ resource, action: 'read' })));
  const keyWithRule = async (resourceType: string, rule: { templateKey: string; constraintKey?: string; config: Record<string, unknown> }) => {
    const narrowed = await createTestApiKey(db, owner, tenant, 'narrowed');
    const { bundleId, revisionId } = await createAuthorizationBundle(db, { tenant, name: `export-${randomUUID()}`, actorUserId: owner });
    await upsertBundleRule(db, { tenant, bundleId, revisionId, resourceType, action: 'read', ...rule, actorUserId: owner } as any);
    await publishBundleRevision(db as any, { tenant, bundleId, revisionId, actorUserId: owner });
    await createBundleAssignment(db, { tenant, bundleId, targetType: 'api_key', targetId: narrowed.api_key_id, actorUserId: owner });
    return narrowed.api_key;
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    storage = temporaryStorage();
    store.provider = storage.provider;
    tenant = await createTenant(db, `REST export ${randomUUID().slice(0, 8)}`);
    owner = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    role = await callers();
    [key, otherKey] = [await createTestApiKey(db, owner, tenant), await createTestApiKey(db, owner, tenant)];
    id.acme = await createClient(db, tenant, 'Acme');
    id.globex = await createClient(db, tenant, 'Globex');
    await db('contacts').insert([
      { tenant, contact_name_id: id.contact, full_name: 'Jane "JD" Doe', email: 'jane@acme.test', client_id: id.acme, is_inactive: false },
      { tenant, contact_name_id: randomUUID(), full_name: 'Gone', email: 'gone@acme.test', client_id: id.acme, is_inactive: true },
    ]);
    const status_id = randomUUID();
    await db('statuses').insert({ tenant, status_id, name: 'Active', status_type: 'project', item_type: 'project', order_number: 1, is_closed: false });
    await db('projects').insert({
      tenant, project_id: id.project, project_name: 'Migration, phase 1', description: 'Secret plan', client_id: id.acme, status: status_id, wbs_code: '1', project_number: 'PRJ-1', is_inactive: false,
    });
    const period_id = randomUUID();
    await db('time_periods').insert({ tenant, period_id, start_date: '2026-11-01', end_date: '2026-11-08' });
    await db('time_sheets').insert({ tenant, id: id.sheet, user_id: owner, period_id, approval_status: 'DRAFT' });
    await db('time_entries').insert({
      tenant, entry_id: id.entry, user_id: owner, time_sheet_id: id.sheet, work_item_type: 'ad_hoc', start_time: '2026-11-03T09:00:00Z', end_time: '2026-11-03T10:30:00Z',
      work_date: '2026-11-03', work_timezone: 'UTC', billable_duration: 90, approval_status: 'DRAFT', notes: '=1+1',
    });
    await insertTestAssets(db, [
      { tenant, asset_id: id.laptop, asset_tag: 'LT-1', name: 'Laptop', asset_type: 'workstation', client_id: id.acme, status: 'active', serial_number: 'SN-SECRET' },
      { tenant, asset_id: id.server, asset_tag: 'SV-1', name: 'Server', asset_type: 'server', client_id: id.globex, status: 'active', serial_number: 'SN-SECRET' },
    ]);
    await db('invoices').insert(Array.from({ length: INVOICES }, (_, index) => ({
      tenant, invoice_id: randomUUID(), client_id: id.acme, invoice_number: `INV-${index}`, invoice_date: '2026-11-01', due_date: '2026-12-01', total_amount: 100, status: 'sent',
    })));
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });
  beforeEach(async () => {
    await db('tenant_export_jobs').where({ tenant }).whereIn('state', ['queued', 'running']).update({ state: 'cancelled' });
    captureExports({ deliver: true });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['contacts', 1, { full_name: 'Jane "JD" Doe', client_name: 'Acme', locations: [] }, 'ID,Full Name,Email,Phone,Phone Type,Role,Client,Inactive,', '"Jane ""JD"" Doe"'],
    ['projects', 1, { project_name: 'Migration, phase 1', client_name: 'Acme' }, 'project_name', '"Migration, phase 1"'],
    ['time-entries', 1, { notes: '=1+1', work_date: '2026-11-03', duration_hours: 1.5, is_billable: true }, 'Date,User,Work Item,Service,Start Time,End Time,Duration (Hours),Billable,Notes,Approval Status', ",1.5,Yes,'=1+1,DRAFT"],
    ['time-sheets', 1, { approval_status: 'DRAFT', period_start: '2026-11-01', entry_count: 1, user_name: 'Ada Admin' }, 'approval_status', 'Ada Admin'],
    ['assets', 2, { status: 'active', holder_kind: '', holder_name: '' }, 'asset_tag', 'LT-1'],
    ['invoices', INVOICES, { client_id: expect.any(String), status: 'sent', _links: expect.any(Object) }, 'invoice_number', 'INV-26'],
  ])('answers a small %s export with the file itself, as before', async (collection, count, first, header, cell) => {
    const json = await get(`${collection}/export?format=json`);
    expect([json.status, json.headers.get('content-type'), json.headers.get('content-disposition')]).toEqual([200, 'application/json', null]);
    const body = await json.json();
    expect(body.data).toHaveLength(count);
    expect(body.data[0]).toMatchObject(first);
    if (collection === 'assets') expect(body).toMatchObject({ success: true, meta: { version: '1.0.0' } });

    const csv = await get(`${collection}/export?format=csv`);
    expect([csv.status, csv.headers.get('content-type'), csv.headers.get('content-disposition')]).toEqual([200, 'text/csv', `attachment; filename="${collection}.csv"`]);
    const text = await csv.text();
    expect(text.split('\n')[0]).toContain(header);
    expect(text).toContain(cell);
    expect(text.split('\n')).toHaveLength(count + 1);
  });

  it('applies the filters of the request', async () => {
    const found = async (path: string) => (await (await get(path)).json()).data as any[];
    expect((await found('assets/export?format=json&asset_types=server&fields=name,asset_tag'))).toEqual([{ name: 'Server', asset_tag: 'SV-1' }]);
    expect((await found(`assets/export?format=json&client_ids=${id.acme}&statuses=active`)).map((asset) => asset.asset_id)).toEqual([id.laptop]);
    expect(await found(`contacts/export?format=json&client_id=${id.globex}`)).toEqual([]);
    expect(await found('time-entries/export?format=json&is_billable=false')).toEqual([]);
    expect((await found('time-sheets/export?format=json&include_time_entries=true'))[0].time_entries).toMatchObject([{ entry_id: id.entry, work_date: '2026-11-03' }]);
    expect((await get('contacts/export?client_id=nobody')).status).toBe(400);
  });

  it('leaves out the records and the fields the key may not read', async () => {
    const acmeOnly = await keyWithRule('asset', { templateKey: 'selected_clients', config: { selectedClientIds: [id.acme], redactedFields: ['serial_number'] } });
    const { data } = await (await get('assets/export?format=json', acmeOnly)).json();
    expect(data.map((asset: any) => asset.asset_id)).toEqual([id.laptop]);
    expect(data[0]).not.toHaveProperty('serial_number');
    expect(await (await get('assets/export', acmeOnly)).text()).not.toMatch(/serial_number|SN-SECRET|Server/);

    const noHolder = await keyWithRule('asset', { templateKey: 'selected_clients', config: { selectedClientIds: [id.acme], redactedFields: ['holder_kind', 'holder_id'] } });
    for (const field of ['holder_kind', 'holder_id', 'holder_name', 'checkout_due_date']) {
      expect((await (await get('assets/export?format=json', noHolder)).json()).data[0]).not.toHaveProperty(field);
    }

    const noDescription = await keyWithRule('project', { templateKey: 'selected_clients', config: { selectedClientIds: [id.acme], redactedFields: ['description'] } });
    expect((await (await get('projects/export?format=json', noDescription)).json()).data[0]).not.toHaveProperty('description');
    expect(await (await get('projects/export', noDescription)).text()).not.toMatch(/description|Secret plan/);
  });

  it('answers 202 at once when asked to, and gives the file to the same key when it is ready', async () => {
    captureExports();
    for (const start of [() => get('invoices/export?format=json&async=true'), () => get('contacts/export', undefined, { prefer: 'respond-async' })]) {
      const accepted = await start();
      expect(accepted.status).toBe(202);
      const { data } = await accepted.json();
      expect(data).toMatchObject({ status: 'queued', status_url: `/api/v1/exports/${data.export_id}`, download_url: `/api/v1/exports/${data.export_id}/download` });
      expect(accepted.headers.get('location')).toBe(data.status_url);
      expect((await follow(downloadExport, data.export_id)).status).toBe(409);

      await deliverExport(data.export_id);
      expect((await (await follow(exportStatus, data.export_id)).json()).data).toMatchObject({ status: 'completed', expires_at: expect.any(String) });
      for (const route of [exportStatus, downloadExport, cancelExport]) expect([403, 404]).toContain((await follow(route, data.export_id, otherKey.api_key)).status);
      const file = await follow(downloadExport, data.export_id);
      expect(file.status).toBe(200);
      if (file.headers.get('content-type') === 'application/json') expect((await file.json()).data).toHaveLength(INVOICES);
      else expect(await file.text()).toContain('jane@acme.test');
    }
    expect((await follow(exportStatus, randomUUID())).status).toBe(404);
  });

  describe('for a caller whose key lives for one request', () => {
    const agentId = randomUUID();
    const grants = [randomUUID(), randomUUID()];
    const sessionKey = async (purpose: string, of: object = {}) => {
      const plain = randomUUID();
      await db('api_keys').insert({ tenant, user_id: owner, purpose, active: true, api_key: createHash('sha256').update(plain).digest('hex'), ...of });
      return plain;
    };
    /** A new key for each request, dropped after it, as the MCP server and the chat do. */
    const keys: Record<string, () => Promise<string>> = {
      'an MCP connection': () => mintUserSessionKey({ tenant, userId: owner, grantId: grants[0] }),
      'another MCP connection': () => mintUserSessionKey({ tenant, userId: owner, grantId: grants[1] }),
      'an agent': () => sessionKey('mcp_agent', { agent_id: agentId }),
      'the AI chat': () => sessionKey('ai_session', { metadata: { chat_id: 'unknown-chat' } }),
      'a new AI chat': () => sessionKey('ai_session', { metadata: { chat_id: randomUUID() } }),
      'a plain API key': async () => otherKey.api_key,
    };
    const asCaller = async <T>(name: string, ask: (apiKey: string) => Promise<T>): Promise<T> => {
      const plain = await keys[name]();
      const answer = await ask(plain);
      if (name !== 'a plain API key') await db('api_keys').where({ tenant, api_key: createHash('sha256').update(plain).digest('hex') }).update({ active: false });
      return answer;
    };
    const begin = async (name: string) => (await (await asCaller(name, (apiKey) => get('contacts/export?async=true', apiKey))).json()).data.export_id as string;

    beforeAll(async () => {
      // The Community schema has neither agents nor MCP connections.
      for (const file of await db.schema.hasTable('mcp_oauth_grants') ? [] : ['20260607120000_create_mcp_agents', '20260627170000_create_mcp_oauth', '20261105100000_create_service_principals_schema']) {
        await createRequire(import.meta.url)(`../../../../../ee/server/migrations/${file}.cjs`).up(db);
      }
      await db('agents').insert({ tenant, agent_id: agentId, name: 'Robot', active: true, service_user_id: owner });
      await db('mcp_oauth_grants').insert(grants.map((grant_id, index) => ({ grant_id, tenant, user_id: owner, client_id: `https://client-${index}.example` })));
    });

    it.each([
      ['an MCP connection', 'an MCP connection', ['another MCP connection', 'an agent', 'the AI chat', 'a plain API key']],
      ['an agent', 'an agent', ['an MCP connection', 'the AI chat', 'a plain API key']],
      ['the AI chat', 'a new AI chat', ['an MCP connection', 'an agent', 'a plain API key']],
    ])('gives the file of %s to %s, and to no other credential', async (starter, same, others) => {
      captureExports();
      const exportId = await begin(starter);
      // The key is gone before the job runs.
      await deliverExport(exportId);
      for (const other of others) {
        for (const route of [exportStatus, downloadExport, cancelExport]) {
          expect([403, 404], other).toContain((await asCaller(other, (apiKey) => follow(route, exportId, apiKey))).status);
        }
      }
      expect((await (await asCaller(same, (apiKey) => follow(exportStatus, exportId, apiKey))).json()).data).toMatchObject({ status: 'completed' });
      const file = await asCaller(same, (apiKey) => follow(downloadExport, exportId, apiKey));
      expect([file.status, await file.text()]).toEqual([200, expect.stringContaining('jane@acme.test')]);
      const next = await begin(starter);
      expect((await (await asCaller(same, (apiKey) => follow(cancelExport, next, apiKey))).json()).data.status).toBe('cancelled');
    });

    it('ends when the connection is revoked or the agent is switched off', async () => {
      captureExports();
      const outcome = async (starter: string, table: string, off: object, on: object) => {
        const exportId = await begin(starter);
        await db(table).where({ tenant }).update(off);
        await deliverExport(exportId).catch(() => undefined);
        await db(table).where({ tenant }).update(on);
        return (await db('tenant_export_jobs').where({ tenant, export_job_id: exportId }).first()).error_code;
      };
      expect(await outcome('an MCP connection', 'mcp_oauth_grants', { revoked_at: new Date() }, { revoked_at: null })).toBe('PERMISSION_DENIED');
      expect(await outcome('an agent', 'agents', { active: false }, { active: true })).toBe('PERMISSION_DENIED');
    });
  });

  it('answers 202 when the file takes longer than the request waits', async () => {
    captureExports();
    const before = queuedExports.size;
    const answer = get('assets/export');
    await vi.waitFor(() => expect(queuedExports.size).toBe(before + 1), 10_000);
    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 21_000);
    expect((await answer).status).toBe(202);
  });

  it('lets a second export of a collection wait for the first, and says which one is in the way when it may not', async () => {
    captureExports();
    const { data } = await (await get('contacts/export?async=true')).json();
    const refused = await get('contacts/export?async=true', otherKey.api_key);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.details).toMatchObject({ reason: 'already_running' });
    expect((await get('projects/export?async=true')).status).toBe(202);

    captureExports({ deliver: true });
    const second = get('contacts/export');
    await deliverExport(data.export_id);
    expect((await second).status).toBe(200);
  });

  it('cancels an export and then lets the next one start', async () => {
    captureExports();
    const { data } = await (await get('contacts/export?async=true')).json();
    expect((await (await follow(cancelExport, data.export_id)).json()).data.status).toBe('cancelled');
    expect((await follow(downloadExport, data.export_id)).status).toBe(409);
    expect((await get('contacts/export?async=true')).status).toBe(202);
  });

  it('refuses a caller without a key or without the right to read, also after the export started', async () => {
    expect((await get('contacts/export', 'nobody')).status).toBe(401);
    captureExports();
    const { data } = await (await get('contacts/export?async=true')).json();
    await revokeTestRole(db, tenant, role);
    try {
      expect((await get('projects/export')).status).toBe(403);
      await deliverExport(data.export_id).catch(() => undefined);
      expect((await db('tenant_export_jobs').where({ tenant, export_job_id: data.export_id }).first()).state).toBe('failed');
    } finally {
      role = await callers();
    }
  });

  it('runs for a person a service principal acts for, with the key of the principal, while both may read', async () => {
    // The Community schema has no `service` users, so an internal one stands in for the principal.
    const principal = await createUser(db, tenant, { first_name: 'Robot', last_name: 'Account' });
    const principalRole = await grantUserPermissions(db, tenant, principal, [{ resource: 'contact', action: 'read' }]);
    const { api_key_id: apiKeyId } = await createTestApiKey(db, principal, tenant);
    const input = { tenant, source: 'api.contacts', origin: 'api' as const, apiKeyId };
    captureExports();

    const actingFor = await runExport(db, storage.basePath, { ...input, userId: owner, viaPrincipalUserId: principal });
    expect(actingFor.record).toMatchObject({ state: 'completed' });
    // The key belongs to the principal, so it does not work for the person without it.
    expect((await runExport(db, storage.basePath, { ...input, userId: owner })).record).toMatchObject({ state: 'failed', errorCode: 'PERMISSION_DENIED' });
    await revokeTestRole(db, tenant, principalRole);
    await expect(startExport(db, { ...input, userId: owner, viaPrincipalUserId: principal })).rejects.toMatchObject({ code: 'permission' });
  });
});
