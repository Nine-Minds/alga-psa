/**
 * The Contacts list's client filter (alga-2026-0003344) against a real database: only the chosen clients'
 * contacts, inside the caller's tenant, with totals and page clamping taken from the filtered set. Only the
 * session seam (withAuth), the DB handle and the coarse RBAC grant are stood in for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async () => true)),
}));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: async () => true,
}));

import { getContactListOutput, getContactsListPage } from '../../../../packages/clients/src/actions/queryActions';

const HOOK_TIMEOUT = 900_000;

describe('contacts list client filter (real DB)', () => {
  let db: Knex;
  let tenant: string;
  let otherTenant: string;
  const clients = { a: uuidv4(), b: uuidv4(), foreign: uuidv4() };
  const taggedContact = uuidv4();

  const base = { status: 'active' as const, sortBy: 'full_name', sortDirection: 'asc' as const, page: 1, pageSize: 2 };
  const list = async (query: Partial<Parameters<typeof getContactsListPage>[0]>) => {
    const { contacts, totalCount, page } = await getContactsListPage({ ...base, ...query });
    return { names: contacts.map((contact) => contact.full_name), totalCount, page };
  };

  async function insertClient(forTenant: string, id: string, name: string) {
    await db('clients').insert({ tenant: forTenant, client_id: id, client_name: name, billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
  }
  async function insertContact(forTenant: string, name: string, clientId: string | null, extra: Record<string, unknown> = {}) {
    await db('contacts').insert({
      tenant: forTenant, contact_name_id: uuidv4(), full_name: name, client_id: clientId,
      email: `${name.toLowerCase().replace(/ /g, '-')}@example.com`, is_inactive: false, ...extra,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, 'Contact filter');
    otherTenant = await createTenant(db, 'Contact filter other');
    const userId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Una', last_name: 'User' });
    ref.tenant = tenant;
    ref.user = { user_id: userId, user_type: 'internal', tenant, roles: [], email: 'una@example.com' };

    await insertClient(tenant, clients.a, 'Alpha');
    await insertClient(tenant, clients.b, 'Bravo');
    await insertClient(otherTenant, clients.foreign, 'Foreign');
    await insertContact(tenant, 'Ann', clients.a, { contact_name_id: taggedContact, email: 'z-ann@example.com' });
    await insertContact(tenant, 'Bert', clients.a);
    await insertContact(tenant, 'Cleo', clients.a);
    await insertContact(tenant, 'Dora Inactive', clients.a, { is_inactive: true });
    await insertContact(tenant, 'Abe Bravo', clients.b);
    await insertContact(tenant, 'Abel Orphan', null);
    await insertContact(otherTenant, 'Fay Foreign', clients.foreign);

    const tagId = uuidv4();
    await db('tag_definitions').insert({ tenant, tag_id: tagId, tag_text: 'vip', tagged_type: 'contact' });
    await db('tag_mappings').insert({ tenant, mapping_id: uuidv4(), tag_id: tagId, tagged_id: taggedContact, tagged_type: 'contact' });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it.each([
    ['full_name', ['Ann', 'Bert'], ['Cleo']],
    ['email', ['Bert', 'Cleo'], ['Ann']],
  ])('pages and counts only the chosen client, sorted by %s', async (sortBy, first, last) => {
    const query = { clientIds: [clients.a], sortBy };
    expect(await list(query)).toEqual({ names: first, totalCount: 3, page: 1 });
    expect(await list({ ...query, page: 2 })).toEqual({ names: last, totalCount: 3, page: 2 });
    // Past the end of the filtered set: clamped to its last page.
    expect(await list({ ...query, page: 9 })).toEqual({ names: last, totalCount: 3, page: 2 });
  });

  it('returns the union of two clients, and everyone without a filter', async () => {
    expect(await list({ clientIds: [clients.a, clients.b], pageSize: 10 }))
      .toEqual({ names: ['Abe Bravo', 'Ann', 'Bert', 'Cleo'], totalCount: 4, page: 1 });
    expect((await list({ clientIds: [], pageSize: 10 })).totalCount).toBe(5);
  });

  it("returns nothing for another tenant's client or an unusable id", async () => {
    const nothing = { names: [], totalCount: 0, page: 1 };
    expect(await list({ clientIds: [clients.foreign] })).toEqual(nothing);
    expect(await list({ clientIds: ['not-a-uuid'] })).toEqual(nothing);
  });

  it('combines with the status, tag and search filters', async () => {
    expect((await list({ clientIds: [clients.a], status: 'inactive' })).names).toEqual(['Dora Inactive']);
    expect((await list({ clientIds: [clients.a], status: 'all' })).totalCount).toBe(4);
    expect((await list({ clientIds: [clients.a], tags: ['vip'] })).names).toEqual(['Ann']);
    expect((await list({ clientIds: [clients.b], tags: ['vip'] })).totalCount).toBe(0);
    expect((await list({ clientIds: [clients.b], search: 'ab' })).names).toEqual(['Abe Bravo']);
  });

  it('filters print and CSV output the same way', async () => {
    const { contacts, totalCount } = await getContactListOutput({ ...base, clientIds: [clients.a] });
    expect(contacts.map((contact) => contact.full_name)).toEqual(['Ann', 'Bert', 'Cleo']);
    expect(totalCount).toBe(3);
  });
});
