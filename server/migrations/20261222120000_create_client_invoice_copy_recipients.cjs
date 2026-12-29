'use strict';

/**
 * Invoice copy recipients: who gets a Cc of a client's invoice emails and payment receipts.
 *
 * A row belongs to a client, and optionally to one of its billing profiles (NULL = the client's
 * own list). It is either a contact of that client or a plain name + email for someone outside.
 * These rows never decide who the invoice is addressed to.
 *
 * `contact_email_address` holds the additional address somebody picked for a contact, as text
 * (trimmed, lower-cased); NULL means the contact's primary email. It is deliberately NOT a foreign
 * key to contact_additional_email_addresses: every contact save deletes and re-inserts those rows,
 * so a cascade would silently wipe copies. The contact model reconciles it instead.
 *
 * Citus: distributed on `tenant` co-located with `contacts` when `contacts` is distributed, local
 * otherwise. Distribution runs before the FKs, as in 20261029130000_create_contact_locations.cjs.
 */

const TABLE = 'client_invoice_copy_recipients';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('recipient_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('client_id').notNullable();
      table.uuid('billing_profile_id');
      table.uuid('contact_name_id');
      table.text('contact_email_address');
      table.text('email');
      table.text('name');
      table.integer('display_order').notNullable().defaultTo(0);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.uuid('created_by');
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'recipient_id']);
      table.check(
        '(contact_name_id IS NOT NULL AND email IS NULL)'
          + ' OR (contact_name_id IS NULL AND contact_email_address IS NULL AND email IS NOT NULL)',
        [],
        `${TABLE}_kind_check`,
      );
    });
  }

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${TABLE}_unique
    ON ${TABLE} (
      tenant,
      client_id,
      COALESCE(billing_profile_id, '${NIL_UUID}'::uuid),
      COALESCE(contact_name_id, '${NIL_UUID}'::uuid),
      COALESCE(contact_email_address, ''),
      lower(btrim(COALESCE(email, '')))
    )
  `);

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_contact
    ON ${TABLE} (tenant, contact_name_id)
  `);

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE}_profile
    ON ${TABLE} (tenant, billing_profile_id)
  `);

  const {
    ensureCompositeFk, hasCitus, isDistributed, canCreateDistributedTable,
  } = require('./utils/citusDistribution.cjs');

  if (
    (await hasCitus(knex)) &&
    (await canCreateDistributedTable(knex)) &&
    (await isDistributed(knex, 'contacts')) &&
    !(await isDistributed(knex, TABLE))
  ) {
    await knex.raw(`SELECT create_distributed_table('${TABLE}', 'tenant', colocate_with => 'contacts')`);
  }

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_client_foreign`,
    columns: ['tenant', 'client_id'],
    referencedTable: 'clients',
    referencedColumns: ['tenant', 'client_id'],
    onDelete: 'CASCADE',
  });

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_profile_foreign`,
    columns: ['tenant', 'billing_profile_id'],
    referencedTable: 'client_billing_profiles',
    referencedColumns: ['tenant', 'billing_profile_id'],
    onDelete: 'CASCADE',
  });

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: `${TABLE}_contact_foreign`,
    columns: ['tenant', 'contact_name_id'],
    referencedTable: 'contacts',
    referencedColumns: ['tenant', 'contact_name_id'],
    onDelete: 'CASCADE',
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

// create_distributed_table cannot run inside a transaction on Citus.
exports.config = { transaction: false };
