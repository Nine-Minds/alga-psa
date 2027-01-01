exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('service_prices', 'is_retired'))) {
    await knex.schema.alterTable('service_prices', (table) => table.boolean('is_retired').notNullable().defaultTo(false));
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('service_prices', 'is_retired')) {
    await knex.schema.alterTable('service_prices', (table) => table.dropColumn('is_retired'));
  }
};
