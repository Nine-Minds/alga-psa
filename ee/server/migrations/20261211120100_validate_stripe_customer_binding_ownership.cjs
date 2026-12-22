// Validate the composite Stripe customer ownership FK that the non-blocking
// backfill (20261031090000 on fresh installs, 20261211120000 on upgrades)
// added NOT VALID. Kept in its own `transaction: false` migration so validation
// runs non-blockingly under PostgreSQL's SHARE UPDATE EXCLUSIVE lock and is
// recorded separately from backfill and constraint creation.
const bindingsMigration = require('./20261031090000_create_stripe_customer_bindings.cjs');
const OWNER_CONSTRAINT = bindingsMigration.ownerConstraint;

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('stripe_customer_bindings_migration'))");

    const citusCatalog = await trx.raw(
      `SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS present`
    );
    if (citusCatalog.rows?.[0]?.present) {
      const isDistributed = await trx.raw(
        "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customers'::regclass AND (partkey IS NOT NULL OR repmodel = 't')) AS present"
      );
      if (isDistributed.rows?.[0]?.present) {
        await trx.raw("SET LOCAL citus.multi_shard_modify_mode = 'sequential'");
      }
    }

    const constraint = await trx.raw(
      "SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = 'stripe_customers'::regclass",
      [OWNER_CONSTRAINT]
    );
    if (constraint.rows.length === 0) {
      throw new Error(`Cannot validate missing Stripe customer ownership constraint ${OWNER_CONSTRAINT}`);
    }
    if (!constraint.rows[0].convalidated) {
      await trx.raw('ALTER TABLE stripe_customers VALIDATE CONSTRAINT stripe_customers_binding_owner_fk');
    }
  });
};

// Validation has nothing to undo; 20261211120000's down drops the trigger and constraint.
exports.down = async function down() {};

exports.config = { transaction: false };
