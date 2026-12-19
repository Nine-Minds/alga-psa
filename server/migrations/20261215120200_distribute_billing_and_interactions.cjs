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
// with tenant. Restore both SET NULL keys from 20261215120000. FK definitions
// come from the fresh catalog. The production comparison covered table types,
// triggers and keys.
//
// Temporarily detach the following local FKs so truncation cannot cascade
// into local rows. The bucket services name is truncated to 63 bytes by PG.
const detachLocalKeys = [
  'marketing_engagements_tenant_interaction_id_foreign',
  'contract_template_line_buckets_tenant_template_line_id_foreign',
  'contract_template_line_bucket_services_tenant_template_line_id_',
  'contract_tpl_line_defaults_line_fk',
  'contract_tpl_fixed_config_line_fk',
  'contract_template_line_services_line_fk',
  'contract_tpl_line_terms_line_fk',
  'contract_template_prices_line_fk',
  'contract_template_price_sets_template_fk',
  'contract_tpl_pricing_template_fk',
];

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
    if (pending.includes('time_entries')) {
      if (await hasConstraint(trx, 'invoice_time_entries', 'invoice_time_entries_entry_id_foreign')) {
        await trx.raw('ALTER TABLE invoice_time_entries DROP CONSTRAINT IF EXISTS invoice_time_entries_entry_id_foreign');
        // migration-lint: allow 2 - reject cross-tenant legacy links before moving either table to shards, rolling both back on failure
        await trx.raw(`ALTER TABLE invoice_time_entries ADD CONSTRAINT invoice_time_entries_entry_id_foreign
          FOREIGN KEY (tenant, entry_id) REFERENCES time_entries (tenant, entry_id)`);
      }
      // migration-lint: allow 3 - Citus requires tenant in every unique key, and the invoice FK now uses the existing tenant PK
      await trx.raw('ALTER TABLE time_entries DROP CONSTRAINT IF EXISTS time_entries_entry_id_unique');
    }
    if (pending.includes('usage_tracking')) {
      if (await hasConstraint(trx, 'invoice_usage_records', 'invoice_usage_records_usage_id_foreign')) {
        await trx.raw('ALTER TABLE invoice_usage_records DROP CONSTRAINT IF EXISTS invoice_usage_records_usage_id_foreign');
        // migration-lint: allow 2 - reject cross-tenant usage links before distribution so the whole upgrade can roll back
        await trx.raw(`ALTER TABLE invoice_usage_records ADD CONSTRAINT invoice_usage_records_usage_id_foreign
          FOREIGN KEY (tenant, usage_id) REFERENCES usage_tracking (tenant, usage_id)`);
      }
      // migration-lint: allow 3 - Citus refuses the global usage key, and the replacement invoice FK uses the tenant PK
      await trx.raw('ALTER TABLE usage_tracking DROP CONSTRAINT IF EXISTS usage_tracking_usage_id_unique');
    }
    if (pending.includes('contract_templates')) {
      // migration-lint: allow 3 - the tenant PK preserves template identity and Citus cannot distribute the global unique key
      await trx.raw('ALTER TABLE contract_templates DROP CONSTRAINT IF EXISTS contract_templates_template_id_unique');
    }
    if (pending.includes('quote_document_template_assignments')) {
      await trx.raw(`ALTER TABLE quote_document_template_assignments
        DROP CONSTRAINT IF EXISTS quote_document_template_assignments_pkey,
        ADD CONSTRAINT quote_document_template_assignments_pkey PRIMARY KEY (tenant, assignment_id)`);
    }
    if (pending.includes('tax_components')) {
      // migration-lint: allow 3 - tenantless mappings cannot reference the tenant PK, and Citus rejects the single-column index
      await trx.raw('ALTER TABLE composite_tax_mappings DROP CONSTRAINT IF EXISTS composite_tax_mappings_tax_component_id_foreign');
      await trx.raw('DROP INDEX IF EXISTS tax_components_tax_component_id_idx');
    }

    await distributeLocalTenantTables(trx, {
      tables: pending,
      colocateWith: 'tenants',
      detachLocalKeys,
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
    if (pending.includes('service_types') &&
        !(await hasConstraint(trx, 'service_types', 'service_types_standard_service_type_id_foreign'))) {
      // migration-lint: allow 7 - hasConstraint above checks the exact key before adding it to a newly distributed child
      // migration-lint: allow 2 - restore the SET NULL key detached for reference conversion and verify it on every new shard
      await trx.raw(`ALTER TABLE service_types ADD CONSTRAINT service_types_standard_service_type_id_foreign
        FOREIGN KEY (standard_service_type_id) REFERENCES standard_service_types (id) ON DELETE SET NULL`);
    }
    if (pending.includes('interaction_types') &&
        !(await hasConstraint(trx, 'interaction_types', 'interaction_types_system_type_id_foreign'))) {
      // migration-lint: allow 7 - hasConstraint above checks the exact key before adding it to a newly distributed child
      // migration-lint: allow 2 - restore the SET NULL key detached for reference conversion and verify it on every new shard
      await trx.raw(`ALTER TABLE interaction_types ADD CONSTRAINT interaction_types_system_type_id_foreign
        FOREIGN KEY (system_type_id) REFERENCES system_interaction_types (type_id) ON DELETE SET NULL`);
    }
  });
};

exports.down = async function down() {};
exports.config = { transaction: false };
