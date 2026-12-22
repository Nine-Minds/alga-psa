import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '../20261211010000_create_software_licenses.cjs'));

describe('software_licenses migration (F044)', () => {
  let db: Knex;
  const tenant = randomUUID();
  const clientId = randomUUID();
  const softwareId = randomUUID();
  const vendorId = randomUUID();

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({
      databaseName: 'software_licenses_migration_test',
      runSeeds: false,
    });
    await migration.down(db);

    await db('tenants').insert({
      tenant,
      client_name: 'License Migration Test MSP',
      email: `lic-mig-${tenant}@example.com`,
    });
    await db('clients').insert({
      tenant,
      client_id: clientId,
      client_name: 'Acme Corp',
    });
    await db('software_catalog').insert({
      tenant,
      software_id: softwareId,
      name: 'Microsoft 365 Business Premium',
      publisher: 'Microsoft',
      normalized_name: 'microsoft 365 business premium',
    });
    await db('vendors').insert({
      tenant,
      vendor_id: vendorId,
      vendor_name: 'Pax8',
    });
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('creates software_licenses, is idempotent, enforces constraints and FKs, and round-trips down/up', async () => {
    await migration.up(db);
    // Idempotent re-run
    await migration.up(db);

    expect(await db.schema.hasTable('software_licenses')).toBe(true);

    // No product-key column and no hardcoded currency default
    expect(await db.schema.hasColumn('software_licenses', 'product_key')).toBe(false);
    const colInfo = await db('software_licenses').columnInfo();
    expect(colInfo.purchase_cost_currency.defaultValue).toBeNull();

    // Expected indexes exist
    const indexes = await db.raw<{ rows: Array<{ indexname: string }> }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'software_licenses'`,
    );
    const indexNames = indexes.rows.map((r) => r.indexname);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'software_licenses_pkey',
        'idx_software_licenses_client',
        'idx_software_licenses_software',
        'idx_software_licenses_vendor',
        'idx_software_licenses_expiration',
      ]),
    );

    // Client-owned license with full metadata
    const [clientLicense] = await db('software_licenses')
      .insert({
        tenant,
        name: 'M365 Business Premium',
        client_id: clientId,
        software_id: softwareId,
        manufacturer: 'Microsoft',
        vendor_id: vendorId,
        seats: 25,
        licensed_to_name: 'Acme IT',
        licensed_to_email: 'it@acme.example',
        purchase_date: new Date('2026-01-15T00:00:00Z'),
        purchase_cost: 55000,
        purchase_cost_currency: 'EUR',
        order_number: 'PO-1001',
        expiration_date: new Date('2027-01-15T00:00:00Z'),
        termination_date: null,
        notes: 'Annual renewal',
        reassignable: true,
        requires_acceptance: true,
      })
      .returning('*');

    expect(clientLicense).toMatchObject({
      tenant,
      name: 'M365 Business Premium',
      client_id: clientId,
      software_id: softwareId,
      vendor_id: vendorId,
      seats: 25,
      purchase_cost_currency: 'EUR',
      reassignable: true,
      requires_acceptance: true,
    });
    expect(Number(clientLicense.purchase_cost)).toBe(55000);

    // MSP-internal license with nullable client_id and defaults
    const [mspLicense] = await db('software_licenses')
      .insert({
        tenant,
        name: 'Internal Password Manager',
        client_id: null,
      })
      .returning('*');

    expect(mspLicense).toMatchObject({
      tenant,
      client_id: null,
      seats: 1,
      purchase_cost: null,
      purchase_cost_currency: null,
      reassignable: true,
      requires_acceptance: false,
    });

    // Zero purchase_cost is allowed; negative purchase_cost and non-positive seats are rejected
    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Free OSS Support',
        purchase_cost: 0,
      }),
    ).resolves.toBeDefined();

    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Zero Seats',
        seats: 0,
      }),
    ).rejects.toThrow(/software_licenses_seats_check/);

    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Negative Seats',
        seats: -3,
      }),
    ).rejects.toThrow(/software_licenses_seats_check/);

    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Negative Cost',
        purchase_cost: -1,
      }),
    ).rejects.toThrow(/software_licenses_purchase_cost_check/);

    // Composite FKs reject nonexistent client/software/vendor
    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Bad Client',
        client_id: randomUUID(),
      }),
    ).rejects.toThrow(/software_licenses_client_fk/);

    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Bad Software',
        software_id: randomUUID(),
      }),
    ).rejects.toThrow(/software_licenses_software_fk/);

    await expect(
      db('software_licenses').insert({
        tenant,
        name: 'Bad Vendor',
        vendor_id: randomUUID(),
      }),
    ).rejects.toThrow(/software_licenses_vendor_fk/);

    // Deleting a client cascades to its software_licenses (does not break deleteClient on main)
    const disposableClient = randomUUID();
    await db('clients').insert({
      tenant,
      client_id: disposableClient,
      client_name: 'Disposable Client',
    });
    await db('software_licenses').insert({
      tenant,
      name: 'Disposable License',
      client_id: disposableClient,
    });
    await db('clients').where({ tenant, client_id: disposableClient }).delete();
    expect(await db('software_licenses').where({ tenant, client_id: disposableClient })).toHaveLength(0);

    // down and up round-trip cleanly
    await migration.down(db);
    expect(await db.schema.hasTable('software_licenses')).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable('software_licenses')).toBe(true);
  });
});
