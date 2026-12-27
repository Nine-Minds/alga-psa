'use strict';

/** Activate only after every old software writer has drained. */
async function cutoverSoftwareInstallations(knex) {
  return knex.transaction(async trx => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const { rows: [schema] } = await trx.raw(`
      SELECT to_regclass('public.asset_software') AS installs,
        EXISTS (SELECT FROM pg_extension WHERE extname = 'citus') AS citus
    `);
    if (!schema.installs) throw new Error('Apply the software inventory migrations before cutover');

    // Serialize cutover attempts and wait for in-flight writes before changing constraints.
    if (schema.citus) await trx.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    await trx.raw('LOCK TABLE public.asset_software IN ACCESS EXCLUSIVE MODE');
    const { rows: constraints } = await trx.raw(`
      SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = 'public.asset_software'::regclass
    `);
    const staged = constraints.some(row => row.conname === 'asset_software_legacy_writers_check');
    const expectedKey = staged ? 'PRIMARY KEY (tenant, asset_id, software_id)'
      : 'PRIMARY KEY (tenant, asset_id, software_id, install_id)';
    if (!constraints.some(row => row.definition === expectedKey)
      || !constraints.some(row => row.definition === 'UNIQUE (tenant, asset_id, software_id, install_key)')) {
      throw new Error('Expected the software installation expansion or the installation-level keys');
    }
    if (!staged) {
      const { rows: [guard] } = await trx.raw(`
        SELECT EXISTS (
          SELECT FROM pg_attribute WHERE attrelid = 'public.asset_software'::regclass
            AND attname = 'installation_write_toggle' AND NOT attisdropped
        ) AS has_toggle, (
          SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.asset_software'::regclass
            AND tgname = 'asset_software_installation_writer_guard'
        ) AS trigger_state
      `);
      if (guard.has_toggle && guard.trigger_state === 'O') return;
      if (guard.has_toggle || guard.trigger_state != null) {
        throw new Error('Software installation writer guard is incomplete or disabled');
      }
      // Early deployments already have both installation keys and may contain
      // siblings. Knex has recorded the migration, so upgrade them in place.
      await trx.raw(`
        ALTER TABLE public.asset_software
          ADD COLUMN IF NOT EXISTS installation_write_toggle boolean NOT NULL DEFAULT false
      `);
    }
    const { rows: inbound } = await trx.raw(`
      SELECT conname FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'public.asset_software'::regclass
    `);
    if (inbound.length) throw new Error('Migrate inbound asset_software foreign keys before cutover');

    // This trigger compares only the old and new row, with no worker-local
    // queries, settings, or locks. Citus propagates the trigger to the shards.
    if (schema.citus) await trx.raw("SET LOCAL citus.enable_unsafe_triggers TO on");
    await trx.raw(`
      CREATE FUNCTION public.fence_legacy_software_installation_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.installation_write_toggle IS NOT DISTINCT FROM OLD.installation_write_toggle THEN
          RAISE EXCEPTION 'Software installation updates require an installation-aware writer'
            USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await trx.raw(`
      CREATE TRIGGER asset_software_installation_writer_guard
        BEFORE UPDATE ON public.asset_software FOR EACH ROW
        EXECUTE FUNCTION public.fence_legacy_software_installation_update()
    `);
    if (staged) {
      await trx.raw('ALTER TABLE public.asset_software DROP CONSTRAINT asset_software_legacy_writers_check');
      await trx.raw('ALTER TABLE public.asset_software DROP CONSTRAINT asset_software_pkey');
      await trx.raw(`
        ALTER TABLE public.asset_software
          ADD CONSTRAINT asset_software_pkey PRIMARY KEY (tenant, asset_id, software_id, install_id)
      `);
    }
    await trx.raw('ALTER TABLE public.asset_software ALTER COLUMN install_key DROP DEFAULT');
  });
}

module.exports = { cutoverSoftwareInstallations };
