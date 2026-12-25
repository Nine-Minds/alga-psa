// The product picture of a quote line.
//   image_document_id: the document the picture came from.
//   image_file_id: the stored JPEG preview the quote shows. Once set it never changes with the
//   document, so a sent quote keeps its picture; the file is kept while a line uses it.
// No foreign keys: both the document and its files may be deleted while the quote stays.
// Every statement is conditional, so a run that stopped halfway can be repeated.
const TABLE = 'quote_items';
const COLUMNS = ['image_document_id', 'image_file_id'];

exports.up = async function up(knex) {
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn(TABLE, column)) continue;
    await knex.schema.alterTable(TABLE, (t) => {
      t.uuid(column).nullable();
    });
  }
};

exports.down = async function down(knex) {
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn(TABLE, column))) continue;
    await knex.schema.alterTable(TABLE, (t) => {
      t.dropColumn(column);
    });
  }
};
