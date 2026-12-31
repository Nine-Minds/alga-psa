// "No image" chosen on a quote line. Without it a line the user wants plain looks the same as one
// whose product had no picture yet, and a quote made from a template could not keep the choice.
// Null and false both mean that nobody asked for it. Conditional, so it can be run again.
const TABLE = 'quote_items';
const COLUMN = 'image_hidden';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.boolean(COLUMN).nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.dropColumn(COLUMN);
  });
};
