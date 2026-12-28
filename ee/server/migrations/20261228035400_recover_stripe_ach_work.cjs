exports.up = async (knex) => {
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.jsonb('ach_effects').notNullable().defaultTo(JSON.stringify({}));
    table.timestamp('ach_work_after', { useTz: true });
    table.timestamp('ach_review_at', { useTz: true });
    table.timestamp('ach_parked_method_at', { useTz: true });
  });
  await knex.raw(`CREATE INDEX invoice_autopay_ach_work_idx ON invoice_autopay_attempts
    (tenant, ach_work_after, attempt_id) WHERE is_ach AND (status = 'processing' OR ach_effects <> '{}'::jsonb)`);
};

exports.down = async (knex) => {
  if (await knex('invoice_autopay_attempts').whereRaw("ach_effects <> '{}'::jsonb").first('attempt_id')) {
    throw new Error('Finish outstanding Stripe ACH effects before rolling back the migration');
  }
  await knex.raw('DROP INDEX invoice_autopay_ach_work_idx');
  await knex.schema.alterTable('invoice_autopay_attempts', (table) => {
    table.dropColumns('ach_effects', 'ach_work_after', 'ach_review_at', 'ach_parked_method_at');
  });
};
