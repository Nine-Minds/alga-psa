const { addWidenedCheckNotValid } = require('./utils/widenCheckIn.cjs');

// quote_decisions.method may now be 'external': a quote ordered in an outside quoting tool and
// imported already accepted (packages/billing orderedQuoteImport). Step 1 of 3: the replacement
// CHECK is added NOT VALID beside the old one; the allowed list is built from the live constraint.
// 20261217130100 validates it and only then drops the old constraint.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await addWidenedCheckNotValid(knex, {
    table: 'quote_decisions',
    name: 'quote_decisions_method_check',
    column: 'method',
    add: ['external'],
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('quote_decisions'))) return;
  await knex.raw('ALTER TABLE quote_decisions DROP CONSTRAINT IF EXISTS quote_decisions_method_check_v2');
};
