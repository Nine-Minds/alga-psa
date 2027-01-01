'use strict';

const { cutoverSoftwareInstallations } = require('./utils/softwareInstallationCutover.cjs');

exports.config = { transaction: true };

exports.up = async function up(knex) {
  await knex.raw("SET LOCAL lock_timeout = '5s'");

  const { rows: [features] } = await knex.raw(`
    SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'citus')
      AND to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS citus
  `);
  if (features.citus) {
    const { rows: [distribution] } = await knex.raw(`
      SELECT p.colocationid, p.partmethod, column_to_column_name(p.logicalrelid, p.partkey) AS distribution_column,
        pg_relation_size(p.logicalrelid) AS parent_heap_bytes,
        (SELECT count(*) FROM pg_dist_partition AS parent
         WHERE parent.logicalrelid IN ('public.assets'::regclass, 'public.software_catalog'::regclass)
           AND parent.colocationid = p.colocationid AND parent.partmethod = 'h'
           AND column_to_column_name(parent.logicalrelid, parent.partkey) = 'tenant') AS colocated_parents
      FROM pg_dist_partition AS p WHERE p.logicalrelid = 'public.asset_software'::regclass
    `);
    if (distribution) {
      if (distribution.partmethod !== 'h' || distribution.distribution_column !== 'tenant'
        || Number(distribution.colocated_parents) !== 2) {
        throw new Error('asset_software must be colocated by tenant with assets and software_catalog');
      }
      console.log(`asset_software coordinator heap bytes before DDL: ${distribution.parent_heap_bytes}`);
      await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    }
  }

  await knex.raw('ALTER TABLE public.assets ADD COLUMN IF NOT EXISTS software_inventory_observed_at timestamptz');
  // DDL defaults backfill both visible shard rows and any stale coordinator heap.
  // The old PK already guarantees each legacy key is unique within its scope.
  await knex.raw(`
    ALTER TABLE public.asset_software
      ADD COLUMN IF NOT EXISTS install_id uuid NOT NULL DEFAULT gen_random_uuid(),
      ADD COLUMN IF NOT EXISTS install_key varchar(67) NOT NULL DEFAULT 'legacy',
      ADD COLUMN IF NOT EXISTS inventory_source varchar(32),
      ADD COLUMN IF NOT EXISTS architecture text,
      ADD COLUMN IF NOT EXISTS last_installed_at timestamptz,
      ADD COLUMN IF NOT EXISTS installation_write_toggle boolean NOT NULL DEFAULT false
  `);
  await knex.raw(`
    ALTER TABLE public.asset_software DROP CONSTRAINT IF EXISTS asset_software_install_key_unique
  `);
  await knex.raw(`
    ALTER TABLE public.asset_software
      ADD CONSTRAINT asset_software_install_key_unique UNIQUE (tenant, asset_id, software_id, install_key)
  `);
  // Keep the old conflict target and defaults during the deployment overlap.
  // A new writer must wait for the switch below, or the operator's, before it can claim a row.
  await knex.raw('ALTER TABLE public.asset_software DROP CONSTRAINT IF EXISTS asset_software_legacy_writers_check');
  // migration-lint: allow 2 - Existing rows satisfy the check by the defaults installed under this migration's table lock; enforce the staging invariant before committing the expansion.
  await knex.raw(`
    ALTER TABLE public.asset_software ADD CONSTRAINT asset_software_legacy_writers_check
    CHECK (install_key = 'legacy' AND NOT installation_write_toggle AND inventory_source IS NULL)
  `);

  await knex.raw(`
    CREATE OR REPLACE VIEW public.v_asset_software_details AS
    SELECT asw.tenant, asw.asset_id, a.name AS asset_name, a.asset_type,
      a.client_id, c.client_name, sc.software_id, sc.name AS software_name,
      sc.publisher, sc.normalized_name, sc.category, sc.software_type,
      sc.is_managed, sc.is_security_relevant, asw.version, asw.install_date,
      asw.install_path, asw.size_bytes, asw.first_seen_at, asw.last_seen_at,
      asw.is_current, asw.uninstalled_at, asw.install_id, asw.architecture,
      COALESCE(asw.last_installed_at, asw.first_seen_at) AS last_installed_at
    FROM public.asset_software asw
    JOIN public.software_catalog sc ON sc.tenant = asw.tenant AND sc.software_id = asw.software_id
    JOIN public.assets a ON a.tenant = asw.tenant AND a.asset_id = asw.asset_id
    LEFT JOIN public.clients c ON c.tenant = a.tenant AND c.client_id = a.client_id
  `);

  // With no installed software there are no rows for an old writer to race, so switch now. The table
  // changes above hold its exclusive lock until commit. On Citus this reads the shards, so rows left
  // in the coordinator's parent heap do not count. Otherwise an operator runs the switch after
  // draining old writers (server/scripts/cutover-software-installations.cjs).
  const { rows: [installs] } = await knex.raw('SELECT EXISTS (SELECT 1 FROM public.asset_software) AS present');
  if (!installs.present) await cutoverSoftwareInstallations(knex);
};

exports.down = async function down() {
  throw new Error('Software installation identity is forward-only. Restore a pre-cutover backup before new writers run.');
};
