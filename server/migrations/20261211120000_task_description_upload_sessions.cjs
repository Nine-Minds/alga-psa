exports.up = async function (knex) {
  if (await knex.schema.hasTable('project_task_description_upload_sessions')) return;
  await knex.schema.createTable('project_task_description_upload_sessions', table => {
    table.uuid('tenant').notNullable();
    table.uuid('session_id').notNullable();
    table.uuid('created_by').notNullable();
    table.uuid('phase_id').notNullable();
    table.uuid('task_id').nullable();
    table.uuid('committed_task_id').nullable();
    table.string('state', 16).notNullable().defaultTo('open');
    table.jsonb('document_ids').notNullable().defaultTo('[]');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.check("state IN ('open', 'saved', 'discarded')");
    // Discard closes unused drafts; it never erases an already committed task.
    table.check("state = 'discarded' OR ((state = 'saved') = (committed_task_id IS NOT NULL))");
    table.primary(['tenant', 'session_id']);
    table.index(['tenant', 'created_by', 'state']);
  });
  await knex.raw('CREATE INDEX IF NOT EXISTS task_description_session_documents_idx ON project_task_description_upload_sessions USING gin (document_ids)');
  const citus = await knex.raw("SELECT 1 FROM pg_extension WHERE extname = 'citus'");
  if (citus.rows.length) {
    await knex.raw("SELECT create_distributed_table('project_task_description_upload_sessions', 'tenant')");
  }
};
exports.down = async function (knex) {
  await knex.schema.dropTable('project_task_description_upload_sessions');
};
