'use strict';

const PENDING = 'zoom_phone_pending_media';
const ARTIFACTS = 'telephony_call_artifacts';

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn(PENDING, 'created_at'))) {
    await knex.schema.alterTable(PENDING, (table) => {
      // Existing rows start their retention period now.
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }
  if (!(await knex.schema.hasColumn(ARTIFACTS, 'failure_reason'))) {
    await knex.schema.alterTable(ARTIFACTS, (table) => {
      // Set when a download can never succeed, so it is not tried again.
      table.text('failure_reason').nullable();
    });
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn(ARTIFACTS, 'failure_reason')) {
    await knex.schema.alterTable(ARTIFACTS, (table) => {
      table.dropColumn('failure_reason');
    });
  }
  if (await knex.schema.hasColumn(PENDING, 'created_at')) {
    await knex.schema.alterTable(PENDING, (table) => {
      table.dropColumn('created_at');
    });
  }
};
