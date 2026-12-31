const { tenantDb } = require('./utils/tenantDb.cjs');

const dispatchStates = "'dispatching', 'queued', 'uncertain', 'accepting', 'refusing', 'accepted', 'refused'";

async function replaceStateConstraint(knex, states) {
  // Citus requires ADD CONSTRAINT to be a separate ALTER statement.
  await knex.raw('ALTER TABLE pdf_delivery_attempts DROP CONSTRAINT IF EXISTS pdf_delivery_attempts_state_check');
  await knex.raw(`
    ALTER TABLE pdf_delivery_attempts
      ADD CONSTRAINT pdf_delivery_attempts_state_check CHECK (state IN (${states}))
  `);
}

exports.up = (knex) => replaceStateConstraint(knex, `'prepared', ${dispatchStates}`);

exports.down = async (knex) => {
  // The previous worker can settle a refusal, including release of the reservation.
  await tenantDb(knex, '__migration__').unscoped(
    'pdf_delivery_attempts', 'Convert prepared attempts across tenants so the prior worker can release them',
  ).where({ state: 'prepared' }).update({
    state: 'refusing', cleanup_only: true, failure_reason: 'preflight',
  });
  await replaceStateConstraint(knex, dispatchStates);
};
