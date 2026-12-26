'use strict';

const { tenantDb } = require('./utils/tenantDb.cjs');

/**
 * Adds `webhooks.legacy_inert_event_types` and backfills pre-existing `asset.*`
 * subscriptions so they remain inert (non-delivering) after `asset.*` events
 * enter the active webhook registry, until an admin explicitly re-saves the
 * webhook's event types (PRD FR-L L3 / F110).
 *
 * Uses per-row tenant-scoped updates rather than function/subquery expressions
 * in UPDATE so the migration is safe on both plain PostgreSQL (CE) and Citus (EE).
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('webhooks'))) {
    return;
  }

  const hasColumn = await knex.schema.hasColumn('webhooks', 'legacy_inert_event_types');

  await knex.raw(`
    ALTER TABLE webhooks
    ADD COLUMN IF NOT EXISTS legacy_inert_event_types text[] NOT NULL DEFAULT '{}'::text[]
  `);

  if (!hasColumn) {
    const rows = await tenantDb(knex, '__migration__')
      .unscoped('webhooks', 'backfill legacy_inert_event_types for pre-existing asset.* subscriptions')
      .select('tenant', 'webhook_id', 'event_types');

    for (const row of rows) {
      const eventTypes = Array.isArray(row.event_types) ? row.event_types : [];
      const legacyAssetEvents = eventTypes.filter(
        (eventType) => typeof eventType === 'string' && eventType.startsWith('asset.'),
      );
      if (legacyAssetEvents.length === 0) {
        continue;
      }

      await tenantDb(knex, row.tenant)
        .table('webhooks')
        .where({ webhook_id: row.webhook_id })
        .update({ legacy_inert_event_types: legacyAssetEvents });
    }
  }
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('webhooks'))) {
    return;
  }

  await knex.raw(`
    ALTER TABLE webhooks
    DROP COLUMN IF EXISTS legacy_inert_event_types
  `);
};
