const { isDeepStrictEqual } = require('node:util');
const { tenantDb } = require('./utils/tenantDb.cjs');
const { deliverySignatureHeaders, scrubHeaderFields } = require('./utils/inboundDeliveryHeaderPolicy.cjs');

const BATCH_SIZE = 250;

async function scrubTenant(knex, tenant) {
  let cursor;
  for (;;) {
    cursor = await knex.transaction(async trx => {
      const scoped = tenantDb(trx, tenant);
      const batch = scoped.table('inbound_webhook_deliveries')
        .whereNot('auth_status', 'verified')
        .select('delivery_id', 'inbound_webhook_id', 'request_headers', 'request_signature_headers', 'idempotency_key', 'user_agent')
        .orderBy('delivery_id')
        .limit(BATCH_SIZE)
        .forUpdate();
      if (cursor) batch.where('delivery_id', '>', cursor);
      const rows = await batch;
      if (!rows.length) return undefined;

      const ids = [...new Set(rows.filter(row => row.request_signature_headers == null)
        .map(row => row.inbound_webhook_id).filter(Boolean))];
      const configs = ids.length ? await scoped.table('inbound_webhooks').whereIn('inbound_webhook_id', ids)
        .select('inbound_webhook_id', 'auth_type', 'auth_config') : [];
      const byId = new Map(configs.map(config => [config.inbound_webhook_id, config]));

      // A rejected request can contain a former signature even when it has a capture policy.
      for (const row of rows) {
        const signatureHeaders = deliverySignatureHeaders(byId.get(row.inbound_webhook_id), row.request_signature_headers);
        const { requestHeaders, idempotencyKey, userAgent } = scrubHeaderFields(
          Object.entries(row.request_headers ?? {}), row.idempotency_key, row.user_agent, signatureHeaders, true,
        );
        if (isDeepStrictEqual(requestHeaders, row.request_headers ?? {}) &&
            idempotencyKey === row.idempotency_key && userAgent === row.user_agent) continue;

        await scoped.table('inbound_webhook_deliveries')
          .where({ delivery_id: row.delivery_id })
          .update({ request_headers: requestHeaders, idempotency_key: idempotencyKey, user_agent: userAgent });
      }
      return rows.at(-1).delivery_id;
    });
    if (!cursor) return;
  }
}

exports.scrubTenant = scrubTenant;
exports.up = async function up(knex) {
  const tenants = await tenantDb(knex, 'rejected-delivery-header-scrub')
    .unscoped('tenants', 'enumerate workspaces for the rejected delivery header scrub').select('tenant');
  for (const { tenant } of tenants) await scrubTenant(knex, tenant);
};

exports.down = async function down() {
  // Redacted credentials cannot be recovered.
};

exports.config = { transaction: false };
