exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('hour_block_time_allocations', 'prepaid_contract_line_id'))) {
    await knex.schema.alterTable('hour_block_time_allocations', (table) => {
      // Snapshot the burn target of a standalone draw without changing the block's ownership.
      table.uuid('prepaid_contract_line_id').nullable();
    });
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('hour_block_time_allocations', 'prepaid_contract_line_id')) {
    await knex.schema.alterTable('hour_block_time_allocations', (table) => {
      table.dropColumn('prepaid_contract_line_id');
    });
  }
};
