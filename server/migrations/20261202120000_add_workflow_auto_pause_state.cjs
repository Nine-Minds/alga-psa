// Auto-pause on failure was stored but never enforced. Enforcement needs to
// record why a workflow was paused, and from which point failures count, so a
// resumed workflow is not paused again by the failures that paused it.
exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('workflow_definitions', 'auto_paused_at'))) {
    await knex.schema.alterTable('workflow_definitions', (table) => {
      table.timestamp('auto_paused_at', { useTz: true });
    });
  }
  if (!(await knex.schema.hasColumn('workflow_definitions', 'auto_pause_details'))) {
    await knex.schema.alterTable('workflow_definitions', (table) => {
      table.jsonb('auto_pause_details');
    });
  }
  if (!(await knex.schema.hasColumn('workflow_definitions', 'auto_pause_eval_from'))) {
    await knex.schema.alterTable('workflow_definitions', (table) => {
      table.timestamp('auto_pause_eval_from', { useTz: true });
    });
  }
};

exports.down = async function (knex) {
  await knex.schema.alterTable('workflow_definitions', (table) => {
    table.dropColumn('auto_pause_eval_from');
    table.dropColumn('auto_pause_details');
    table.dropColumn('auto_paused_at');
  });
};
