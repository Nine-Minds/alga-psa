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
  // The day the repair ran, on each row it creates. Billing, the simulator and
  // the screens read it only through shared/billingClients/repairCutover.
  await knex.raw('ALTER TABLE contract_line_service_configuration ADD COLUMN IF NOT EXISTS repair_effective_from date');

  let repaired = 0;
  let skippedPoolUsage = 0;
  let hourlyWithoutCurrentPrice = 0;
  const unresolved = {};
  const tenants = await knex('tenants').orderBy('tenant').pluck('tenant');
  for (const tenant of tenants) {
    const metrics = await repairTenant(knex, tenant);
    repaired += metrics.repaired;
    skippedPoolUsage += metrics.skippedPoolUsage;
    hourlyWithoutCurrentPrice += metrics.hourlyWithoutCurrentPrice;
    for (const [reason, count] of Object.entries(metrics.unresolved)) {
      unresolved[reason] = (unresolved[reason] ?? 0) + count;
    }
  }

  console.log(`Contract line service configuration repair: ${repaired} repaired, ${hourlyWithoutCurrentPrice} repaired hourly memberships without a current catalog rate, ${skippedPoolUsage} Usage memberships skipped for pool coverage, unresolved by reason ${JSON.stringify(unresolved)}`);
};

// `today` fixes the marker for tests. A rerun finds no missing rows, so it never
// inserts a row and never moves a marker already written.
async function repairTenant(knex, tenant, { repairPoolUsage = false, today } = {}) {
  const repairedOn = today ?? (await knex.raw('select current_date::text as day')).rows[0].day;
  let repaired = 0;
  let skippedPoolUsage = 0;
  let repairedPoolUsage = 0;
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

      const usageRows = rows.filter((row) => row.contract_line_type === 'Usage');
      const usageLineIds = [...new Set(usageRows.map((row) => row.contract_line_id))];
      const catchAllLines = new Set();
      const poolMembers = new Set();
      if (usageRows.length > 0) {
        const catchAll = await db.table('contract_line_buckets')
          .whereIn('contract_line_id', usageLineIds)
          .where('covers_all_services', true)
          .pluck('contract_line_id');
        for (const lineId of catchAll) catchAllLines.add(lineId);

        const membershipQuery = db.table('contract_line_bucket_services as member');
        db.tenantJoin(membershipQuery, 'contract_line_buckets as pool', 'member.bucket_id', 'pool.bucket_id', {
          on(join) {
            join.andOn('member.contract_line_id', '=', 'pool.contract_line_id');
          },
        });
        const covered = await membershipQuery
          .whereIn(['member.contract_line_id', 'member.service_id'],
            usageRows.map((row) => [row.contract_line_id, row.service_id]))
          .select('member.contract_line_id', 'member.service_id');
        for (const member of covered) poolMembers.add(`${member.contract_line_id}/${member.service_id}`);
      }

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

        const poolOnly = type === 'Usage' && (catchAllLines.has(row.contract_line_id) ||
          poolMembers.has(`${row.contract_line_id}/${row.service_id}`));
        // This migration also runs on fresh installs before the forward repair
        // has introduced the flag. Never write additive Usage for these rows.
        if (poolOnly && !repairPoolUsage) {
          skippedPoolUsage += 1;
          continue;
        }

        const config_id = randomUUID();
        await db.table('contract_line_service_configuration').insert({
          tenant, config_id, contract_line_id: row.contract_line_id, service_id: row.service_id,
          configuration_type: type,
          repair_effective_from: repairedOn,
          ...(poolOnly ? { usage_pool_only: true } : {}),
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
        if (poolOnly) repairedPoolUsage += 1;
      }
      return rows.length;
    });
  } while (batchSize === batchLimit);
  return { repaired, repairedPoolUsage, skippedPoolUsage, hourlyWithoutCurrentPrice, unresolved };
}

exports.repairTenant = repairTenant;

exports.down = async function down() {
  // Repaired rows may have since been edited. Keep them and keep catalog
  // inheritance representable on rollback.
};
