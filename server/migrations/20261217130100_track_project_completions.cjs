/** Keep completion instants independently of deadlines and later reopenings.
 * The application records new completions (shared/lib/projects/projectCompletion.ts), in the
 * transaction that changes the status. Legacy deadlines/updated_at are deliberately NOT treated
 * as completion dates; only retained PROJECT_STATUS_CHANGED events are recovered.
 */
const BATCH = 1000;
// A recovered event within this distance of a recorded completion is the same completion.
const SAME_COMPLETION_MS = 60 * 1000;

async function isDistributed(knex) {
  const extension = await knex.raw("SELECT 1 FROM pg_extension WHERE extname = 'citus'");
  if (!extension.rows.length) return false;
  const result = await knex.raw("SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'projects'::regclass");
  return result.rows.length > 0;
}

// An earlier development revision of this migration installed a row trigger. Remove it wherever it exists.
async function dropLegacyTrigger(knex) {
  if (await isDistributed(knex)) {
    const result = await knex.raw('SELECT * FROM run_command_on_shards(?, ?)',
      ['projects', 'DROP TRIGGER IF EXISTS projects_record_completion ON %1$s']);
    const failed = result.rows.find((row) => !row.success);
    if (failed) throw new Error(`Dropping the legacy project completion trigger failed: ${failed.result}`);
  } else {
    await knex.raw('DROP TRIGGER IF EXISTS projects_record_completion ON projects');
  }
  await knex.raw('DROP FUNCTION IF EXISTS record_project_completion()');
}

const time = (value) => new Date(value).getTime();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Each statement reads or writes one table for one tenant, so the backfill needs no colocated join
// and every merge commits on its own: it can stop at any point and run again without double counting.
async function backfillTenant(knex, tenant) {
  const { rows: closedRows } = await knex.raw('SELECT status_id::text AS id, COALESCE(is_closed, false) AS closed FROM statuses WHERE tenant = ?', [tenant]);
  const closed = new Map(closedRows.map((row) => [row.id, row.closed]));
  const completions = new Map();
  let lastEventId = null;
  while (true) {
    const { rows } = await knex.raw(`
      SELECT event_id, payload, created_at FROM workflow_runtime_events
      WHERE tenant = ? AND event_name = 'PROJECT_STATUS_CHANGED' AND (?::uuid IS NULL OR event_id > ?::uuid)
      ORDER BY event_id LIMIT ?
    `, [tenant, lastEventId, lastEventId, BATCH]);
    for (const { payload, created_at: createdAt } of rows) {
      const data = typeof payload === 'string' ? JSON.parse(payload) : payload ?? {};
      if (closed.get(String(data.newStatus)) !== true || closed.get(String(data.previousStatus)) !== false) continue;
      const at = data.changedAt ? new Date(data.changedAt) : new Date(createdAt);
      if (Number.isNaN(at.getTime()) || !UUID.test(String(data.projectId))) continue;
      completions.set(data.projectId, [...(completions.get(data.projectId) ?? []), at]);
    }
    if (rows.length < BATCH) break;
    lastEventId = rows[rows.length - 1].event_id;
  }
  for (const [projectId, found] of completions) {
    await knex.transaction(async (trx) => {
      const { rows: [project] } = await trx.raw(
        'SELECT completion_timestamps FROM projects WHERE tenant = ? AND project_id = ?::uuid FOR UPDATE', [tenant, projectId]);
      if (!project) return;
      const merged = [...project.completion_timestamps];
      for (const at of found.sort((a, b) => a - b)) {
        if (!merged.some((known) => Math.abs(time(known) - at.getTime()) < SAME_COMPLETION_MS)) merged.push(at);
      }
      if (merged.length === project.completion_timestamps.length) return;
      merged.sort((a, b) => time(a) - time(b));
      await trx.raw('UPDATE projects SET completion_timestamps = ?::timestamptz[] WHERE tenant = ? AND project_id = ?::uuid',
        [merged.map((at) => new Date(at).toISOString()), tenant, projectId]);
    });
  }
}

exports.up = async function up(knex) {
  await knex.raw("ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_timestamps timestamptz[] NOT NULL DEFAULT '{}'");
  await dropLegacyTrigger(knex);
  const { rows: tenants } = await knex.raw(`
    SELECT DISTINCT tenant FROM workflow_runtime_events WHERE event_name = 'PROJECT_STATUS_CHANGED'
  `);
  for (const { tenant } of tenants) await backfillTenant(knex, tenant);
};

exports.down = async function down(knex) {
  await dropLegacyTrigger(knex);
  await knex.schema.alterTable('projects', (table) => table.dropColumn('completion_timestamps'));
};

// Each recovered project commits separately, and the legacy shard trigger drop cannot run in a transaction.
exports.config = { transaction: false };
