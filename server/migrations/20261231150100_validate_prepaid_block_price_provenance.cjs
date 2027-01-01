'use strict';

/**
 * Step 2 of 2 for 20261231150000: validates the prepaid block price provenance
 * CHECKs. The scan runs outside a transaction under SHARE UPDATE EXCLUSIVE, so
 * reads and writes of the block configs continue.
 */

const TABLES = [
  'contract_line_prepaid_blocks',
  'contract_template_line_prepaid_blocks',
  'contract_line_preset_prepaid_blocks',
];

exports.config = { transaction: false };

exports.up = async function up(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) {
      continue;
    }
    await knex.raw(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${table}_price_prov_ck`);
    await knex.raw(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${table}_price_prov_pair_ck`);
  }
};

exports.down = async function down() {
  // A validated constraint is not un-validated; 20261231150000 drops it.
};