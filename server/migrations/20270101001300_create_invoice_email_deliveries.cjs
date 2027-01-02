const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

const TABLE = 'invoice_email_deliveries';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('invoice_id').notNullable();
      table.uuid('operation_key').notNullable();
      table.text('recipient').notNullable();
      table.string('request_fingerprint', 64).notNullable();
      table.timestamp('invoice_finalized_at', { useTz: true }).notNullable();
      table.string('state', 16).notNullable().defaultTo('pending');
      table.integer('attempts').notNullable().defaultTo(0);
      table.text('last_error');
      table.text('error_code');
      table.boolean('requires_reconciliation').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('completed_at', { useTz: true });
      table.primary(['tenant', 'invoice_id', 'operation_key', 'recipient']);
      table.check("state IN ('pending', 'sending', 'sent', 'failed')", [], `${TABLE}_state_check`);
    });
  }

  await ensureTenantDistribution(knex, TABLE);
  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_invoice_foreign`,
    columns: ['tenant', 'invoice_id'],
    referencedTable: 'invoices',
    referencedColumns: ['tenant', 'invoice_id'],
    onDelete: 'CASCADE',
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (await knex(TABLE).first()) {
    throw new Error('Cannot remove retained invoice email deliveries');
  }
  await knex.schema.dropTable(TABLE);
};

exports.config = { transaction: false };
