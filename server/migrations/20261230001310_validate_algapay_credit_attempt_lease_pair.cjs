
'use strict';

// Validate leases separately so existing attempts can be scanned while reads and writes continue.
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE algapay_adjustment_attempts VALIDATE CONSTRAINT algapay_adj_attempt_lease_pair');
};

exports.down = async function down() {
  // 20261229120000 drops the constraint.
};
