/** The contact list export on a real database: what the filters of the list put into the file, and in what order. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { captureExports, openExport, runExport, temporaryStorage } from '../../../../test-utils/recordsExportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', provider: null as any }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: async () => ref.knex,
  createTenantKnex: async (tenant?: string) => ({ knex: ref.knex, tenant: tenant ?? ref.tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ref.provider },
}));

import { contactListExport } from '@alga-psa/clients/lib/recordsExport/contactListExport';
import { getLatestRecordsExport } from '@alga-psa/jobs/lib/migrations/recordsExport/service';

describe('contact list export', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let withoutTags: string;
  let storage: ReturnType<typeof temporaryStorage>;
  const id = { acme: randomUUID(), globex: randomUUID(), bulk: randomUUID(), ada: randomUUID(), bob: randomUUID(), cy: randomUUID(), dee: randomUUID() };

  const read = (filters: Record<string, unknown>, user = userId) =>
    openExport(db, contactListExport, { user_id: user, tenant }, { filters: { status: 'all', ...filters } });
  const names = async (filters: Record<string, unknown>, user = userId) => (await read(filters, user)).rows.map((row) => row.full_name);
  const ofBoth = { clientIds: [id.acme, id.globex] };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Contact export ${randomUUID().slice(0, 8)}`);
    ref.tenant = tenant;
    storage = temporaryStorage();
    ref.provider = storage.provider;
    captureExports();
    userId = await createUser(db, tenant);
    withoutTags = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, userId, ['contact', 'tag', 'client'].map((resource) => ({ resource, action: 'read' })));
    await grantUserPermissions(db, tenant, withoutTags, [{ resource: 'contact', action: 'read' }]);

    const client = { tenant, billing_cycle: 'monthly', is_tax_exempt: false };
    await db('clients').insert([
      { ...client, client_id: id.acme, client_name: 'Acme' },
      { ...client, client_id: id.globex, client_name: 'Globex' },
      { ...client, client_id: id.bulk, client_name: 'Bulk' },
    ]);
    const contact = { tenant, is_inactive: false };
    await db('contacts').insert([
      { ...contact, contact_name_id: id.ada, full_name: 'Ada', email: 'ada@example.com', client_id: id.globex, role: 'CTO', notes: 'Line one\nline "two"', work_arrangement: 'hybrid' },
      { ...contact, contact_name_id: id.bob, full_name: 'Bob', email: 'bob@example.com', client_id: id.acme },
      { ...contact, contact_name_id: id.cy, full_name: 'Cy', email: 'cy@example.com', client_id: id.acme, is_inactive: true },
      { ...contact, contact_name_id: id.dee, full_name: 'Dee', email: 'dee@example.com', client_id: null },
    ]);
    const phone = { tenant, canonical_type: 'work', is_default: true, display_order: 0 };
    await db('contact_phone_numbers').insert([
      { ...phone, contact_phone_number_id: randomUUID(), contact_name_id: id.ada, phone_number: '900-1000' },
      { ...phone, contact_phone_number_id: randomUUID(), contact_name_id: id.bob, phone_number: '100-9000' },
    ]);
    const locations = { warehouse: randomUUID(), office: randomUUID() };
    const location = { tenant, client_id: id.globex, address_line1: '1 Main', city: 'Town', country_code: 'US', country_name: 'United States', is_active: true };
    await db('client_locations').insert([
      { ...location, location_id: locations.warehouse, location_name: 'Warehouse', is_default: false },
      { ...location, location_id: locations.office, location_name: 'Office, main', is_default: true },
    ]);
    await db('contact_locations').insert([
      { tenant, contact_name_id: id.ada, location_id: locations.warehouse, is_primary: true },
      { tenant, contact_name_id: id.ada, location_id: locations.office, is_primary: false },
    ]);
    for (const text of ['vip', 'board']) {
      const tag_id = randomUUID();
      await db('tag_definitions').insert({ tenant, tag_id, tag_text: text, tagged_type: 'contact' });
      await db('tag_mappings').insert({ tenant, mapping_id: randomUUID(), tag_id, tagged_id: id.ada, tagged_type: 'contact' });
    }
  }, 900_000);
  afterAll(async () => {
    await db?.destroy();
    storage?.remove();
  });

  it('writes the columns the contact import reads back', async () => {
    const { record, headers, rows } = await runExport(db, storage.basePath, { tenant, userId, source: 'contacts', params: { filters: { status: 'active', clientIds: [id.globex] } } });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { contacts: 1 } });
    expect(headers).toEqual(['full_name', 'email', 'primary_email_type', 'additional_email_addresses', 'phone_number', 'client', 'role', 'notes', 'tags',
      'work_arrangement', 'locations', 'primary_location']);
    expect(rows[0]).toMatchObject({
      full_name: 'Ada', email: 'ada@example.com', phone_number: '900-1000', client: 'Globex', role: 'CTO', notes: 'Line one\nline "two"',
      tags: 'board, vip', work_arrangement: 'hybrid', primary_location: 'Warehouse',
    });
    expect(rows[0].locations.split('; ').sort()).toEqual(['Office, main', 'Warehouse']);
  });

  it('holds what the filters show', async () => {
    expect(await names({})).toEqual(['Ada', 'Bob', 'Cy', 'Dee']);
    expect(await names({ status: 'active' })).toEqual(['Ada', 'Bob', 'Dee']);
    expect(await names({ status: 'inactive' })).toEqual(['Cy']);
    expect(await names({ clientIds: [id.acme] })).toEqual(['Bob', 'Cy']);
    expect(await names({ clientIds: ['not-an-id'] })).toEqual([]);
    expect(await names({ tags: ['vip'] })).toEqual(['Ada']);
    expect(await names({ search: 'acme' })).toEqual(['Bob', 'Cy']);
    expect(await names({ search: '9001000' })).toEqual(['Ada']);
  });

  it.each([
    ['email', 'desc', ['Cy', 'Bob', 'Ada']],
    ['client_name', 'asc', ['Bob', 'Cy', 'Ada']],
    ['phone_number', 'desc', ['Ada', 'Bob', 'Cy']],
    ['primaryLocation', 'asc', ['Ada', 'Bob', 'Cy']],
    ['nonsense', 'desc', ['Cy', 'Bob', 'Ada']],
  ])('keeps the order of the list by %s', async (sortBy, sortDirection, expected) => {
    expect(await names({ ...ofBoth, sortBy, sortDirection })).toEqual(expected);
  });

  it('shows no tags to a reader who may not read them, and finds nothing by them', async () => {
    expect((await read({ clientIds: [id.globex] }, withoutTags)).rows[0].tags).toBe('');
    expect(await names({ tags: ['vip'] }, withoutTags)).toEqual([]);
  });

  it('keeps the contact list of one client apart from the list of all', async () => {
    const run = (params: object) => runExport(db, storage.basePath, { tenant, userId, source: 'contacts', params: { filters: { status: 'all' }, ...params } });
    const latest = async (subjectId?: string) => (await getLatestRecordsExport(
      db, tenant, { user_id: userId, tenant, user_type: 'internal', roles: [] } as any, 'contacts', subjectId))?.exportJobId;
    const whole = await run({ filters: { status: 'all', clientIds: [id.globex, id.acme] } });
    const acme = await run({ clientId: id.acme, filters: { status: 'all', clientIds: [id.globex] } });
    expect(acme.rows.map((row) => row.full_name)).toEqual(['Bob', 'Cy']);
    expect([whole.record, acme.record].map((record) => record.artifacts[0].fileName)).toEqual(['contacts.csv', 'contacts-Acme.csv']);
    // A reader who may not open clients is not told the name of one.
    const nameless = await runExport(db, storage.basePath, { tenant, userId: withoutTags, source: 'contacts', params: { clientId: id.acme, filters: { status: 'all' } } });
    expect([nameless.record.artifacts[0].fileName, nameless.record.request?.subject]).toEqual(['contacts.csv', { id: id.acme, name: null }]);
    expect([await latest(), await latest(id.acme), await latest(id.globex)]).toEqual([whole.exportJobId, acme.exportJobId, undefined]);
  });

  it('refuses a request without filters', async () => {
    await expect(openExport(db, contactListExport, { user_id: userId, tenant }, {})).rejects.toMatchObject({ recordsExportRefusal: 'INVALID' });
  });

  it('writes a list of more than 10,000 contacts whole', async () => {
    await db.raw(`
      INSERT INTO contacts (tenant, contact_name_id, full_name, email, client_id, is_inactive)
      SELECT ?::uuid, gen_random_uuid(), 'Bulk ' || lpad(n::text, 6, '0'), 'bulk' || n || '@example.com', ?::uuid, false
      FROM generate_series(1, 10500) n`, [tenant, id.bulk]);
    const { record, rows } = await runExport(db, storage.basePath, {
      tenant, userId, source: 'contacts', params: { filters: { status: 'all', clientIds: [id.bulk], sortBy: 'email', sortDirection: 'asc' } },
    });
    expect(record).toMatchObject({ state: 'completed', rowCounts: { contacts: 10500 } });
    expect(new Set(rows.map((row) => row.full_name)).size).toBe(10500);
    await db('contacts').where({ tenant, client_id: id.bulk }).delete();
  }, 300_000);
});
