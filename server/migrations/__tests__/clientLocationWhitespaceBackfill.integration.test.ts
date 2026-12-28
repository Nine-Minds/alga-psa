import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { expect, it } from 'vitest';
import { formatRestLocationAddress, selectLocationAddressParts } from '../../src/lib/api/services/locationAddress';

const require = createRequire(import.meta.url);
const migration = require('../20261227160000_backfill_client_location_whitespace_optionals_to_null.cjs') as {
  up: (trx: Knex.Transaction) => Promise<void>;
};

it('cleans only blank optionals across tenants and leaves the second run with nothing to update', async () => {
  const db = knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN,
      database: 'postgres',
    },
  });

  try {
    await db.transaction(async (trx) => {
      await trx.raw(`
        CREATE TEMP TABLE client_locations (
          tenant uuid NOT NULL,
          location_id uuid NOT NULL,
          address_line1 text NOT NULL,
          city text NOT NULL,
          country_name text NOT NULL,
          location_name text,
          address_line2 text,
          address_line3 text,
          state_province text,
          postal_code text,
          region_code text,
          notes text,
          PRIMARY KEY (tenant, location_id)
        ) ON COMMIT DROP
      `);

      const tenant = randomUUID();
      const secondTenant = randomUUID();
      const required = {
        address_line1: '2315 W Ayleen St',
        city: 'Tampa',
        country_name: 'United States',
      };
      const legacy = {
        tenant,
        location_id: randomUUID(),
        ...required,
        location_name: ' ',
        address_line2: '\t',
        address_line3: '\n',
        state_province: ' \t\n ',
        postal_code: '33612',
        region_code: '\r',
        notes: '',
      };
      const meaningful = {
        tenant: secondTenant,
        location_id: legacy.location_id,
        ...required,
        location_name: ' Warehouse ',
        address_line2: null,
        address_line3: ' Suite 4 ',
        state_province: 'FL',
        postal_code: '\t\n',
        region_code: 'TAMPA',
        notes: ' Loading dock ',
      };
      const requiredWhitespace = {
        ...legacy,
        tenant: secondTenant,
        location_id: randomUUID(),
        city: '\t',
      };
      await trx('client_locations').insert([legacy, meaningful, requiredWhitespace]);

      const address = async (row: { tenant: string; location_id: string }) => {
        const { location_address_parts } = await trx('client_locations as cl')
          .select(selectLocationAddressParts(trx))
          .where({ tenant: row.tenant, location_id: row.location_id })
          .first();
        return formatRestLocationAddress(location_address_parts);
      };
      expect(await address(legacy)).toBe('2315 W Ayleen St, Tampa, 33612, United States');
      expect(await address(meaningful)).toBe('2315 W Ayleen St, Suite 4, Tampa, FL, United States');

      await migration.up(trx);
      const read = (row: { tenant: string; location_id: string }) =>
        trx('client_locations').where({ tenant: row.tenant, location_id: row.location_id }).first();
      expect(await read(legacy)).toEqual({
        ...legacy,
        location_name: null,
        address_line2: null,
        address_line3: null,
        state_province: null,
        region_code: null,
        notes: null,
      });
      expect(await read(meaningful)).toEqual({ ...meaningful, postal_code: null });
      expect(await read(requiredWhitespace)).toMatchObject({ city: '\t' });

      const rowVersions = () => trx('client_locations').select('tenant', 'location_id', 'ctid').orderBy(['tenant', 'location_id']);
      const versions = await rowVersions();
      await migration.up(trx);
      expect(await rowVersions()).toEqual(versions);
    });
  } finally {
    await db.destroy();
  }
});
