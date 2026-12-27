const { randomUUID } = require('node:crypto');
const { tenantDb } = require('./utils/tenantDb.cjs');

// Writers serialize membership with configuration in application transactions.
// A database constraint is deferred because overlays can share a member's
// identity and existing writers insert the membership before its configuration.
// Commit the nullable column before taking billing locks for repair batches.
exports.config = { transaction: false };

const batchLimit = 250;
const supportedTypes = new Set(['Fixed', 'Hourly', 'Usage']);

exports.up = async function up(knex) {
  // Mark newly authored zero overrides. Existing zeros retain catalog inheritance.
  for (const table of ['contract_line_service_hourly_configs', 'contract_template_line_service_hourly_config']) {
    await knex.raw('ALTER TABLE ?? ADD COLUMN IF NOT EXISTS hourly_rate_explicit_zero boolean NOT NULL DEFAULT false', [table]);
  }
  await knex.raw('ALTER TABLE contract_line_service_hourly_configs ALTER COLUMN hourly_rate DROP NOT NULL');

  let repaired = 0;
  let hourlyWithoutCurrentPrice = 0;
  const unresolved = {};
  const tenants = await knex('tenants').orderBy('tenant').pluck('tenant');
  for (const tenant of tenants) {
    const metrics = await repairTenant(knex, tenant);
    repaired += metrics.repaired;
    hourlyWithoutCurrentPrice += metrics.hourlyWithoutCurrentPrice;
    for (const [reason, count] of Object.entries(metrics.unresolved)) {
      unresolved[reason] = (unresolved[reason] ?? 0) + count;
    }
  }

  console.log(`Contract line service configuration repair: ${repaired} repaired, ${hourlyWithoutCurrentPrice} repaired hourly memberships without a current catalog rate, unresolved by reason ${JSON.stringify(unresolved)}`);
};

async function repairTenant(knex, tenant) {
  let repaired = 0;
  let hourlyWithoutCurrentPrice = 0;
  const unresolved = {};
  let cursor = null;
  let batchSize;
  do {
    batchSize = await knex.transaction(async (trx) => {
      // Coordinate with the live membership writers before checking for a config.
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(? || ':billing-semantics', 0))", [tenant]);
      const db = tenantDb(trx, tenant);
      const query = db.table('contract_line_services as member');
      db.tenantJoin(query, 'contract_line_service_configuration as cfg', 'member.contract_line_id', 'cfg.contract_line_id', {
        type: 'left',
        on(join) {
          join.andOn('member.service_id', '=', 'cfg.service_id');
        },
      });
      db.tenantJoin(query, 'contract_lines as line', 'member.contract_line_id', 'line.contract_line_id', { type: 'left' });
      db.tenantJoin(query, 'contracts as contract', 'line.contract_id', 'contract.contract_id', { type: 'left' });
      db.tenantJoin(query, 'service_catalog as service', 'member.service_id', 'service.service_id', { type: 'left' });
      if (cursor) {
        query.whereRaw('(member.contract_line_id, member.service_id) > (?, ?)', cursor);
      }
      const rows = await query.whereNull('cfg.config_id')
        .orderBy(['member.contract_line_id', 'member.service_id'])
        .limit(batchLimit)
        .select(
          'member.contract_line_id', 'member.service_id', 'line.contract_line_type',
          'contract.is_system_managed_default', 'contract.currency_code',
          'service.service_id as catalog_service_id', 'service.item_kind',
        );

      for (const row of rows) {
        cursor = [row.contract_line_id, row.service_id];
        const type = row.contract_line_type;
        let reason;
        if (row.is_system_managed_default) {
          reason = 'attribution-only contract';
        } else if (!supportedTypes.has(type) || !row.catalog_service_id || (row.item_kind === 'product' && type !== 'Fixed')) {
          reason = 'missing catalog item or incompatible line type';
        } else if (type === 'Hourly') {
          const prices = db.table('service_prices as price');
          db.tenantJoin(prices, 'catalog_price_books as book', 'price.price_book_id', 'book.price_book_id', { type: 'left' });
          const effectivePrice = await prices
            .where('price.service_id', row.service_id)
            .where('price.currency_code', row.currency_code)
            .where('price.effective_date', '<=', trx.raw('CURRENT_DATE'))
            .where(function () {
              this.whereNull('price.price_book_id').orWhereIn('book.status', ['scheduled', 'superseded']);
            })
            .orderBy('price.effective_date', 'desc')
            .first('price.rate', 'price.is_retired');
          if (effectivePrice?.rate == null || effectivePrice.is_retired) {
            hourlyWithoutCurrentPrice += 1;
          }
        }

        if (reason) {
          unresolved[reason] = (unresolved[reason] ?? 0) + 1;
          continue;
        }

        const config_id = randomUUID();
        await db.table('contract_line_service_configuration').insert({
          tenant, config_id, contract_line_id: row.contract_line_id, service_id: row.service_id,
          configuration_type: type,
        });
        if (type === 'Hourly') {
          // Before repair an all-orphan line applies the line's terms with zero
          // fallback for missing per-service terms. Keep that fallback intact.
          await db.table('contract_line_service_hourly_configs').insert({
            tenant, config_id, hourly_rate: null, minimum_billable_time: 0, round_up_to_nearest: 0,
          });
        } else if (type === 'Fixed') {
          await db.table('contract_line_service_fixed_config').insert({ tenant, config_id, pricing_basis: 'bundle' });
        } else {
          await db.table('contract_line_service_usage_config').insert({ tenant, config_id });
        }
        repaired += 1;
      }
      return rows.length;
    });
  } while (batchSize === batchLimit);
  return { repaired, hourlyWithoutCurrentPrice, unresolved };
}

exports.repairTenant = repairTenant;

exports.down = async function down() {
  // Repaired rows may have since been edited. Keep them and keep catalog
  // inheritance representable on rollback.
};
