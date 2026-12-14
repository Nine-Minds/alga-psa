/**
 * Establish a global tenant owner for every Stripe customer id.
 *
 * Global ownership is enforced by a composite foreign key plus (where triggers
 * are supported: PostgreSQL and Citus coordinator-local stripe_customers) a
 * BEFORE INSERT/UPDATE trigger that atomically claims unbound customer IDs so
 * un-upgraded writers stay working during rolling deployments while cross-tenant
 * conflicts are still rejected. Citus rejects triggers on distributed tables, so
 * on distributed stripe_customers the composite FK remains the write fence.
 *
 * Citus requires reference-table conversion before FK DDL when stripe_customers
 * is distributed. When stripe_customers is local, keep the binding table local
 * too: converting it to a reference table would pull the local Stripe FK graph
 * into Citus metadata, where its existing distributed-table edge makes that FK
 * unsupported. No ACCESS EXCLUSIVE locks are taken: the write fence is installed
 * under SHARE ROW EXCLUSIVE, the backfill runs keyset-batched without table
 * locks, and a forward migration validates the NOT VALID FK non-blockingly.
 */

const { setTimeout: delay } = require('node:timers/promises');

const TABLE = 'stripe_customer_bindings';
const OWNER_KEY = 'stripe_customer_bindings_owner_key';
const OWNER_CONSTRAINT = 'stripe_customers_binding_owner_fk';
const BINDING_TRIGGER = 'stripe_customers_claim_binding_trg';
const BINDING_TRIGGER_FN = 'stripe_customers_claim_binding';
const BACKFILL_BATCH_SIZE = 2000;
const DDL_DEADLOCK_ATTEMPTS = 5;

async function isCitus(knex) {
  const result = await knex.raw(
    `SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS present`
  );
  return Boolean(result.rows?.[0]?.present);
}

async function customersAreDistributed(knex, citus) {
  if (!citus) return false;
  const result = await knex.raw(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_dist_partition WHERE logicalrelid = 'stripe_customers'::regclass AND (partkey IS NOT NULL OR repmodel = 't')) AS present"
  );
  return Boolean(result.rows?.[0]?.present);
}

async function withDeadlockRetry(work) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (error?.code !== '40P01' || attempt >= DDL_DEADLOCK_ATTEMPTS) throw error;
      await delay(25 * attempt);
    }
  }
}

async function dropOwnerConstraintIfPresent(knex, options = {}) {
  const citus = options.citus ?? (await isCitus(knex));
  const customersDistributed =
    options.customersDistributed ?? (await customersAreDistributed(knex, citus));
  const existing = await knex.raw(
    "SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = 'stripe_customers'::regclass",
    [OWNER_CONSTRAINT]
  );
  if (existing.rows.length > 0) {
    await knex.transaction(async (trx) => {
      if (customersDistributed) {
        await trx.raw("SET LOCAL citus.multi_shard_modify_mode = 'sequential'");
      }
      await trx.raw(`ALTER TABLE stripe_customers DROP CONSTRAINT IF EXISTS ${OWNER_CONSTRAINT}`);
    });
  }
}

async function dropBindingTriggerIfPresent(knex, options = {}) {
  const citus = options.citus ?? (await isCitus(knex));
  const customersDistributed =
    options.customersDistributed ?? (await customersAreDistributed(knex, citus));
  if (customersDistributed) return;
  const existing = await knex.raw(
    "SELECT 1 FROM pg_trigger WHERE tgname = ? AND tgrelid = 'stripe_customers'::regclass AND NOT tgisinternal",
    [BINDING_TRIGGER]
  );
  if (existing.rows.length > 0) {
    await knex.transaction(async (trx) => {
      if (citus) {
        await trx.raw("SET LOCAL citus.enable_ddl_propagation = 'off'");
      }
      await trx.raw(`DROP TRIGGER IF EXISTS ${BINDING_TRIGGER} ON stripe_customers`);
    });
  }
}

