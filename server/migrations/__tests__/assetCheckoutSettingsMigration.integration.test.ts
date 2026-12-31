import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require(
  path.resolve(__dirname, '../20261212001449_create_asset_checkout_settings.cjs'),
);

describe('asset_checkout_settings migration (S27 / F016)', () => {
  let db: Knex;
  const existingTenant = randomUUID();
  const postMigrationTenant = randomUUID();

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({
      databaseName: 'asset_checkout_settings_migration_test',
      runSeeds: false,
    });
    await migration.down(db);

    await db('tenants').insert({
      tenant: existingTenant,
      client_name: 'Existing Tenant MSP',
      email: `existing-acs-${existingTenant}@example.com`,
    });
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('creates table, backfills existing tenants with emails/acceptance off, defaults new tenants to receipts on, enforces CHECK constraints, and is idempotent', async () => {
    await migration.up(db);

    expect(await db.schema.hasTable('asset_checkout_settings')).toBe(true);

    // Existing tenant backfilled with emails and acceptance off
    const existingRow = await db('asset_checkout_settings')
      .where({ tenant: existingTenant })
      .first();
    expect(existingRow).toMatchObject({
      tenant: existingTenant,
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
    });

    // Customize the existing tenant row, then re-run migration.up() to verify idempotency
    await db('asset_checkout_settings')
      .where({ tenant: existingTenant })
      .update({
        default_checkout_period_days: 14,
        email_holders_on_checkout: true,
        agreement_text: 'Custom policy',
        agreement_version: 2,
      });

    await migration.up(db);

    const afterRerun = await db('asset_checkout_settings')
      .where({ tenant: existingTenant })
      .first();
    expect(afterRerun).toMatchObject({
      default_checkout_period_days: 14,
      email_holders_on_checkout: true,
      agreement_text: 'Custom policy',
      agreement_version: 2,
    });

    // Tenant inserted post-migration receives column defaults (receipts ON, acceptance OFF)
    await db('tenants').insert({
      tenant: postMigrationTenant,
      client_name: 'New Tenant MSP',
      email: `new-acs-${postMigrationTenant}@example.com`,
    });
    const [newRow] = await db('asset_checkout_settings')
      .insert({ tenant: postMigrationTenant })
      .returning('*');
    expect(newRow).toMatchObject({
      tenant: postMigrationTenant,
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
    });

    // CHECK constraints reject non-positive period, reminder lead, and agreement_version
    await expect(
      db('asset_checkout_settings')
        .where({ tenant: postMigrationTenant })
        .update({ default_checkout_period_days: 0 }),
    ).rejects.toThrow(/asset_checkout_settings_default_period_check/);

    await expect(
      db('asset_checkout_settings')
        .where({ tenant: postMigrationTenant })
        .update({ reminder_lead_days: 0 }),
    ).rejects.toThrow(/asset_checkout_settings_reminder_lead_check/);

    await expect(
      db('asset_checkout_settings')
        .where({ tenant: postMigrationTenant })
        .update({ agreement_version: 0 }),
    ).rejects.toThrow(/asset_checkout_settings_agreement_version_check/);

    // Deleting a tenant cascades to asset_checkout_settings
    await db('tenants').where({ tenant: postMigrationTenant }).delete();
    expect(
      await db('asset_checkout_settings').where({ tenant: postMigrationTenant }),
    ).toHaveLength(0);

    // down and up round-trip cleanly
    await migration.down(db);
    expect(await db.schema.hasTable('asset_checkout_settings')).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable('asset_checkout_settings')).toBe(true);
  });
});
