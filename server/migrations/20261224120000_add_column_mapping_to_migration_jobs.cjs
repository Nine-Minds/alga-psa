'use strict';

/**
 * Which field each column of an imported spreadsheet goes to, as the user confirmed it before the import started.
 *
 * Written once, when the job is created, so that every attempt to convert the file uses the same mapping. Null on
 * packages, on imports from other systems, and on spreadsheets whose column names decide.
 */
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE migration_jobs ADD COLUMN IF NOT EXISTS column_mapping jsonb');
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE migration_jobs DROP COLUMN IF EXISTS column_mapping');
};
