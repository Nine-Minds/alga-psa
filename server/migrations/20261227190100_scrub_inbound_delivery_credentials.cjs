const { tenantDb } = require('./utils/tenantDb.cjs');
const { deliverySignatureHeaders, scrubHeaderFields } = require('./utils/inboundDeliveryHeaderPolicy.cjs');

const BATCH_SIZE = 250;

async function scrubTenant(knex, tenant) {
  const db = tenantDb(knex, tenant);
  let cursor;
  for (;;) {
    const query = db.table('inbound_webhook_deliveries')
      .select('delivery_id', 'inbound_webhook_id', 'request_path', 'request_headers', 'idempotency_key', 'user_agent',
        'request_credentials_scrubbed', 'request_signature_headers')
      .where(builder => builder.where('request_credentials_scrubbed', false).orWhereNull('request_signature_headers'))
      .orderBy('delivery_id').limit(BATCH_SIZE);
    if (cursor) query.where('delivery_id', '>', cursor);
    const rows = await query;
    if (!rows.length) break;
    const ids = [...new Set(rows.map(row => row.inbound_webhook_id).filter(Boolean))];
    const configs = ids.length ? await db.table('inbound_webhooks').whereIn('inbound_webhook_id', ids)
      .select('inbound_webhook_id', 'auth_type', 'auth_config') : [];
    const byId = new Map(configs.map(config => [config.inbound_webhook_id, config]));
    await knex.transaction(async trx => {
      const scoped = tenantDb(trx, tenant);
      for (const row of rows) {
        const webhook = byId.get(row.inbound_webhook_id);
        const captured = row.request_signature_headers;
        const signatureHeaders = deliverySignatureHeaders(webhook, captured);
        const scrubbed = scrubHeaderFields(
          Object.entries(row.request_headers ?? {}), row.idempotency_key, row.user_agent, signatureHeaders, captured == null,
        );
        const requestPath = row.request_credentials_scrubbed ? row.request_path : row.request_path.split('?')[0];
        if (webhook?.auth_type === 'path_token' && requestPath !== row.request_path) {
          const target = () => scoped.table('inbound_webhooks').where({
            inbound_webhook_id: row.inbound_webhook_id, auth_type: 'path_token',
          });
          const latest = await target().select('auth_config').forUpdate().first();
          const latestConfig = latest?.auth_config ?? {};
          if (latest && !latestConfig.credential_rotation_required) {
            await target().update({ auth_config: { ...latestConfig, credential_rotation_required: true } });
          }
        }
        await scoped.table('inbound_webhook_deliveries')
          .where({ delivery_id: row.delivery_id })
          .where(builder => builder.where('request_credentials_scrubbed', false).orWhereNull('request_signature_headers'))
          .update({
            request_path: requestPath,
            request_headers: scrubbed.requestHeaders,
            request_credentials_scrubbed: true,
            request_signature_headers: JSON.stringify(signatureHeaders),
            idempotency_key: scrubbed.idempotencyKey,
            user_agent: scrubbed.userAgent,
          });
      }
    });
    cursor = rows.at(-1).delivery_id;
  }
}

exports.scrubTenant = scrubTenant;
exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE inbound_webhook_deliveries
    ADD COLUMN IF NOT EXISTS request_credentials_scrubbed boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS request_signature_headers jsonb
  `);
  const tenants = await tenantDb(knex, 'delivery-scrub')
    .unscoped('tenants', 'enumerate workspaces for the credential scrub migration').select('tenant');
  for (const { tenant } of tenants) await scrubTenant(knex, tenant);
};
exports.down = async function down() {
  // Redacted credentials cannot be recovered.
};
exports.config = { transaction: false };