async function ensureBindingTable(knex, { citus, customersDistributed }) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.text('stripe_customer_external_id').notNullable().primary();
      table.uuid('tenant').notNullable();
      table.timestamp('bound_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.unique(['stripe_customer_external_id', 'tenant'], OWNER_KEY);
      table.index(['tenant'], 'stripe_customer_bindings_tenant_idx');
    });
  } else {
    const ownerKey = await knex.raw(
      'SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
      [OWNER_KEY, TABLE]
    );
    if (ownerKey.rows.length === 0) {
      await knex.raw(
        `ALTER TABLE ${TABLE} ADD CONSTRAINT ${OWNER_KEY} UNIQUE (stripe_customer_external_id, tenant)`
      );
    }
  }

  const hasReferenceFunction = await knex.raw(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE proname = 'create_reference_table') AS present`
  );
  if (citus && hasReferenceFunction.rows?.[0]?.present) {
    const distribution = await knex.raw(
      'SELECT partmethod, partkey, repmodel FROM pg_catalog.pg_dist_partition WHERE logicalrelid = ?::regclass',
      [TABLE]
    );
    const bindingPartition = distribution.rows?.[0];
    const bindingIsReference = Boolean(
      bindingPartition && bindingPartition.partmethod === 'n' && bindingPartition.repmodel === 't'
    );
    const bindingIsDistributed = Boolean(
      bindingPartition && (bindingPartition.partkey !== null || bindingPartition.repmodel === 't')
    );

    if (customersDistributed && !bindingIsReference) {
      if (bindingIsDistributed) {
        await dropOwnerConstraintIfPresent(knex, { citus, customersDistributed });
        await knex.raw('SELECT pg_catalog.undistribute_table(?::regclass)', [TABLE]);
      }
      // Citus requires reference-table conversion to finish before distributed
      // table foreign-key DDL, so this intentionally precedes the transaction.
      await knex.raw('SELECT pg_catalog.create_reference_table(?::regclass)', [TABLE]);
    } else if (!customersDistributed && bindingIsDistributed) {
      // A prior rollout may already have replicated the binding table. Restore
      // it to a coordinator-local table before adding the local-to-local FK;
      // undistribution must run outside the enforcement transaction.
      await dropOwnerConstraintIfPresent(knex, { citus, customersDistributed });
      await knex.raw('SELECT pg_catalog.undistribute_table(?::regclass)', [TABLE]);
    }
  }
}

async function checkPreflight(knex) {
  const invalidRows = await knex.raw(`
    SELECT stripe_customer_external_id AS external_id,
           array_agg(DISTINCT tenant::text ORDER BY tenant::text)
             FILTER (WHERE tenant IS NOT NULL) AS tenants
    FROM stripe_customers
    GROUP BY stripe_customer_external_id
    HAVING stripe_customer_external_id IS NULL
        OR COUNT(*) FILTER (WHERE tenant IS NULL) > 0
        OR COUNT(DISTINCT tenant) > 1
    ORDER BY stripe_customer_external_id NULLS FIRST`);
  if (invalidRows.rows.length > 0) {
    throw new Error(
      `Cannot enforce Stripe customer tenant ownership: ${invalidRows.rows.length} ` +
        `mapping(s) have a null key or conflicting tenants. Resolve them manually, then re-run:\n` +
        invalidRows.rows
          .map((row) => `  ${row.external_id ?? '<null>'} -> tenants [${(row.tenants ?? []).join(', ')}]`)
          .join('\n')
    );
  }

  const conflicts = await knex.raw(`
    SELECT sc.stripe_customer_external_id AS external_id,
           sc.tenant AS mapping_tenant,
           b.tenant AS binding_tenant
    FROM stripe_customers sc
    JOIN ${TABLE} b USING (stripe_customer_external_id)
    WHERE b.tenant <> sc.tenant
    ORDER BY sc.stripe_customer_external_id`);
  if (conflicts.rows.length > 0) {
    throw new Error(
      `Cannot enforce Stripe customer tenant ownership: existing bindings conflict with mappings: ` +
        JSON.stringify(conflicts.rows)
    );
  }
}

async function installBindingTrigger(knex, { citus }) {
  return knex.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('stripe_customer_bindings_migration'))");

    const triggerExists = await trx.raw(
      "SELECT 1 FROM pg_trigger WHERE tgname = ? AND tgrelid = 'stripe_customers'::regclass AND NOT tgisinternal",
      [BINDING_TRIGGER]
    );
    if (triggerExists.rows.length > 0) {
      return false;
    }

    if (citus) {
      // Citus cannot propagate DDL for objects bound to coordinator-local tables.
      await trx.raw("SET LOCAL citus.enable_ddl_propagation = 'off'");
    }

    await trx.raw(`
      CREATE OR REPLACE FUNCTION ${BINDING_TRIGGER_FN}()
      RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = pg_catalog
      AS $$
      DECLARE
        existing_tenant uuid;
      BEGIN
        IF NEW.stripe_customer_external_id IS NULL OR NEW.tenant IS NULL THEN
          RETURN NEW;
        END IF;

        FOR attempt IN 1..2 LOOP
          EXECUTE pg_catalog.format(
            'INSERT INTO %I.stripe_customer_bindings (stripe_customer_external_id, tenant) VALUES ($1, $2) ON CONFLICT (stripe_customer_external_id) DO NOTHING',
            TG_TABLE_SCHEMA
          ) USING NEW.stripe_customer_external_id, NEW.tenant;

          EXECUTE pg_catalog.format(
            'SELECT tenant FROM %I.stripe_customer_bindings WHERE stripe_customer_external_id = $1 FOR KEY SHARE',
            TG_TABLE_SCHEMA
          ) INTO existing_tenant USING NEW.stripe_customer_external_id;

          EXIT WHEN existing_tenant IS NOT NULL;
        END LOOP;

        IF existing_tenant IS DISTINCT FROM NEW.tenant THEN
          RAISE EXCEPTION 'Stripe customer % is already bound to another tenant', NEW.stripe_customer_external_id
            USING ERRCODE = '23505';
        END IF;

        RETURN NEW;
      END;
      $$`);

    // migration-lint: allow 4 - rolling-deploy write fence on PostgreSQL and Citus coordinator-local stripe_customers so un-upgraded writers claim unbound IDs; skipped on Citus distributed tables where the composite FK remains authoritative
    await trx.raw(`
      CREATE TRIGGER ${BINDING_TRIGGER}
      BEFORE INSERT OR UPDATE OF stripe_customer_external_id, tenant
      ON stripe_customers
      FOR EACH ROW
      EXECUTE FUNCTION ${BINDING_TRIGGER_FN}()`);

    return true;
  });
}

async function addOwnerConstraintNotValid(knex, { customersDistributed }) {
  return withDeadlockRetry(() =>
    knex.transaction(async (trx) => {
      await trx.raw("SELECT pg_advisory_xact_lock(hashtext('stripe_customer_bindings_migration'))");

      if (customersDistributed) {
        // Citus requires sequential shard modification for FK DDL involving a
        // reference table; PostgreSQL has no such setting, so scope it to Citus.
        await trx.raw("SET LOCAL citus.multi_shard_modify_mode = 'sequential'");
      }

      const constraint = await trx.raw(
        "SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = 'stripe_customers'::regclass",
        [OWNER_CONSTRAINT]
      );
      if (constraint.rows.length > 0) {
        return false;
      }

      // Upgraded writers claim stripe_customer_bindings before stripe_customers.
      // Acquire SHARE ROW EXCLUSIVE on the binding table first to match that
      // lock order while allowing concurrent SELECTs on both tables.
      await trx.raw(`LOCK TABLE ${TABLE} IN SHARE ROW EXCLUSIVE MODE`);
      await trx.raw(`
        ALTER TABLE stripe_customers
        ADD CONSTRAINT ${OWNER_CONSTRAINT}
        FOREIGN KEY (stripe_customer_external_id, tenant)
        REFERENCES ${TABLE} (stripe_customer_external_id, tenant)
        NOT VALID`);

      return true;
    })
  );
}

async function backfillBindings(knex) {
  let lastExternalId = null;
  for (;;) {
    const query = knex('stripe_customers as sc')
      .leftJoin(`${TABLE} as b`, 'b.stripe_customer_external_id', 'sc.stripe_customer_external_id')
      .distinct('sc.stripe_customer_external_id', 'sc.tenant')
      .whereNotNull('sc.stripe_customer_external_id')
      .whereNull('b.stripe_customer_external_id')
      .orderBy('sc.stripe_customer_external_id', 'asc')
      .orderBy('sc.tenant', 'asc')
      .limit(BACKFILL_BATCH_SIZE);

    if (lastExternalId !== null) {
      query.where('sc.stripe_customer_external_id', '>', lastExternalId);
    }

    const batch = await query;
    if (batch.length === 0) break;

    await knex(TABLE)
      .insert(
        batch.map((row) => ({
          stripe_customer_external_id: row.stripe_customer_external_id,
          tenant: row.tenant,
        }))
      )
      .onConflict('stripe_customer_external_id')
      .ignore();

    lastExternalId = batch[batch.length - 1].stripe_customer_external_id;
    if (batch.length < BACKFILL_BATCH_SIZE) break;
  }
}

async function enforceOwnership(knex) {
  const citus = await isCitus(knex);
  const stripeCustomersDistributed = await customersAreDistributed(knex, citus);
  await ensureBindingTable(knex, { citus, customersDistributed: stripeCustomersDistributed });

  // Fast-fail preflight before installing any write fence or writing bindings
  // so dirty databases abort with zero side effects.
  await checkPreflight(knex);

  let installedTrigger = false;
  let installedConstraint = false;
  if (!stripeCustomersDistributed) {
    // Trigger-capable path (PostgreSQL and Citus coordinator-local
    // stripe_customers): SHARE ROW EXCLUSIVE waits for in-flight writers,
    // allows concurrent reads, and fences all subsequent writes.
    installedTrigger = await installBindingTrigger(knex, { citus });
  } else {
    // Citus distributed path (triggers unsupported): add the NOT VALID FK
    // under SHARE ROW EXCLUSIVE to fence subsequent writes before backfilling.
    installedConstraint = await addOwnerConstraintNotValid(knex, { customersDistributed: true });
  }

  // Re-check once fenced; if a racing writer introduced a conflict between the
  // initial preflight and the fence, roll back any fence we just installed.
  try {
    await checkPreflight(knex);
  } catch (error) {
    if (installedTrigger) {
      await dropBindingTriggerIfPresent(knex, { citus, customersDistributed: false });
    }
    if (installedConstraint) {
      await dropOwnerConstraintIfPresent(knex, {
        citus,
        customersDistributed: stripeCustomersDistributed,
      });
    }
    throw error;
  }

  await backfillBindings(knex);

  const mismatch = await knex.raw(`
    SELECT sc.stripe_customer_external_id AS external_id,
           sc.tenant AS mapping_tenant,
           b.tenant AS binding_tenant
    FROM stripe_customers sc
    LEFT JOIN ${TABLE} b USING (stripe_customer_external_id)
    WHERE b.tenant IS NULL OR b.tenant <> sc.tenant
    LIMIT 20`);
  if (mismatch.rows.length > 0) {
    if (installedConstraint) {
      await dropOwnerConstraintIfPresent(knex, {
        citus,
        customersDistributed: stripeCustomersDistributed,
      });
    }
    throw new Error(
      `Stripe customer tenant binding backfill mismatch: ${JSON.stringify(mismatch.rows)}`
    );
  }

  if (!stripeCustomersDistributed) {
    await addOwnerConstraintNotValid(knex, { customersDistributed: false });
  }
}

exports.up = enforceOwnership;
exports.enforceOwnership = enforceOwnership;
exports.ownerConstraint = OWNER_CONSTRAINT;
exports.bindingTable = TABLE;
exports.bindingTrigger = BINDING_TRIGGER;
exports.bindingTriggerFn = BINDING_TRIGGER_FN;
exports.dropBindingTriggerIfPresent = dropBindingTriggerIfPresent;
exports.dropOwnerConstraintIfPresent = dropOwnerConstraintIfPresent;

exports.down = async function down(knex) {
  const citus = await isCitus(knex);
  const stripeCustomersDistributed = await customersAreDistributed(knex, citus);
  await dropBindingTriggerIfPresent(knex, { citus, customersDistributed: stripeCustomersDistributed });
  if (citus) {
    await knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL citus.enable_ddl_propagation = 'off'");
      await trx.raw(`DROP FUNCTION IF EXISTS ${BINDING_TRIGGER_FN}()`);
    });
  } else {
    await knex.raw(`DROP FUNCTION IF EXISTS ${BINDING_TRIGGER_FN}()`);
  }
  await dropOwnerConstraintIfPresent(knex, { citus, customersDistributed: stripeCustomersDistributed });
  await knex.schema.dropTableIfExists(TABLE);
};

exports.config = { transaction: false };
