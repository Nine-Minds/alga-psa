const { tenantDb } = require('./utils/tenantDb.cjs');

const BATCH_SIZE = 250;
const SENSITIVE = new Set([
  'authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key', 'x-alga-signature',
]);

function isSignature(value) {
  return (Array.isArray(value) ? value : [value]).some(
    item => typeof item === 'string' && /(?:^|[\s,])(?:sha256=)?[a-f0-9]{64}(?:$|[\s,])/i.test(item)
  );
}

async function scrubTenant(knex, tenant) {
  const db = tenantDb(knex, tenant);
  let cursor;
  for (;;) {
    const query = db.table('inbound_webhook_deliveries')
      .select('delivery_id', 'inbound_webhook_id', 'request_path', 'request_headers', 'idempotency_key', 'user_agent')
      .where('request_credentials_scrubbed', false)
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
        const config = webhook?.auth_config ?? {};
        const customSignature = webhook?.auth_type === 'hmac_sha256'
          ? String(config.signature_header ?? config.signatureHeader ?? '').toLowerCase()
          : '';
        const headers = Object.entries(row.request_headers ?? {});
        const filtered = headers.filter(([name, value]) => {
          const key = name.toLowerCase();
          return !SENSITIVE.has(key) && key !== customSignature && !isSignature(value);
        });
        const requestPath = row.request_path.split('?')[0];
        const clearIdempotency = isSignature(row.idempotency_key);
        const clearUserAgent = Boolean(row.user_agent) && (customSignature === 'user-agent' || isSignature(row.user_agent));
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
        await scoped.table('inbound_webhook_deliveries').where({ delivery_id: row.delivery_id }).update({
          request_path: requestPath,
          request_headers: Object.fromEntries(filtered),
          request_credentials_scrubbed: true,
          ...(clearIdempotency ? { idempotency_key: null } : {}),
          ...(clearUserAgent ? { user_agent: null } : {}),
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
    ADD COLUMN IF NOT EXISTS request_credentials_scrubbed boolean NOT NULL DEFAULT false
  `);
  const tenants = await tenantDb(knex, 'delivery-scrub')
    .unscoped('tenants', 'enumerate workspaces for the credential scrub migration').select('tenant');
  for (const { tenant } of tenants) await scrubTenant(knex, tenant);
};
exports.down = async function down() {
  // Redacted credentials cannot be recovered.
};
exports.config = { transaction: false };
