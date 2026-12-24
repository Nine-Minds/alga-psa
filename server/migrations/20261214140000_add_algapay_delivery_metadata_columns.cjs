'use strict';

/**
 * AlgaPay delivery metadata columns (plan pl-9b55ce36, slice S8, feature F008).
 *
 * Placement: CE (`server/migrations`) because AlgaPay is shared by Essentials (CE) and Pro (EE).
 *
 * Additive, nullable columns only on `algapay_delivery_records`:
 *   - `remote_delivery_id` (text): AlgaPay's `delivery_id` returned by `POST /v1/payment-requests/{id}/deliveries`,
 *     `GET /v1/deliveries/{send_reference}`, or inbound delivery events.
 *   - `provider_message_id` (text): local outbound mail provider message ID (e.g. Resend `email_id`)
 *     used to correlate local delivery/bounce/delay webhooks back to the invoice delivery record.
 *   - `bounce_reason` (text): sanitized bounce diagnostic (no credentials or sensitive payer data).
 *   - `delay_reason` (text): sanitized delay diagnostic (no credentials or sensitive payer data).
 *
 * Citus: adding nullable columns without defaults is metadata-only and propagates across shards
 * safely. The partial lookup index is non-unique and prefixed by `tenant`. Every step is retry-safe.
 */

exports.config = { transaction: false };

const COLUMNS = [
  'remote_delivery_id',
  'provider_message_id',
  'bounce_reason',
  'delay_reason',
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('algapay_delivery_records'))) {
    return;
  }

  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn('algapay_delivery_records', column))) {
      await knex.raw(`ALTER TABLE algapay_delivery_records ADD COLUMN ${column} text`);
    }
  }

  await knex.raw(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS algapay_delivery_records_provider_msg_idx
     ON algapay_delivery_records (tenant, provider_message_id)
     WHERE provider_message_id IS NOT NULL`,
  );
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('algapay_delivery_records'))) {
    return;
  }

  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS algapay_delivery_records_provider_msg_idx');

  for (const column of [...COLUMNS].reverse()) {
    if (await knex.schema.hasColumn('algapay_delivery_records', column)) {
      await knex.raw(`ALTER TABLE algapay_delivery_records DROP COLUMN ${column}`);
    }
  }
};
