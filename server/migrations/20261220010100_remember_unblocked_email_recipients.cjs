const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = async function (knex) {
  // Existing entries remain blocked. An explicit unblock of a no-reply address
  // keeps its key so the next automatic insert cannot overwrite that decision.
  await inLockBoundedTransaction(knex, trx => trx.raw(`
    ALTER TABLE email_blocked_recipients
      ADD COLUMN IF NOT EXISTS is_blocked boolean NOT NULL DEFAULT true
  `));
};

exports.down = async function (knex) {
  await inLockBoundedTransaction(knex, async trx => {
    if (!await trx.schema.hasColumn('email_blocked_recipients', 'is_blocked')) return;
    // Older versions treat every row as blocked.
    await trx.raw('DELETE FROM email_blocked_recipients WHERE is_blocked = false');
    await trx.raw('ALTER TABLE email_blocked_recipients DROP COLUMN is_blocked');
  });
};
