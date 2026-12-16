'use strict';
const {
  distributeLocalTenantTables, hasConstraint, inLockBoundedTransaction, isDistributed, pendingLocalTables,
  truncateLocalHeaps,
} = require('./utils/citusDistribution.cjs');

// Production comparison, 2026-12-15: all sixteen are tenant-distributed.
// No billing_semantics_mutation on the five billing tables below and no
// validate_interaction_type_trigger on interactions. The application owns
// those checks on Citus (see 20260904130000).
//
// Only tenant-leading PKs were recorded for time_entries, contract_templates,
// tax_components and quote_document_template_assignments. Remove the extra
// time_entries_entry_id_unique, contract_templates_template_id_unique and
// tax_components_tax_component_id_idx, and replace the assignment_id-only
// quote_document_template_assignments_pkey. composite_tax_mappings has no
// tenant, so its composite_tax_mappings_tax_component_id_foreign cannot use
// the remaining PK.
//
// Citus 12.1 also rejects usage_tracking_usage_id_unique after trigger
// removal. Its absence is implied by production distribution. Rebuild
// invoice_time_entries_entry_id_foreign and invoice_usage_records_usage_id_foreign
// with tenant. Temporarily detach marketing_engagements_tenant_interaction_id_foreign
// so heap cleanup cannot cascade into local engagements. Restore it and both
// SET NULL keys from 20261215120000. FK definitions come from the fresh
// catalog, as the production comparison covered table types, triggers and keys.
const billing = [
  'contract_line_services', 'contract_line_service_fixed_config',
  'contract_line_service_rate_tiers', 'contract_line_service_usage_config', 'usage_tracking',
];
const tables = [
  ...billing, 'interaction_types', 'service_types', 'interactions', 'time_entries',
  'contract_templates', 'quote_document_template_assignments', 'tax_components',
  'contract_template_lines', 'contract_template_line_prepaid_blocks',
  'invoice_time_entries', 'invoice_usage_records',
];

exports.up = async function up(knex) {
  const pending = await pendingLocalTables(knex, tables);
  if (!pending.length || !(await isDistributed(knex, 'tenants'))) return;

  // Keep key changes, shard creation and FK restoration atomic.
  await inLockBoundedTransaction(knex, async (trx) => {
    await trx.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    const engagementKey = 'marketing_engagements_tenant_interaction_id_foreign';
    const detach = pending.includes('interactions') &&
      await hasConstraint(trx, 'marketing_engagements', engagementKey);
    if (detach) await trx.raw('ALTER TABLE marketing_engagements DROP CONSTRAINT ??', [engagementKey]);

    for (const [parent, child, id] of [
      ['time_entries', 'invoice_time_entries', 'entry_id'],
      ['usage_tracking', 'invoice_usage_records', 'usage_id'],
    ]) {
      if (!pending.includes(parent)) continue;
      const key = `${child}_${id}_foreign`;
      if (await hasConstraint(trx, child, key)) {
        await trx.raw(`ALTER TABLE ?? DROP CONSTRAINT ??,
          ADD CONSTRAINT ?? FOREIGN KEY (tenant, ??) REFERENCES ?? (tenant, ??)`,
          [child, key, key, id, parent, id]);
      }
      await trx.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??', [parent, `${parent}_${id}_unique`]);
    }
    if (pending.includes('contract_templates')) {
      await trx.raw('ALTER TABLE contract_templates DROP CONSTRAINT IF EXISTS contract_templates_template_id_unique');
    }
    if (pending.includes('quote_document_template_assignments')) {
      await trx.raw(`ALTER TABLE quote_document_template_assignments
        DROP CONSTRAINT quote_document_template_assignments_pkey,
        ADD PRIMARY KEY (tenant, assignment_id)`);
    }
    if (pending.includes('tax_components')) {
      await trx.raw('ALTER TABLE composite_tax_mappings DROP CONSTRAINT IF EXISTS composite_tax_mappings_tax_component_id_foreign');
      await trx.raw('DROP INDEX IF EXISTS tax_components_tax_component_id_idx');
    }

    await distributeLocalTenantTables(trx, {
      tables: pending,
      colocateWith: 'tenants',
      dropTriggers: {
        ...Object.fromEntries(billing.map(table => [table, ['billing_semantics_mutation']])),
        interactions: ['validate_interaction_type_trigger'],
      },
    });

    // These local children blocked truncation of their parents (including
    // indirect parents) in 20261215120100. Retry only the affected chains.
    if (pending.includes('time_entries')) {
      await truncateLocalHeaps(trx, ['time_periods', 'time_sheets']);
    }
    if (pending.includes('quote_document_template_assignments')) {
      await truncateLocalHeaps(trx, ['quote_document_templates']);
    }
    if (detach) {
      await trx.raw(`ALTER TABLE marketing_engagements ADD CONSTRAINT ??
        FOREIGN KEY (tenant, interaction_id) REFERENCES interactions (tenant, interaction_id)
        ON DELETE CASCADE`, [engagementKey]);
    }
    for (const [child, column, parent, id] of [
      ['service_types', 'standard_service_type_id', 'standard_service_types', 'id'],
      ['interaction_types', 'system_type_id', 'system_interaction_types', 'type_id'],
    ]) {
      const key = `${child}_${column}_foreign`;
      if (pending.includes(child) && !(await hasConstraint(trx, child, key))) {
        await trx.raw('ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (??) REFERENCES ?? (??) ON DELETE SET NULL',
          [child, key, column, parent, id]);
      }
    }
  });
};

exports.down = async function down() {};
exports.config = { transaction: false };
