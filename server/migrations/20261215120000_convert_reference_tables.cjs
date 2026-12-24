'use strict';
const { convertLocalReferenceTables } = require('./utils/citusDistribution.cjs');

// The 2026-12-15 production comparison lists these eleven as reference
// tables and tenants and clients as distributed. Citus 12.1 rejects reference
// FKs to distributed tables, so the fresh chain's tenant_companies_tenant_id_foreign,
// tenant_companies_tenant_client_id_foreign and time_period_settings_tenant_id_foreign
// cannot be enforced in that shape. This follows from the table types, not
// a separate production FK inventory.
//
// Reproduced on 12.1: service_types_standard_service_type_id_foreign and
// interaction_types_system_type_id_foreign (both ON DELETE SET NULL) pull
// their local referrers into Citus metadata, including FKs to tenants. Detach
// them here and restore them after distributing the children in 20261215120200.
exports.up = async function up(knex) {
  await convertLocalReferenceTables(knex, {
    tables: [
      'countries', 'standard_boards', 'standard_categories', 'standard_invoice_templates',
      'standard_priorities', 'standard_service_types', 'standard_task_types',
      'system_interaction_types', 'tax_rate_thresholds', 'tenant_companies', 'time_period_settings',
    ],
    dropForeignKeys: {
      standard_service_types: [['service_types', 'service_types_standard_service_type_id_foreign']],
      system_interaction_types: [['interaction_types', 'interaction_types_system_type_id_foreign']],
      tenant_companies: [
        ['tenant_companies', 'tenant_companies_tenant_id_foreign'],
        ['tenant_companies', 'tenant_companies_tenant_client_id_foreign'],
      ],
      time_period_settings: [['time_period_settings', 'time_period_settings_tenant_id_foreign']],
    },
  });
};

exports.down = async function down() {};
exports.config = { transaction: false };
