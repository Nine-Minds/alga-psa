import { afterAll, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';

const session = vi.hoisted(() => ({
  tenant: '00000000-0000-0000-0000-000000000001',
  userType: 'internal',
  hasPermission: vi.fn(),
  trx: null as Knex.Transaction | null,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'user-1', user_type: session.userType, tenant: session.tenant }, { tenant: session.tenant }, ...args),
  hasPermission: session.hasPermission,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: session.trx, tenant: session.tenant }),
}));

import { getClientLocationsWithContacts } from './clientLocationActions';

const db = knex({
  client: 'pg',
  connection: {
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER_ADMIN ?? 'postgres',
    password: process.env.DB_PASSWORD_ADMIN,
    database: 'postgres',
  },
});

afterAll(() => db.destroy());

const otherTenant = '00000000-0000-0000-0000-000000000002';
const location = {
  tenant: session.tenant,
  client_id: 'client-1',
  location_id: 'location-1',
  location_name: 'HQ',
  is_active: true,
  is_default: true,
};

async function withLocationFixture(check: (trx: Knex.Transaction) => Promise<void>) {
  session.userType = 'internal';
  session.hasPermission.mockReset().mockResolvedValue(true);
  await db.transaction(async (trx) => {
    session.trx = trx;
    // The action's unqualified table names resolve only to connection-local fixtures.
    await trx.raw(`
      SET LOCAL search_path TO pg_temp;
      CREATE TEMP TABLE client_locations (
        tenant uuid, client_id text, location_id text, location_name text,
        is_active boolean, is_default boolean
      ) ON COMMIT DROP;
      CREATE TEMP TABLE contacts (
        tenant uuid, contact_name_id text, full_name text
      ) ON COMMIT DROP;
      CREATE TEMP TABLE contact_locations (
        tenant uuid, location_id text, contact_name_id text, is_primary boolean
      ) ON COMMIT DROP;
    `);
    await trx('client_locations').insert([
      location,
      { ...location, tenant: otherTenant, location_name: 'Other tenant' },
      { ...location, location_id: 'inactive', is_active: false },
      { ...location, location_id: 'other-client-location', client_id: 'other-client' },
    ]);
    await trx('contacts').insert([
      { tenant: session.tenant, contact_name_id: 'contact-1', full_name: 'Alice Smith' },
      { tenant: otherTenant, contact_name_id: 'contact-1', full_name: 'Other tenant contact' },
    ]);
    await trx('contact_locations').insert([
      { tenant: session.tenant, location_id: 'location-1', contact_name_id: 'contact-1', is_primary: true },
      { tenant: session.tenant, location_id: 'inactive', contact_name_id: 'contact-1', is_primary: true },
      { tenant: otherTenant, location_id: 'location-1', contact_name_id: 'contact-1', is_primary: true },
    ]);
    await check(trx);
  });
}

describe('Manage Locations with PostgreSQL', () => {
  it('returns only active locations and matching contact chips for the authorized tenant and client', async () => {
    await withLocationFixture(async () => {
      await expect(getClientLocationsWithContacts('client-1')).resolves.toEqual({
        locations: [location],
        contactsByLocation: {
          'location-1': [{ contact_name_id: 'contact-1', full_name: 'Alice Smith', is_primary: true }],
        },
      });
    });
  });

  it('returns locations and leaves the transaction usable after PostgreSQL rejects the contact query', async () => {
    await withLocationFixture(async (trx) => {
      await trx.raw('DROP TABLE pg_temp.contacts');

      await expect(getClientLocationsWithContacts('client-1')).resolves.toEqual({
        locations: [location],
        contactsByLocation: {},
      });
      await expect(trx('client_locations').where({ tenant: session.tenant }).first()).resolves.toBeDefined();
    });
  });

  it('omits contact data for a restricted MSP user and denies location reads without client permission', async () => {
    await withLocationFixture(async () => {
      session.hasPermission.mockImplementation(async (_user, resource) => resource === 'client');
      await expect(getClientLocationsWithContacts('client-1')).resolves.toEqual({
        locations: [location],
        contactsByLocation: {},
      });

      session.hasPermission.mockResolvedValue(false);
      await expect(getClientLocationsWithContacts('client-1')).resolves.toEqual(
        expect.objectContaining({ permissionError: expect.any(String) }),
      );

      session.hasPermission.mockResolvedValue(true);
      session.userType = 'client';
      await expect(getClientLocationsWithContacts('client-1')).resolves.toEqual(
        expect.objectContaining({ permissionError: expect.any(String) }),
      );
    });
  });
});
