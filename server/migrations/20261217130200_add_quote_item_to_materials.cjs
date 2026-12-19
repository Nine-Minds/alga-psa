// ticket_materials / project_materials.quote_item_id: the accepted quote line a material was added
// from (ordered-quote import). Quote conversions skip lines already delivered as materials, so the
// same hardware is never billed twice. No foreign key: quote_items and the material tables can sit
// in different Citus distribution groups, and the column is written only by server code.
const TABLES = ['ticket_materials', 'project_materials'];

exports.up = async function up(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (await knex.schema.hasColumn(table, 'quote_item_id')) continue;
    await knex.schema.alterTable(table, (t) => {
      t.uuid('quote_item_id').nullable();
    });
  }
};

exports.down = async function down(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, 'quote_item_id'))) continue;
    await knex.schema.alterTable(table, (t) => {
      t.dropColumn('quote_item_id');
    });
  }
};
