const { tenantDb } = require('./utils/tenantDb.cjs');

const BATCH_SIZE = 250;

async function scrubTenant(knex, tenant) {
  const rejectedPaths = (scoped) => scoped.table('inbound_webhook_deliveries')
    .whereNot('auth_status', 'verified')
    .where('request_path', 'like', '%?%');

  let cursor;
  for (;;) {
    cursor = await knex.transaction(async (trx) => {
      const scoped = tenantDb(trx, tenant);
      const batch = rejectedPaths(scoped)
        .select('delivery_id', 'inbound_webhook_id')
        .orderBy('delivery_id')
        .limit(BATCH_SIZE)
        .forUpdate();
      if (cursor) batch.where('delivery_id', '>', cursor);
      const rows = await batch;
      if (!rows.length) return undefined;

      const webhookIds = [...new Set(rows.map(row => row.inbound_webhook_id).filter(Boolean))];
      if (webhookIds.length) {
        // The former parameter and validity of its value cannot be inferred.
        // Queue existing path tokens for the established exposure rotation.
        await scoped.table('inbound_webhooks')
          .whereIn('inbound_webhook_id', webhookIds)
          .where('auth_type', 'path_token')
          .whereRaw("(auth_config -> 'credential_rotation_required') IS DISTINCT FROM 'true'::jsonb")
          .update({
            auth_config: trx.raw("coalesce(auth_config, '{}'::jsonb) || '{\"credential_rotation_required\":true}'::jsonb"),
          });
      }

      await rejectedPaths(scoped)
        .whereIn('delivery_id', rows.map(row => row.delivery_id))
        .update({ request_path: trx.raw('split_part(request_path, ?, 1)', ['?']) });
      return rows.at(-1).delivery_id;
    });
    if (!cursor) return;
  }
}

exports.scrubTenant = scrubTenant;

exports.up = async function up(knex) {
  const tenants = await tenantDb(knex, 'rejected-delivery-scrub')
    .unscoped('tenants', 'enumerate workspaces for the rejected delivery path scrub').select('tenant');
  for (const { tenant } of tenants) await scrubTenant(knex, tenant);
};

exports.down = async function down() {
  // Redacted credentials cannot be recovered.
};

exports.config = { transaction: false };
