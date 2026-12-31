/**
 * Contact groups over REST: the eleven operations on groups, members and the groups of a contact, plus
 * `contact_groups` on contact responses and `removedGroups` on a client change. Real DB, real route
 * handlers and API keys.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { contactGroupIds, setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 300_000;
type Handler = (request: NextRequest, context: any) => Promise<Response>;
type Routes = Record<string, Handler>;

let db: Knex;
const tenants: string[] = [];
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__contact_groups_api__').unscoped(name, 'contact groups API fixture');

async function createKey(tenant: string, name: string, permissions: string[]) {
  const user_id = randomUUID();
  const role_id = randomUUID();
  await table(tenant, 'users').insert({
    tenant, user_id, username: `${name}-${user_id}`, hashed_password: 'not-used', email: `${user_id}@example.com`, user_type: 'internal', is_inactive: false,
  });
  await table(tenant, 'roles').insert({ tenant, role_id, role_name: name, description: name, msp: true, client: false });
  await table(tenant, 'user_roles').insert({ tenant, user_id, role_id });
  for (const action of permissions) {
    let permission = await table(tenant, 'permissions').where({ resource: 'contact', action, msp: true }).first('permission_id');
    if (!permission) {
      permission = { permission_id: randomUUID() };
      await table(tenant, 'permissions').insert({ tenant, ...permission, resource: 'contact', action, msp: true, client: false });
    }
    await table(tenant, 'role_permissions').insert({ tenant, role_id, permission_id: permission.permission_id });
  }
  const key = `cg-${randomUUID()}`;
  await table(tenant, 'api_keys').insert({
    tenant, api_key_id: randomUUID(), user_id, api_key: createHash('sha256').update(key).digest('hex'), description: name, active: true,
  });
  return { user_id, key };
}

async function seedTenant() {
  const tenant = randomUUID();
  tenants.push(tenant);
  await unscoped('tenants').insert({ tenant, client_name: 'Contact groups API', email: `${tenant}@example.com`, product_code: 'psa' });
  const editor = await createKey(tenant, 'editor', ['read', 'update']);
  const ids = { acme: randomUUID(), globex: randomUUID(), ann: randomUUID(), bob: randomUUID(), eve: randomUUID(), board: randomUUID() };
  await table(tenant, 'clients').insert([[ids.acme, 'Acme'], [ids.globex, 'Globex']].map(([client_id, client_name]) => ({ tenant, client_id, client_name })));
  await table(tenant, 'contacts').insert([[ids.ann, 'Ann', ids.acme], [ids.bob, 'Bob', ids.acme], [ids.eve, 'Eve', ids.globex]]
    .map(([contact_name_id, full_name, client_id]) => ({ tenant, contact_name_id, full_name, client_id, email: `${full_name.toLowerCase()}-${tenant.slice(0, 8)}@example.com` })));
  await table(tenant, 'boards').insert({ tenant, board_id: ids.board, board_name: 'Support' });
  return { tenant, editor, ...ids };
}

describe('contact groups REST API', () => {
  let groups: Routes; let group: Routes; let members: Routes; let member: Routes; let ofContact: Routes; let contacts: Routes; let contact: Routes;
  let fx: Awaited<ReturnType<typeof seedTenant>>;
  let reader: string; let nobody: string; let acmeOnly: string; let globexContactsOnly: string;

  /** An editor whose bundle narrows the given resources to one client. */
  const createLimitedKey = async (name: string, resourceTypes: string[], clientId: string) => {
    const limited = await createKey(fx.tenant, name, ['read', 'update']);
    const actor = { tenant: fx.tenant, actorUserId: fx.editor.user_id };
    const bundle = await createAuthorizationBundle(db, { ...actor, name });
    const revision = { bundleId: bundle.bundleId, revisionId: bundle.revisionId };
    for (const resourceType of resourceTypes) {
      await upsertBundleRule(db, { ...actor, ...revision, resourceType, action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientId] } });
    }
    await publishBundleRevision(db as any, { ...actor, ...revision });
    await createBundleAssignment(db, { ...actor, bundleId: bundle.bundleId, targetType: 'user', targetId: limited.user_id });
    return limited.key;
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    groups = await import('../../app/api/v1/clients/[id]/contact-groups/route') as unknown as Routes;
    group = await import('../../app/api/v1/clients/[id]/contact-groups/[groupId]/route') as unknown as Routes;
    members = await import('../../app/api/v1/clients/[id]/contact-groups/[groupId]/members/route') as unknown as Routes;
    member = await import('../../app/api/v1/clients/[id]/contact-groups/[groupId]/members/[contactId]/route') as unknown as Routes;
    ofContact = await import('../../app/api/v1/contacts/[id]/contact-groups/route') as unknown as Routes;
    contacts = await import('../../app/api/v1/contacts/route') as unknown as Routes;
    contact = await import('../../app/api/v1/contacts/[id]/route') as unknown as Routes;

    fx = await seedTenant();
    reader = (await createKey(fx.tenant, 'reader', ['read'])).key;
    nobody = (await createKey(fx.tenant, 'nobody', [])).key;
    acmeOnly = await createLimitedKey('acme-only', ['client', 'contact'], fx.acme);
    globexContactsOnly = await createLimitedKey('globex-contacts', ['contact'], fx.globex);
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    await table(fx.tenant, 'client_portal_visibility_group_boards').del();
    await table(fx.tenant, 'client_portal_visibility_groups').del();
  });

  afterAll(async () => {
    for (const tenant of tenants) {
      for (const name of [
        'service_request_definitions', 'client_portal_visibility_group_boards', 'client_portal_visibility_groups', 'contacts', 'boards', 'clients',
        'api_keys', 'user_roles', 'role_permissions', 'permissions', 'roles',
      ]) await table(tenant, name).del().catch(() => undefined);
      await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
    }
    await db?.destroy();
  });

  const call = async (handler: Handler, method: string, path: string, { body, key = fx.editor.key }: { body?: unknown; key?: string } = {}) => {
    const response = await handler(new NextRequest(`http://localhost/api/v1${path}`, {
      method,
      headers: { 'x-api-key': key, 'x-tenant-id': fx.tenant, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), {});
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    return { status: response.status, data: parsed?.data, error: parsed?.error };
  };
  const clientGroups = (client = fx.acme) => `/clients/${client}/contact-groups`;
  const createGroup = async (body: Record<string, unknown>, client = fx.acme) => {
    const created = await call(groups.POST, 'POST', clientGroups(client), { body });
    expect(created.status).toBe(201);
    return created.data as { group_id: string };
  };
  const names = (list: Array<{ full_name: string }>) => list.map((row) => row.full_name);

  it('creates a group with boards and first members, reads it back and lists it', async () => {
    const created = await call(groups.POST, 'POST', clientGroups(), {
      body: { name: 'Approvers', description: 'Sign-off', limits_portal_visibility: true, ticket_scope: 'contact', board_ids: [fx.board], contact_ids: [fx.bob, fx.ann] },
    });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({
      client_id: fx.acme, name: 'Approvers', description: 'Sign-off', limits_portal_visibility: true,
      ticket_scope: 'contact', asset_scope: 'client', project_scope: 'client', service_request_scope: 'contact',
      boards: [{ board_id: fx.board, board_name: 'Support' }], member_count: 2,
    });
    expect(names(created.data.members)).toEqual(['Ann', 'Bob']);
    const rows = await table(fx.tenant, 'client_portal_visibility_group_contacts').where({ group_id: created.data.group_id });
    expect(rows.map((row: any) => row.created_by)).toEqual([fx.editor.user_id, fx.editor.user_id]);

    const read = await call(group.GET, 'GET', `${clientGroups()}/${created.data.group_id}`);
    expect(read).toMatchObject({ status: 200, data: created.data });
    const { members: _members, ...summary } = created.data;
    expect(await call(groups.GET, 'GET', clientGroups())).toMatchObject({ status: 200, data: [summary] });
    expect((await call(groups.GET, 'GET', clientGroups(fx.globex))).data).toEqual([]);
  });

  it('changes only the fields it is sent', async () => {
    const { group_id } = await createGroup({ name: 'Approvers', description: 'Sign-off', limits_portal_visibility: true, ticket_scope: 'contact', board_ids: [fx.board], contact_ids: [fx.ann] });
    const path = `${clientGroups()}/${group_id}`;
    expect((await call(group.PUT, 'PUT', path, { body: { name: 'Managers' } })).data).toMatchObject({
      name: 'Managers', description: 'Sign-off', ticket_scope: 'contact', boards: [{ board_id: fx.board }], member_count: 1,
    });
    expect((await call(group.PUT, 'PUT', path, { body: { board_ids: [], description: null, asset_scope: 'contact' } })).data)
      .toMatchObject({ name: 'Managers', description: null, boards: [], asset_scope: 'contact' });
    expect((await call(group.PUT, 'PUT', path, { body: {} })).status).toBe(400);
  });

  it('stores the service request scope of a group that does not limit, and keeps it when it is not sent', async () => {
    const { group_id } = await createGroup({ name: 'HR', service_request_scope: 'group', ticket_scope: 'contact' });
    const path = `${clientGroups()}/${group_id}`;
    expect((await call(group.GET, 'GET', path)).data).toMatchObject({
      limits_portal_visibility: false, ticket_scope: 'client', service_request_scope: 'group',
    });
    expect((await call(group.PUT, 'PUT', path, { body: { name: 'People' } })).data).toMatchObject({ name: 'People', service_request_scope: 'group' });
    expect((await call(group.PUT, 'PUT', path, { body: { service_request_scope: 'client' } })).data)
      .toMatchObject({ limits_portal_visibility: false, service_request_scope: 'client' });
    expect((await call(group.PUT, 'PUT', path, { body: { service_request_scope: 'everyone' } })).status).toBe(400);
  });

  it('moves, keeps and clears the client’s default, and names it when a delete is refused', async () => {
    const first = (await createGroup({ name: 'First', is_client_default: true })).group_id;
    const second = (await createGroup({ name: 'Second' })).group_id;
    const path = (id: string) => `${clientGroups()}/${id}`;
    const defaults = async () => ((await call(groups.GET, 'GET', clientGroups())).data as any[]).filter((row) => row.is_client_default).map((row) => row.group_id);
    const put = (id: string, body: Record<string, unknown>) => call(group.PUT, 'PUT', path(id), { body });
    expect(await defaults()).toEqual([first]);

    // Not the default itself, so `false` leaves the other group's mark alone.
    expect((await put(second, { is_client_default: false })).data).toMatchObject({ is_client_default: false });
    expect((await put(first, { name: 'Renamed' })).data).toMatchObject({ is_client_default: true });
    expect((await put(second, { is_client_default: true })).data).toMatchObject({ is_client_default: true });
    expect(await defaults()).toEqual([second]);

    expect(await call(group.DELETE, 'DELETE', path(second))).toMatchObject({ status: 409, error: { details: { is_client_default: true, ticket_count: 0 } } });
    expect((await put(second, { is_client_default: false })).status).toBe(200);
    expect(await defaults()).toEqual([]);
    expect((await call(group.DELETE, 'DELETE', path(second))).status).toBe(204);
    expect((await call(groups.POST, 'POST', clientGroups(), { body: { name: 'X', is_client_default: 'yes' } })).status).toBe(400);
  });

  it('manages members without touching their other groups', async () => {
    const first = (await createGroup({ name: 'First', contact_ids: [fx.ann] })).group_id;
    const second = (await createGroup({ name: 'Second' })).group_id;
    const path = `${clientGroups()}/${second}/members`;

    const added = await call(members.POST, 'POST', path, { body: { contact_ids: [fx.ann, fx.bob] } });
    expect(added.status).toBe(200);
    expect(added.data).toEqual([
      expect.objectContaining({ contact_name_id: fx.ann, full_name: 'Ann', is_inactive: false }),
      expect.objectContaining({ contact_name_id: fx.bob, full_name: 'Bob' }),
    ]);
    expect(names((await call(members.POST, 'POST', path, { body: { contact_ids: [fx.ann] } })).data)).toEqual(['Ann', 'Bob']);
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([first, second].sort());

    expect(names((await call(members.PUT, 'PUT', path, { body: { contact_ids: [fx.bob] } })).data)).toEqual(['Bob']);
    expect(names((await call(members.GET, 'GET', path)).data)).toEqual(['Bob']);
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([first]);

    expect((await call(member.DELETE, 'DELETE', `${path}/${fx.bob}`)).status).toBe(204);
    expect((await call(member.DELETE, 'DELETE', `${path}/${fx.bob}`)).status).toBe(404);
    expect((await call(members.PUT, 'PUT', `${clientGroups()}/${first}/members`, { body: { contact_ids: [] } })).data).toEqual([]);
  });

  it('lists and replaces the groups of a contact', async () => {
    const [a, b] = [(await createGroup({ name: 'A', limits_portal_visibility: false })).group_id, (await createGroup({ name: 'B', limits_portal_visibility: true })).group_id];
    const path = `/contacts/${fx.ann}/contact-groups`;
    expect((await call(ofContact.GET, 'GET', path)).data).toEqual([]);
    const both = [{ group_id: a, name: 'A', limits_portal_visibility: false }, { group_id: b, name: 'B', limits_portal_visibility: true }];
    expect(await call(ofContact.PUT, 'PUT', path, { body: { group_ids: [b, a] } })).toMatchObject({ status: 200, data: both });
    expect((await call(ofContact.GET, 'GET', path)).data).toEqual(both);
    expect((await call(ofContact.PUT, 'PUT', path, { body: { group_ids: [b] } })).data).toEqual([both[1]]);
    expect((await call(ofContact.PUT, 'PUT', path, { body: { group_ids: [] } })).data).toEqual([]);
  });

  it('puts contact_groups on contact responses, and removedGroups on a client change', async () => {
    const { group_id } = await createGroup({ name: 'Approvers', limits_portal_visibility: true });
    await setContactGroups(db, fx.tenant, fx.bob, group_id);
    const link = { group_id, name: 'Approvers', limits_portal_visibility: true };
    expect((await call(contact.GET, 'GET', `/contacts/${fx.bob}`)).data.contact_groups).toEqual([link]);
    const listed = (await call(contacts.GET, 'GET', '/contacts?limit=50')).data as any[];
    expect(listed.find((row) => row.contact_name_id === fx.bob).contact_groups).toEqual([link]);
    expect(listed.find((row) => row.contact_name_id === fx.ann).contact_groups).toEqual([]);

    try {
      const moved = await call(contact.PUT, 'PUT', `/contacts/${fx.bob}`, { body: { client_id: fx.globex } });
      expect(moved.status).toBe(200);
      expect(moved.data).toMatchObject({ client_id: fx.globex, contact_groups: [], removedGroups: [{ group_id, name: 'Approvers' }] });
      expect(await contactGroupIds(db, fx.tenant, fx.bob)).toEqual([]);
    } finally {
      await table(fx.tenant, 'contacts').where({ contact_name_id: fx.bob }).update({ client_id: fx.acme });
    }
  });

  it('refuses to delete a group in use unless forced', async () => {
    const { group_id } = await createGroup({ name: 'Approvers', service_request_scope: 'group', contact_ids: [fx.ann] });
    const definition_id = randomUUID();
    await table(fx.tenant, 'service_request_definitions').insert({
      tenant: fx.tenant, definition_id, name: 'New laptop', form_schema: { fields: [] }, execution_provider: 'store-only', execution_config: {},
      form_behavior_provider: 'basic', form_behavior_config: {}, visibility_provider: 'all-authenticated-client-users', visibility_config: {},
      audience: { join: 'or', clauses: [{ path: 'contact.group.id', operator: 'in', value: [group_id] }] },
    });
    const ticket_id = randomUUID();
    await table(fx.tenant, 'tickets').insert({
      tenant: fx.tenant, ticket_id, ticket_number: `CG-${ticket_id.slice(0, 8)}`, title: 'Shared', client_id: fx.acme, contact_group_id: group_id, entered_at: db.fn.now(),
    });
    const path = `${clientGroups()}/${group_id}`;
    const refused = await call(group.DELETE, 'DELETE', path);
    expect(refused.status).toBe(409);
    expect(refused.error.details).toMatchObject({
      limits_portal_visibility: false, service_request_scope: 'group',
      members: [{ contact_name_id: fx.ann, full_name: 'Ann' }], hidden_member_count: 0, ticket_count: 1,
      service_requests: [{ definition_id, name: 'New laptop', left_without_audience: true }],
    });

    expect((await call(group.DELETE, 'DELETE', `${path}?force=true`)).status).toBe(204);
    expect((await call(group.GET, 'GET', path)).status).toBe(404);
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([]);
    expect(JSON.stringify((await table(fx.tenant, 'service_request_definitions').where({ definition_id }).first('audience')).audience)).not.toContain(group_id);

    expect(await table(fx.tenant, 'tickets').where({ ticket_id }).first('contact_group_id')).toEqual({ contact_group_id: null });

    const unused = await createGroup({ name: 'Unused' });
    expect((await call(group.DELETE, 'DELETE', `${clientGroups()}/${unused.group_id}`)).status).toBe(204);
  });

  it('answers 409 for a taken name and 400 for ids of another client or a bad payload', async () => {
    const { group_id } = await createGroup({ name: 'Approvers' });
    const foreign = (await createGroup({ name: 'Approvers' }, fx.globex)).group_id;
    expect((await call(groups.POST, 'POST', clientGroups(), { body: { name: 'Approvers' } })).status).toBe(409);

    const wrongContact = await call(members.POST, 'POST', `${clientGroups()}/${group_id}/members`, { body: { contact_ids: [fx.ann, fx.eve] } });
    expect(wrongContact).toMatchObject({ status: 400, error: { details: { contact_ids: [fx.eve] } } });
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([]);
    const wrongGroup = await call(ofContact.PUT, 'PUT', `/contacts/${fx.ann}/contact-groups`, { body: { group_ids: [group_id, foreign] } });
    expect(wrongGroup).toMatchObject({ status: 400, error: { details: { group_ids: [foreign] } } });
    // A create that names a foreign member leaves no group behind.
    expect((await call(groups.POST, 'POST', clientGroups(), { body: { name: 'Half', contact_ids: [fx.eve] } })).status).toBe(400);
    expect((await call(groups.GET, 'GET', clientGroups())).data).toHaveLength(1);

    expect((await call(groups.POST, 'POST', clientGroups(), { body: { name: 'X', board_ids: [randomUUID()], limits_portal_visibility: true } })).status).toBe(400);
    expect((await call(groups.POST, 'POST', clientGroups(), { body: { name: '  ' } })).status).toBe(400);
    expect((await call(members.POST, 'POST', `${clientGroups()}/${group_id}/members`, { body: { contact_ids: [] } })).status).toBe(400);
    expect((await call(group.GET, 'GET', `${clientGroups()}/not-a-uuid`)).status).toBe(400);
  });

  it('answers 404 for what the path does not reach', async () => {
    const foreign = (await createGroup({ name: 'Globex group' }, fx.globex)).group_id;
    const otherTenant = await seedTenant();
    for (const [handler, method, path, body] of [
      [groups.GET, 'GET', clientGroups(randomUUID())],
      [groups.GET, 'GET', clientGroups(otherTenant.acme)],
      [groups.POST, 'POST', clientGroups(otherTenant.acme), { name: 'X' }],
      [group.GET, 'GET', `${clientGroups()}/${foreign}`],
      [group.PUT, 'PUT', `${clientGroups()}/${foreign}`, { name: 'X' }],
      [group.DELETE, 'DELETE', `${clientGroups()}/${foreign}?force=true`],
      [members.GET, 'GET', `${clientGroups()}/${foreign}/members`],
      [members.PUT, 'PUT', `${clientGroups()}/${foreign}/members`, { contact_ids: [] }],
      [ofContact.GET, 'GET', `/contacts/${otherTenant.ann}/contact-groups`],
      [ofContact.PUT, 'PUT', `/contacts/${randomUUID()}/contact-groups`, { group_ids: [] }],
    ] as Array<[Handler, string, string, unknown?]>) {
      expect((await call(handler, method, path, { body })).status, `${method} ${path}`).toBe(404);
    }
  });

  it('needs contact:read to read and contact:update to write', async () => {
    const { group_id } = await createGroup({ name: 'Approvers', contact_ids: [fx.ann] });
    const path = `${clientGroups()}/${group_id}`;
    const reads: Array<[Handler, string]> = [
      [groups.GET, clientGroups()], [group.GET, path], [members.GET, `${path}/members`], [ofContact.GET, `/contacts/${fx.ann}/contact-groups`],
    ];
    const writes: Array<[Handler, string, string, unknown?]> = [
      [groups.POST, 'POST', clientGroups(), { name: 'X' }], [group.PUT, 'PUT', path, { name: 'X' }], [group.DELETE, 'DELETE', `${path}?force=true`],
      [members.POST, 'POST', `${path}/members`, { contact_ids: [fx.bob] }], [members.PUT, 'PUT', `${path}/members`, { contact_ids: [] }],
      [member.DELETE, 'DELETE', `${path}/members/${fx.ann}`], [ofContact.PUT, 'PUT', `/contacts/${fx.ann}/contact-groups`, { group_ids: [] }],
    ];
    for (const [handler, url] of reads) {
      expect((await call(handler, 'GET', url, { key: reader })).status, url).toBe(200);
      expect((await call(handler, 'GET', url, { key: nobody })).status, url).toBe(403);
      expect((await call(handler, 'GET', url, { key: 'wrong' })).status, url).toBe(401);
    }
    for (const [handler, method, url, body] of writes) {
      expect((await call(handler, method, url, { body, key: reader })).status, `${method} ${url}`).toBe(403);
    }
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([group_id]);
  });

  it('keeps a caller limited to some clients inside them', async () => {
    const acmeGroup = (await createGroup({ name: 'Acme group' })).group_id;
    const globexGroup = (await createGroup({ name: 'Globex group', contact_ids: [fx.eve] }, fx.globex)).group_id;
    expect((await call(groups.GET, 'GET', clientGroups(), { key: acmeOnly })).data).toHaveLength(1);
    expect((await call(groups.GET, 'GET', clientGroups(fx.globex), { key: acmeOnly })).status).toBe(404);
    expect((await call(group.DELETE, 'DELETE', `${clientGroups(fx.globex)}/${globexGroup}?force=true`, { key: acmeOnly })).status).toBe(404);
    expect((await call(ofContact.PUT, 'PUT', `/contacts/${fx.eve}/contact-groups`, { body: { group_ids: [] }, key: acmeOnly })).status).toBe(404);
    expect((await call(members.POST, 'POST', `${clientGroups()}/${acmeGroup}/members`, { body: { contact_ids: [fx.eve] }, key: acmeOnly })).status).toBe(400);
    expect(await contactGroupIds(db, fx.tenant, fx.eve)).toEqual([globexGroup]);
  });

  it('counts the members a caller may not see, and never removes them', async () => {
    const { group_id } = await createGroup({ name: 'Approvers', contact_ids: [fx.ann] });
    const path = `${clientGroups()}/${group_id}`;
    const key = globexContactsOnly;
    expect((await call(group.GET, 'GET', path, { key })).data).toMatchObject({ member_count: 1, members: [] });
    expect(await call(members.PUT, 'PUT', `${path}/members`, { body: { contact_ids: [] }, key })).toMatchObject({ status: 200, data: [] });
    expect((await call(member.DELETE, 'DELETE', `${path}/members/${fx.ann}`, { key })).status).toBe(404);
    expect((await call(group.DELETE, 'DELETE', path, { key })).error.details).toMatchObject({ members: [], hidden_member_count: 1 });
    expect(await contactGroupIds(db, fx.tenant, fx.ann)).toEqual([group_id]);
  });
});
