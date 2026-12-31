'use strict';
const { distributeLocalTenantTables, inLockBoundedTransaction, pendingLocalTables } = require('./utils/citusDistribution.cjs');

// Distributed with tenants in the 2026-12-15 production comparison. The
// three groups follow pg_constraint on the combined chain, parents first.
// Local import_jobs blocks heap cleanup even when empty. Temporarily
// detach both keys below and restore their original catalog definitions.
const tables = [
  'approval_levels', 'asset_associations', 'asset_history', 'asset_relationships',
  'attribute_definitions', 'bucket_usage', 'chats', 'client_billing_cycles',
  'client_billing_settings', 'client_locations', 'client_tax_rates', 'client_tax_settings',
  'conditional_display_rules', 'contract_line_discounts', 'contract_line_service_bucket_config',
  'contract_line_service_hourly_config', 'custom_fields', 'custom_task_types',
  'default_billing_settings', 'document_associations', 'document_content', 'document_versions',
  'email_processed_attachments', 'email_processed_messages', 'event_catalog', 'invoice_annotations',
  'invoice_charge_details', 'jobs', 'mobile_device_assets', 'network_device_assets', 'next_number',
  'permissions', 'policies', 'printer_assets', 'project_materials', 'project_task_dependencies',
  'project_ticket_links', 'provider_events', 'quote_document_templates', 'quotes', 'resources',
  'roles', 'schedule_entries', 'server_assets', 'service_rate_tiers', 'sessions', 'tag_definitions',
  'task_checklist_items', 'task_resources', 'tax_regions', 'team_members', 'template_sections',
  'ticket_materials', 'ticket_resources', 'time_period_types', 'time_periods', 'user_preferences',
  'user_type_rates', 'workflow_form_definitions', 'workflow_task_history', 'workstation_assets',

  'approval_thresholds', 'document_block_content', 'invoice_charge_fixed_details', 'job_details',
  'layout_blocks', 'messages', 'quote_access_links', 'quote_activities', 'quote_items',
  'role_permissions', 'schedule_conflicts', 'schedule_entry_assignees', 'tag_mappings',
  'tag_references', 'tax_rates', 'tenant_time_period_settings', 'time_sheets', 'user_roles',
  'workflow_form_schemas',

  'tenant_settings', 'time_sheet_comments',
];

exports.up = async function up(knex) {
  const pending = await pendingLocalTables(knex, tables);
  if (!pending.length) return;
  // Keep cleanup in the same transaction as distribution. Otherwise a
  // failed truncate leaves a managed table that a retry would skip.
  await inLockBoundedTransaction(knex, trx => distributeLocalTenantTables(trx, {
    tables: pending,
    colocateWith: 'tenants',
    detachLocalKeys: ['import_jobs_tenant_job_id_foreign', 'import_jobs_source_doc_assoc_foreign'],
  }));
};

exports.down = async function down() {};
exports.config = { transaction: false };
