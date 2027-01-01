/** The client list export on a real database: the ticked clients or everything the filters show, in the order of the list. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, openExport, runExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any, userId: '' }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (action: any) => (...args: any[]) =>
    action({ user_id: ref.userId, tenant: ref.tenant, user_type: 'internal', roles: [] }, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));

import { getAllClientsPaginated } from '@alga-psa/clients/actions/clientActions';
import { clientListExport } from '@alga-psa/clients/lib/recordsExport/clientListExport';

describe('client list export', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let storage: ReturnType<typeof temporaryStorage>;
  const id = { acme: randomUUID(), globex: randomUUID(), initech: randomUUID() };

  const read = (params: Record<string, unknown>) => openExport(db, clientListExport, { user_id: userId, tenant }, params);
  const names = async (filters: Record<string, unknown>, sort: Record<string, unknown> = {}) =>
    (await read({ mode: 'matching', filters, ...sort })).rows.map((row) => row.client_name);

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Client export ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    storage = temporaryStorage();
    ref.provider = storage.provider;
    captureExports();
    userId = await createUser(db, tenant, { first_name: 'Zed', last_name: 'Manager' });
    ref.userId = userId;
    const other = await createUser(db, tenant, { first_name: 'Amy', last_name: 'Manager' });
    await grantUserPermissions(db, tenant, userId, [{ resource: 'client', action: 'read' }, { resource: 'tag', action: 'read' }]);

    const client = { tenant, billing_cycle: 'monthly', is_tax_exempt: false, lifecycle_status: 'active', is_inactive: false };
    await db('clients').insert([
      { ...client, client_id: id.acme, client_name: 'Acme, Inc.', url: 'https://acme.example', client_type: 'company', notes: 'Big', client_since: '2020-05-01', account_manager_id: userId },
      { ...client, client_id: id.globex, client_name: 'Globex', client_type: 'individual', is_inactive: true, account_manager_id: other },
      { ...client, client_id: id.initech, client_name: 'Initech', client_type: 'company', lifecycle_status: 'prospect' },
    ]);
    const location = { tenant, client_id: id.acme, city: 'Town', state_province: 'NY', postal_code: '10001', country_code: 'US', country_name: 'United States', is_active: true };
    await db('client_locations').insert([
      { ...location, location_id: randomUUID(), location_name: 'Old', address_line1: '0 Old', is_default: false, email: 'old@acme.example' },
      { ...location, location_id: randomUUID(), location_name: 'HQ', address_line1: '1 Main', address_line2: 'Floor 2', is_default: true, email: 'hq@acme.example', phone: '555-0100' },
    ]);
    const tag_id = randomUUID();
    await db('tag_definitions').insert({ tenant, tag_id, tag_text: 'gold', tagged_type: 'client' });
    await db('tag_mappings').insert({ tenant, mapping_id: randomUUID(), tag_id, tagged_id: id.acme, tagged_type: 'client' });
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });

  it('writes the columns the client import reads back, for the ticked clients', async () => {
    const { record, headers, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'clients', params: { mode: 'selected', clientIds: [id.initech, id.acme] },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { clients: 2 } });
    expect(headers).toEqual(['client_name', 'website', 'client_type', 'is_inactive', 'notes', 'client_since', 'tags', 'location_name', 'email',
      'phone_number', 'address_line1', 'address_line2', 'city', 'state_province', 'postal_code', 'country']);
    expect(rows).toEqual([
      {
        client_name: 'Acme, Inc.', website: 'https://acme.example', client_type: 'company', is_inactive: 'false', notes: 'Big', client_since: '2020-05-01',
        tags: 'gold', location_name: 'HQ', email: 'hq@acme.example', phone_number: '555-0100', address_line1: '1 Main', address_line2: 'Floor 2',
        city: 'Town', state_province: 'NY', postal_code: '10001', country: 'United States',
      },
      expect.objectContaining({ client_name: 'Initech', location_name: '', tags: '' }),
    ]);
  });

  it('holds what the filters show when nothing is ticked', async () => {
    expect(await names({})).toEqual(['Acme, Inc.', 'Globex', 'Initech']);
    expect(await names({ statusFilter: 'active' })).toEqual(['Acme, Inc.', 'Initech']);
    expect(await names({ statusFilter: 'inactive' })).toEqual(['Globex']);
    expect(await names({ clientTypeFilter: 'company', lifecycleFilter: 'prospect' })).toEqual(['Initech']);
    expect(await names({ selectedTags: ['gold'] })).toEqual(['Acme, Inc.']);
    expect(await names({ searchTerm: 'glob' })).toEqual(['Globex']);
  });

  it.each(['client_name', 'client_type', 'url', 'address', 'phone_no', 'account_manager_full_name', 'created_at'])(
    'keeps the order of the list by %s', async (sortBy) => {
      for (const sortDirection of ['asc', 'desc'] as const) {
        const page = await getAllClientsPaginated({ page: 1, pageSize: 10, statusFilter: 'all', sortBy, sortDirection }) as any;
        const listed = page.clients.map((client: any) => client.client_name);
        expect(listed).toHaveLength(3);
        // Clients without the value tie; the export breaks a tie by id, so only their set is compared.
        const exported = await names({ statusFilter: 'all' }, { sortBy, sortDirection });
        expect([...exported].sort()).toEqual([...listed].sort());
        if (['client_name', 'account_manager_full_name'].includes(sortBy)) expect(exported).toEqual(listed);
      }
    });

  it('refuses a request that would export nothing or is not one', async () => {
    for (const params of [{}, { mode: 'selected', clientIds: [] }, { mode: 'selected', clientIds: ['x'] }, { mode: 'matching', filters: { statusFilter: 'some' } }]) {
      await expect(read(params)).rejects.toMatchObject({ recordsExportRefusal: 'INVALID' });
    }
  });

  it('writes a list of more than 10,000 clients whole', async () => {
    await db.raw(`
      INSERT INTO clients (tenant, client_id, client_name, billing_cycle, is_tax_exempt, is_inactive, client_type)
      SELECT ?::uuid, gen_random_uuid(), 'Bulk ' || lpad(n::text, 6, '0'), 'monthly', false, false, 'individual' FROM generate_series(1, 10500) n`, [tenant]);
    const { record, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'clients', params: { mode: 'matching', filters: { statusFilter: 'active', clientTypeFilter: 'individual' }, sortBy: 'client_name' },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { clients: 10500 } });
    expect(rows[0].client_name).toBe('Bulk 000001');
    expect(rows.at(-1)!.client_name).toBe('Bulk 010500');
    await db('clients').where({ tenant }).whereLike('client_name', 'Bulk %').delete();
  }, 300_000);
});
