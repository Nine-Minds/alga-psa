const { randomUUID } = require('node:crypto');
const { tenantDb } = require('./utils/tenantDb.cjs');

exports.config = { transaction: false };

const batchLimit = 250;
const targets = [
  {
    line: 'contract_lines', member: 'contract_line_services', config: 'contract_line_service_configuration',
    lineId: 'contract_line_id', lineType: 'contract_line_type',
  },
  {
    line: 'contract_template_lines', member: 'contract_template_line_services',
    config: 'contract_template_line_service_configuration', lineId: 'template_line_id', lineType: 'line_type',
  },
];

async function repairMemberships(knex, tenant, target, { today } = {}) {
  const { line, member, config, lineId, lineType } = target;
  const metrics = { repaired: 0, skipped: 0, unresolved: 0 };
  // Template configurations never bill, so only the live table carries the marker.
  const repairedOn = lineId === 'contract_line_id'
    ? today ?? (await knex.raw('select current_date::text as day')).rows[0].day
    : null;
  let cursor;
  let batchSize;
  do {
    batchSize = await knex.transaction(async (trx) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(? || ':billing-semantics', 0))", [tenant]);
      if (lineId === 'contract_line_id') {
        await trx.raw('insert into billing_semantics_locks (tenant) values (?) on conflict (tenant) do update set tenant = excluded.tenant', [tenant]);
      }
      const db = tenantDb(trx, tenant);
      const query = db.table(`${member} as member`);
      db.tenantJoin(query, `${line} as line`, `member.${lineId}`, `line.${lineId}`);
      db.tenantJoin(query, 'service_catalog as service', 'member.service_id', 'service.service_id', { type: 'left' });
      // First bound the membership batch. Existing configs may include multiple
      // rows for the same member, so joining them before LIMIT distorts counts.
      if (cursor) query.whereRaw(`(member.${lineId}, member.service_id) > (?, ?)`, cursor);
      const rows = await query.where(`line.${lineType}`, 'Bucket')
        .orderBy([`member.${lineId}`, 'member.service_id'])
        .limit(batchLimit)
        .select(`member.${lineId}`, 'member.service_id', 'service.service_id as catalog_service_id', 'service.item_kind');
      if (!rows.length) return 0;
      const pairs = rows.map((row) => [row[lineId], row.service_id]);
      cursor = pairs[pairs.length - 1];
      let currentMembers;
      if (lineId === 'template_line_id') {
        // Lock the template lines separately from the catalog join. On Citus
        // the template tables can be local and the catalog is distributed.
        const lockedLines = await db.table(line).where(lineType, 'Bucket')
          .whereIn(lineId, [...new Set(rows.map((row) => row[lineId]))])
          .orderBy(lineId).forUpdate().pluck(lineId);
        const members = await db.table(member).whereIn(lineId, lockedLines)
          .whereIn([lineId, 'service_id'], pairs).select(lineId, 'service_id');
        currentMembers = new Set(members.map((row) => `${row[lineId]}/${row.service_id}`));
      }
      const configured = await db.table(config).whereIn([lineId, 'service_id'], pairs).select(lineId, 'service_id');
      const existing = new Set(configured.map((row) => `${row[lineId]}/${row.service_id}`));
      const inserts = [];
      for (const row of rows) {
        const key = `${row[lineId]}/${row.service_id}`;
        if (currentMembers && !currentMembers.has(key)) continue;
        if (existing.has(key)) {
          metrics.skipped += 1;
        } else if (!row.catalog_service_id || row.item_kind === 'product') {
          metrics.unresolved += 1;
        } else {
          inserts.push({
            tenant, [lineId]: row[lineId], service_id: row.service_id, config_id: randomUUID(),
            configuration_type: 'Bucket', bucket_membership_only: true,
            ...(repairedOn ? { repair_effective_from: repairedOn } : {}),
          });
        }
      }
      if (inserts.length && lineId === 'contract_line_id') {
        await db.table('contract_line_service_configuration').insert(inserts);
      } else if (inserts.length) {
        await db.table('contract_template_line_service_configuration').insert(inserts);
      }
      metrics.repaired += inserts.length;
      return rows.length;
    });
  } while (batchSize === batchLimit);
  return metrics;
}

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE contract_line_service_configuration ADD COLUMN IF NOT EXISTS bucket_membership_only boolean NOT NULL DEFAULT false');
  await knex.raw('ALTER TABLE contract_line_service_configuration ADD COLUMN IF NOT EXISTS repair_effective_from date');
  await knex.raw('ALTER TABLE contract_template_line_service_configuration ADD COLUMN IF NOT EXISTS bucket_membership_only boolean NOT NULL DEFAULT false');
  const tenants = await knex('tenants').orderBy('tenant').pluck('tenant');
  for (const target of targets) {
    const totals = { repaired: 0, skipped: 0, unresolved: 0 };
    for (const tenant of tenants) {
      const metrics = await repairMemberships(knex, tenant, target);
      for (const key of Object.keys(totals)) totals[key] += metrics[key];
    }
    console.log(`Legacy Bucket memberships (${target.member}): ${totals.repaired} repaired, ${totals.skipped} skipped (already configured), ${totals.unresolved} unresolved (missing catalog item or product)`);
  }
};

exports.repairLiveTenant = (knex, tenant, options) => repairMemberships(knex, tenant, targets[0], options);

exports.down = async function down() {
  // Keep the metadata and persisted memberships so rollback cannot expand pool coverage.
};
