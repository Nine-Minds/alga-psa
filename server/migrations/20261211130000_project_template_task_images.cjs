// Durable image ownership for template tasks; no descriptions are rewritten.
exports.up = async function (knex) {
  if (await knex.schema.hasTable('project_template_task_images')) return;
  await knex.schema.createTable('project_template_task_images', table => {
    table.uuid('tenant').notNullable();
    table.uuid('template_task_id').notNullable();
    table.uuid('document_id').notNullable();
    table.primary(['tenant', 'template_task_id', 'document_id']);
    table.index(['tenant', 'document_id']);
    table.foreign(['tenant', 'template_task_id'])
      .references(['tenant', 'template_task_id']).inTable('project_template_tasks').onDelete('CASCADE');
    table.foreign(['tenant', 'document_id'])
      .references(['tenant', 'document_id']).inTable('documents').onDelete('RESTRICT');
  });
  const citus = await knex.raw("SELECT 1 FROM pg_extension WHERE extname = 'citus'");
  if (citus.rows.length) {
    await knex.raw("SELECT create_distributed_table('project_template_task_images', 'tenant')");
  }
};
exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('project_template_task_images');
};
