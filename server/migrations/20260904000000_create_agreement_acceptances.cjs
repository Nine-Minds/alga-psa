/**
 * Append-only, tenant-scoped record of portal agreement acceptance
 * (task 29.8.73 — "Make clickwrap agreement").
 *
 * One row is written each time a user accepts a *specific version* of an
 * agreement. Re-accepting a newer version inserts a NEW row; an existing row is
 * never updated or deleted. Idempotency for a repeat submit of the same
 * (user, agreement, version) is guaranteed structurally by the
 * `agreement_acceptances_identity_unique` constraint — a retry collides and the
 * caller returns the existing row.
 *
 * The row pins what the user actually saw and agreed to: agreement id, human
 * version, and the sha256 content hash of the rendered terms body (so a later
 * text edit invalidates the stamp). It also records the typed confirmation as
 * entered, the read-to-end scroll evidence the client submitted, and the
 * request IP / user agent. The typed-confirmation CHECK guarantees only
 * canonical `yes` acceptances can ever be stored.
 *
 * Citus notes: transaction-free DDL, composite (tenant, *) keys, every table
 * distributed by tenant and colocated with tenants, and explicit names on
 * every CHECK constraint.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  const hasTable = await knex.schema.hasTable('agreement_acceptances');
  if (!hasTable) {
    await knex.schema.createTable('agreement_acceptances', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('acceptance_id').notNullable();
      // The portal user who accepted.
      table.uuid('user_id').notNullable();
      // Snapshot of the accepting user's client (portal users resolve to a
      // client in the licensing distribution tenant). Null for users with no
      // client (e.g. internal staff). Enables the per-customer install gate.
      table.uuid('client_id').nullable();
      // Which agreement + which published version + the exact text hash.
      table.text('agreement_id').notNullable();
      table.text('version').notNullable();
      table.specificType('content_hash', 'char(64)').notNullable();
      // The typed confirmation value exactly as entered (canonical check below
      // allows case/whitespace variants of `yes` but stores what was typed).
      table.text('typed_confirmation').notNullable();
      // Normalized read-to-end flag derived from the submitted scroll evidence.
      table.boolean('read_to_end').notNullable().defaultTo(true);
      // Raw client-reported scroll evidence submitted with the acceptance.
      table.jsonb('scroll_evidence').notNullable().defaultTo('{}');
      // Request context at acceptance time.
      table.text('ip_address').nullable();
      table.text('user_agent').nullable();
      table.timestamp('accepted_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'acceptance_id']);
      table.unique(
        ['tenant', 'user_id', 'agreement_id', 'version'],
        'agreement_acceptances_identity_unique'
      );
      table.check("agreement_id <> ''", [], 'agreement_acceptances_agreement_id_ck');
      table.check("version <> ''", [], 'agreement_acceptances_version_ck');
      table.check(
        "content_hash ~ '^[a-f0-9]{64}$'",
        [],
        'agreement_acceptances_content_hash_ck'
      );
      table.check(
        "lower(btrim(typed_confirmation)) = 'yes'",
        [],
        'agreement_acceptances_typed_confirmation_ck'
      );
      table.check('read_to_end IS TRUE', [], 'agreement_acceptances_read_to_end_ck');
      table.index(
        ['tenant', 'client_id', 'agreement_id', 'version'],
        'agreement_acceptances_client_current_idx'
      );
      table.index(
        ['tenant', 'user_id', 'agreement_id', 'accepted_at'],
        'agreement_acceptances_user_lookup_idx'
      );
    });

    await ensureTenantDistribution(knex, 'agreement_acceptances');
  }

  console.log('✓ agreement_acceptances migration applied');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('agreement_acceptances');
  console.log('✓ agreement_acceptances migration reverted');
};

exports.config = { transaction: false };
