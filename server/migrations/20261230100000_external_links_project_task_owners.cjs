'use strict';

/**
 * External links on projects, project tasks and task comments.
 *
 * `external_entity_links` gains the two owner columns and `ticket_id` becomes optional, so the same
 * table and the same uniqueness rule serve both record families. A CHECK holds the owner rule: a
 * ticket or comment link belongs to a ticket only, a project link to a project only, and a task or
 * task-comment link to a task plus the project it sits in. EXTERNAL_LINK_OWNER_COLUMNS states the same
 * rule in code; externalLinkOwnerRule.contract.test.ts keeps the two in step.
 *
 * Expand-only. Both checks and both foreign keys are added NOT VALID (no scan under the lock, still
 * enforced on every new or updated row) and validated in 20261230100100. The indexes are built
 * CONCURRENTLY. Every step is guarded, so a rerun completes an interrupted run.
 */

const { addWidenedCheckNotValid } = require('./utils/widenCheckIn.cjs');

const LINKS = 'external_entity_links';
const ENTITY_TYPE_CHECK = {
  table: LINKS,
  name: 'external_entity_links_entity_type_check',
  column: 'entity_type',
  add: ['project', 'project_task', 'project_task_comment'],
};
const OWNER_CHECK = 'external_entity_links_owner_check';
const OWNER_RULE = `CASE entity_type
  WHEN 'ticket' THEN ticket_id IS NOT NULL AND project_id IS NULL AND task_id IS NULL
  WHEN 'comment' THEN ticket_id IS NOT NULL AND project_id IS NULL AND task_id IS NULL
  WHEN 'project' THEN ticket_id IS NULL AND project_id IS NOT NULL AND task_id IS NULL
  WHEN 'project_task' THEN ticket_id IS NULL AND project_id IS NOT NULL AND task_id IS NOT NULL
  WHEN 'project_task_comment' THEN ticket_id IS NULL AND project_id IS NOT NULL AND task_id IS NOT NULL
  ELSE false
END`;
const PROJECT_FKEY = 'external_entity_links_project_fkey';
const TASK_FKEY = 'external_entity_links_task_fkey';
const PROJECT_INDEX = 'external_entity_links_project_idx';
const TASK_INDEX = 'external_entity_links_task_idx';

async function hasConstraint(knex, name) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass`,
    [name, LINKS]
  );
  return rows.length > 0;
}

/** A failed concurrent build leaves an invalid index behind that IF NOT EXISTS would keep. */
async function dropInvalidIndex(knex, name) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = ? AND n.nspname = current_schema() AND NOT i.indisvalid`,
    [name]
  );
  if (rows.length > 0) await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
}

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`ALTER TABLE ${LINKS} ADD COLUMN IF NOT EXISTS project_id uuid NULL, ADD COLUMN IF NOT EXISTS task_id uuid NULL`);
  await knex.raw(`ALTER TABLE ${LINKS} ALTER COLUMN ticket_id DROP NOT NULL`);

  await addWidenedCheckNotValid(knex, ENTITY_TYPE_CHECK);
  if (!(await hasConstraint(knex, OWNER_CHECK))) {
    await knex.raw(`ALTER TABLE ${LINKS} ADD CONSTRAINT ${OWNER_CHECK} CHECK (${OWNER_RULE}) NOT VALID`);
  }

  if (!(await hasConstraint(knex, PROJECT_FKEY))) {
    await knex.raw(
      `ALTER TABLE ${LINKS} ADD CONSTRAINT ${PROJECT_FKEY} FOREIGN KEY (tenant, project_id) REFERENCES projects (tenant, project_id) ON DELETE CASCADE NOT VALID`
    );
  }
  if (!(await hasConstraint(knex, TASK_FKEY))) {
    await knex.raw(
      `ALTER TABLE ${LINKS} ADD CONSTRAINT ${TASK_FKEY} FOREIGN KEY (tenant, task_id) REFERENCES project_tasks (tenant, task_id) ON DELETE CASCADE NOT VALID`
    );
  }

  await dropInvalidIndex(knex, PROJECT_INDEX);
  await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${PROJECT_INDEX} ON ${LINKS} (tenant, project_id) WHERE project_id IS NOT NULL`);
  await dropInvalidIndex(knex, TASK_INDEX);
  await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${TASK_INDEX} ON ${LINKS} (tenant, task_id) WHERE task_id IS NOT NULL`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  // These links have no ticket, so the old shape cannot hold them. Refuse rather than delete somebody's link.
  const { rows } = await knex.raw(`SELECT COUNT(*)::int AS links FROM ${LINKS} WHERE ticket_id IS NULL`);
  if (rows[0].links > 0) {
    throw new Error(
      `Cannot remove project and task links from ${LINKS}: ${rows[0].links} link(s) belong to a project or a task. ` +
        'Remove them first, then re-run the rollback. No links were deleted.'
    );
  }

  for (const name of [PROJECT_INDEX, TASK_INDEX]) await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  for (const name of [PROJECT_FKEY, TASK_FKEY, OWNER_CHECK, ENTITY_TYPE_CHECK.name, `${ENTITY_TYPE_CHECK.name}_v2`]) {
    await knex.raw(`ALTER TABLE ${LINKS} DROP CONSTRAINT IF EXISTS ${name}`);
  }
  await knex.raw(
    `ALTER TABLE ${LINKS} ADD CONSTRAINT ${ENTITY_TYPE_CHECK.name} CHECK (entity_type IN ('ticket', 'comment'))`
  );
  await knex.raw(`ALTER TABLE ${LINKS} ALTER COLUMN ticket_id SET NOT NULL`);
  await knex.raw(`ALTER TABLE ${LINKS} DROP COLUMN IF EXISTS task_id, DROP COLUMN IF EXISTS project_id`);
};

// CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
exports.OWNER_RULE = OWNER_RULE;
