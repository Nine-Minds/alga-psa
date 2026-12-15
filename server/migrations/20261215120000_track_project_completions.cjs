/** Keep completion instants independently of deadlines and later reopenings.
 * A row trigger covers UI, API, workflow and import writers transactionally.
 * Legacy deadlines/updated_at are deliberately NOT treated as completion dates.
 */
async function isDistributed(knex) {
  const extension = await knex.raw("SELECT 1 FROM pg_extension WHERE extname = 'citus'");
  if (!extension.rows.length) return false;
  const result = await knex.raw("SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'projects'::regclass");
  return result.rows.length > 0;
}

async function installTrigger(knex, remove = false) {
  const command = `DROP TRIGGER IF EXISTS projects_record_completion ON %s;${remove ? '' : `
    CREATE TRIGGER projects_record_completion BEFORE INSERT OR UPDATE OF status ON %s
      FOR EACH ROW EXECUTE FUNCTION record_project_completion();`}`;
  if (await isDistributed(knex)) {
    // As with the billing-profile guard, Citus needs triggers installed on
    // shard placements. Reapply this migration after a shard rebalance.
    const result = await knex.raw('SELECT * FROM run_command_on_shards(?, ?)', ['projects', command.replaceAll('%s', '%1$s')]);
    const failed = result.rows.find((row) => !row.success);
    if (failed) throw new Error(`Project completion trigger installation failed: ${failed.result}`);
  } else {
    await knex.raw(command.replaceAll('%s', 'projects'));
  }
}

exports.up = async function up(knex) {
  await knex.raw("ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_timestamps timestamptz[] NOT NULL DEFAULT '{}'");
  // Recover only explicit retained domain events. Duplicate deliveries must not
  // create duplicate completions; the report also counts each project once.
  await knex.raw(`
    UPDATE projects p SET completion_timestamps = ARRAY(SELECT DISTINCT unnest(p.completion_timestamps || history.completed))
    FROM (
      SELECT p.tenant, p.project_id,
        array_agg(DISTINCT COALESCE(NULLIF(e.payload->>'changedAt', '')::timestamptz, e.created_at)) AS completed
      FROM projects p
      JOIN workflow_runtime_events e ON e.tenant = p.tenant
        AND e.event_name = 'PROJECT_STATUS_CHANGED'
        AND e.payload->>'projectId' = p.project_id::text
      JOIN statuses ns ON ns.tenant = p.tenant AND ns.status_id::text = e.payload->>'newStatus'
      JOIN statuses os ON os.tenant = p.tenant AND os.status_id::text = e.payload->>'previousStatus'
      WHERE ns.is_closed = true AND COALESCE(os.is_closed, false) = false
      GROUP BY p.tenant, p.project_id
    ) history WHERE history.tenant = p.tenant AND history.project_id = p.project_id
  `);
  await knex.raw(`
    CREATE OR REPLACE FUNCTION record_project_completion() RETURNS trigger AS $$
    DECLARE was_closed boolean := false; now_closed boolean := false;
      status_table text := format('%I.statuses', TG_TABLE_SCHEMA);

    BEGIN
      IF TG_OP = 'INSERT' THEN
        -- A copied project must not inherit another project's completion dates.
        NEW.completion_timestamps := '{}';
      END IF;
      IF TG_TABLE_NAME <> 'projects' THEN
        -- A worker trigger must query the colocated local status shard, not
        -- initiate a nested distributed query against the logical table.
        status_table := format('%I.statuses_%s', TG_TABLE_SCHEMA,
          get_shard_id_for_distribution_column('statuses', NEW.tenant));
      END IF;
      IF TG_OP = 'UPDATE' THEN
        NEW.completion_timestamps := OLD.completion_timestamps;
        IF OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
        EXECUTE format('SELECT COALESCE(is_closed, false) FROM %s WHERE tenant = $1 AND status_id = $2', status_table)
          INTO was_closed USING OLD.tenant, OLD.status;
      END IF;
      EXECUTE format('SELECT COALESCE(is_closed, false) FROM %s WHERE tenant = $1 AND status_id = $2', status_table)
        INTO now_closed USING NEW.tenant, NEW.status;
      IF COALESCE(now_closed, false) AND NOT COALESCE(was_closed, false) THEN
        NEW.completion_timestamps := array_append(NEW.completion_timestamps, statement_timestamp());
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
  await installTrigger(knex);
};
exports.down = async function down(knex) {
  await installTrigger(knex, true);
  await knex.raw('DROP FUNCTION IF EXISTS record_project_completion()');
  await knex.schema.alterTable('projects', (table) => table.dropColumn('completion_timestamps'));
};

// Citus shard trigger installation cannot run inside a transaction.
exports.config = { transaction: false };
