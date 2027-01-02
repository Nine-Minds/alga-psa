import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_ALLOWLISTED_TABLES, AMP_BILLING_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';

let storage: LocalStorageProvider, db: Knex, directory: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  // The billing engine names no tenant: it takes the one it runs under.
  createTenantKnex: async (tenant?: string) => ({ knex: db, tenant: tenant ?? await (await original<typeof import('@alga-psa/db')>()).getTenantContext() }),
}));

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { estimateExportMemory } from '@alga-psa/jobs/lib/migrations/exportMemory';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { BILLING_DETAIL_OF, uncarriedBillingColumns, UNCARRIED_DETAILS } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import { restoreSkippedServicePeriod } from '@alga-psa/billing/lib/billing/restoreSkippedServicePeriod';
import { recurringSchedule } from '@alga-psa/jobs/lib/migrations/workspaceBillingSupport';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

beforeAll(async () => {
  db = openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-billing-detail-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

const names = ['user', 'client', 'contact', 'location', 'board', 'status', 'priority', 'ticket', 'projectStatus', 'project', 'phase', 'task', 'link',
  'time', 'sheet', 'period', 'profile', 'rate', 'component', 'serviceType', 'service', 'otherService', 'term', 'contract', 'renewal', 'assignment', 'line', 'config',
  'invoice', 'charge', 'credit', 'detail', 'quote', 'quoteItem', 'decision', 'block', 'billingConfig', 'entry', 'asset', 'assetKind'] as const;
type Ids = Record<typeof names[number], string>;

/** A tenant that uses every billing detail a full transfer restores. */
async function seed(tenant: string): Promise<Ids> {
  const id = Object.fromEntries(names.map(name => [name, randomUUID()])) as Ids;
  const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  await db('tenants').insert({ tenant, client_name: 'Billing detail', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await insert('users', { user_id: id.user, username: id.user, email: `${id.user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  await insert('tenant_payment_terms', { payment_term_id: id.term, name: 'Mid-month', kind: 'next_month_day', days: 15, sort_order: 2 });
  // Listed first although its name sorts last.
  await insert('tenant_payment_terms', { payment_term_id: randomUUID(), name: 'Net 75', kind: 'days', days: 75, sort_order: 1 });
  await insert('clients', { client_id: id.client, client_name: 'Customer', default_currency_code: 'USD', payment_terms: id.term,
    tax_id_number: 'TAX-42', tax_exemption_certificate: 'CERT-9', credit_limit: 250000 });
  await insert('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Head office', is_default: true, payment_terms: id.term });
  await insert('contacts', { contact_name_id: id.contact, client_id: id.client, full_name: 'Casey Buyer', email: `${id.contact}@example.invalid` });
  await insert('client_locations', { location_id: id.location, client_id: id.client, location_name: 'Office', address_line1: '1 Main St', city: 'Boston',
    country_code: 'US', country_name: 'United States', default_billing_profile_id: id.profile });
  await insert('boards', { board_id: id.board, board_name: 'Renewals' });
  await insert('statuses', { status_id: id.status, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 0, board_id: id.board });
  await insert('priorities', { priority_id: id.priority, priority_name: 'High', item_type: 'ticket', order_number: 1, created_by: id.user });
  await insert('tickets', { ticket_id: id.ticket, ticket_number: 'T-1', title: 'Billable work', client_id: id.client, board_id: id.board, status_id: id.status,
    entered_by: id.user, entered_at: '2026-10-01T00:00:00Z', billing_profile_id: id.profile });
  await insert('asset_type_registry', { type_id: id.assetKind, slug: 'workstation', name: 'Workstation', fields_schema: '[]', is_builtin: true });
  await insert('assets', { asset_id: id.asset, asset_tag: id.asset, name: 'Laptop', status: 'active', client_id: id.client, asset_type: 'workstation', billing_profile_id: id.profile });
  await insert('tax_regions', { region_code: 'AMP', region_name: 'Local' });
  await insert('tax_rates', { tax_rate_id: id.rate, region_code: 'AMP', tax_percentage: 5, start_date: '2026-01-01', conditions: { applies_to: 'services' } });
  await insert('tax_components', { tax_component_id: id.component, tax_rate_id: id.rate, name: 'State', sequence: 1, rate: 5, conditions: { zone: 'A' } });
  await insert('service_types', { id: id.serviceType, name: 'Support' });
  for (const [service_id, service_name] of [[id.service, 'Support hour'], [id.otherService, 'Project hour']]) {
    await insert('service_catalog', { service_id, service_name, custom_service_type_id: id.serviceType, billing_method: 'hourly', unit_code: 'hour', cost: 4200, cost_currency: 'CAD', sku: `SKU-${service_name}` });
  }
  await insert('service_catalog_mode_defaults', { service_id: id.service, billing_mode: 'usage', currency_code: 'USD', rate: 900 });
  await insert('tenant_units_of_measure', { code: 'seat-week', label: 'Seat week', kind: 'other' });
  await insert('user_cost_rates', { user_id: id.user, cost_rate: 3500, effective_from: '2026-01-01' });
  await insert('default_billing_settings', { default_currency_code: 'USD', enable_credit_expiration: false, credit_expiration_days: 45, credit_expiration_notification_days: [20, 5],
    credit_application_order: 'oldest_first', default_renewal_mode: 'auto', default_notice_period_days: 60, default_quote_validity_days: 14, default_payment_terms: id.term,
    renewal_ticket_board_id: id.board, renewal_ticket_status_id: id.status, renewal_ticket_priority: id.priority, renewal_ticket_assignee_id: id.user,
    default_time_entry_service_id: id.service, credit_service_type_restriction_mode: 'selected', credit_eligible_service_type_ids: JSON.stringify([id.serviceType]) });
  await insert('tenant_settings', { default_tax_source: 'internal', default_tax_rate_id: id.rate });
  await insert('client_billing_settings', { client_id: id.client, zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false, credit_eligible_service_type_ids: JSON.stringify([id.serviceType]) });
  // Projects bill through their own configuration, schedule and rates.
  await insert('statuses', { status_id: id.projectStatus, name: 'Active', status_type: 'project', item_type: 'project', order_number: 0 });
  await insert('projects', { project_id: id.project, project_name: 'Rollout', client_id: id.client, status: id.projectStatus, project_number: 'P-1', wbs_code: '1', billing_profile_id: id.profile, service_id: id.otherService });
  await insert('project_phases', { phase_id: id.phase, project_id: id.project, phase_name: 'Build', status: 'pending', order_number: 0, wbs_code: '1.1', service_id: id.otherService });
  await insert('project_tasks', { task_id: id.task, phase_id: id.phase, task_name: 'Configure', wbs_code: '1.1.1', service_id: id.service });
  await insert('project_ticket_links', { link_id: id.link, project_id: id.project, phase_id: id.phase, task_id: id.task, ticket_id: id.ticket, bill_under_project: true });
  // The quote a contract was converted from, with its decision and activity.
  await insert('quotes', { quote_id: id.quote, quote_number: 'Q-1', title: 'Support', client_id: id.client, currency_code: 'USD', subtotal: 10000, total_amount: 10000, status: 'accepted',
    internal_notes: 'Margin is thin', terms_and_conditions_block: JSON.stringify([{ type: 'paragraph', content: 'Net 15' }]), recurring_section_title: 'Every month', onetime_section_title: 'Once',
    accepted_by: id.user, viewed_at: '2026-09-01T10:00:00Z', accepted_at: '2026-09-02T10:00:00Z' });
  await insert('quote_items', { quote_item_id: id.quoteItem, quote_id: id.quote, service_id: id.service, description: 'Support', quantity: 1, unit_price: 10000, total_price: 10000, is_optional: true,
    service_item_kind: 'service', service_name: 'Support hour', service_sku: 'SKU-1', phase: 'Year one', cost: 4200, cost_currency: 'CAD', location_id: id.location, catalog_description: 'On-site', catalog_description_edited: true, unit_code: 'hour', tax_unresolved: true });
  // A line whose text is still the product's own.
  await insert('quote_items', { quote_item_id: randomUUID(), quote_id: id.quote, service_id: id.service, description: 'Setup', quantity: 1, unit_price: 0, total_price: 0,
    service_item_kind: 'service', service_name: 'Support hour', service_sku: 'SKU-1', catalog_description: 'Per the catalog', catalog_description_edited: false, unit_code: 'hour' });
  await insert('quote_decisions', { decision_id: id.decision, quote_id: id.quote, decision: 'accepted', method: 'email_link', contact_id: id.contact, link_id: randomUUID(), signer_name: 'Casey Buyer',
    signer_email: 'casey@example.invalid', selections: { selected_optional_quote_item_ids: [id.quoteItem], deselected_optional_quote_item_ids: [] }, decided_at: '2026-09-02T10:00:00Z' });
  await insert('quote_activities', { quote_id: id.quote, activity_type: 'accepted', description: 'Accepted by email', performed_by: id.user, metadata: { decision_id: id.decision, link_id: randomUUID(), method: 'email_link' } });
  await insert('contracts', { contract_id: id.contract, contract_name: 'Support', currency_code: 'USD', owner_client_id: id.client, billing_timing: 'advance',
    template_metadata: { source_quote_id: id.quote, source_quote_number: 'Q-1', conversion_kind: 'quote_to_contract' } });
  await insert('contracts', { contract_id: id.renewal, contract_name: 'Support renewal', currency_code: 'USD', owner_client_id: id.client, status: 'draft' });
  await db('quotes').where({ tenant, quote_id: id.quote }).update({ converted_contract_id: id.contract });
  await insert('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, billing_profile_id: id.profile, start_date: '2026-01-01', end_date: '2026-12-31', is_active: true,
    use_tenant_renewal_defaults: false, renewal_mode: 'manual', renewal_due_date_action_policy: 'queue_only', decision_due_date: '2026-11-01', renewal_cycle_start: '2026-01-01', renewal_cycle_end: '2026-12-31',
    renewal_cycle_key: 'fixed-term:2026-12-31', assigned_to: id.user, last_action: 'reminded', last_action_by: id.user, last_action_at: '2026-10-05T00:00:00Z', created_ticket_id: id.ticket, created_draft_contract_id: id.renewal,
    renewal_ticket_board_id: id.board, renewal_ticket_status_id: id.status, renewal_ticket_priority: id.priority, renewal_ticket_assignee_id: id.user,
    prepaid_replenishment_tier: 'draft', prepaid_credit_replenishment_amount: 50000, prepaid_bucket_replenishment_minutes: 600, prepaid_replenishment_horizon_days: 30 });
  await insert('contract_lines', { contract_line_id: id.line, contract_id: id.contract, contract_line_name: 'Hourly', contract_line_type: 'Hourly', billing_timing: 'arrears',
    custom_rate: 100, rate_provenance: 'custom', invoice_line_description: 'Managed support, Boston', invoice_line_subtitle: 'Covers all sites' });
  await insert('contract_line_services', { contract_line_id: id.line, service_id: id.service, quantity: 1 });
  await insert('contract_line_service_configuration', { config_id: id.config, contract_line_id: id.line, service_id: id.service, configuration_type: 'Hourly' });
  await insert('user_type_rates', { config_id: id.config, user_type: 'internal', rate: 125.5 });
  await insert('contract_pricing_schedules', { contract_id: id.contract, contract_line_id: id.line, effective_date: '2026-07-01', end_date: '2027-01-01', custom_rate: 12000, notes: 'Second half' });
  await insert('time_entries', { entry_id: id.time, user_id: id.user, start_time: '2026-10-02T10:00:00Z', end_time: '2026-10-02T11:00:00Z', work_date: '2026-10-02', work_timezone: 'UTC',
    work_item_id: id.ticket, work_item_type: 'ticket', billing_mode: 'commercial', billable_duration: 60, service_id: id.service, invoiced: false,
    contract_line_unresolved_reason: 'no_match', catalog_pricing_acknowledged_at: '2026-10-03T00:00:00Z', catalog_pricing_acknowledged_by: id.user });
  await insert('invoices', { invoice_id: id.invoice, invoice_number: 'INV-1', client_id: id.client, client_contract_id: id.assignment, billing_profile_id: id.profile, invoice_date: '2026-10-20', due_date: '2026-11-15',
    subtotal: 10000, tax: 500, total_amount: 10500, status: 'draft', currency_code: 'USD', is_prepayment: true, credit_expiration_date: '2027-06-30T00:00:00Z', prepayment_description: 'Block of hours', draft_adjustment_revision: 3,
    payment_term_id: id.term, payment_term_name: 'Mid-month', payment_term_rule: { kind: 'next_month_day', days: 15 }, payment_term_source: 'client', due_date_overridden: false });
  await insert('invoice_charges', { item_id: id.charge, invoice_id: id.invoice, service_id: id.service, description: 'Support', quantity: 1, unit_price: 10000, net_amount: 10000, tax_amount: 500, total_price: 10500,
    external_tax_amount: 512, external_tax_code: 'TX-1', external_tax_rate: 5.12, unit_code: 'hour', unit_label: 'Hour', billing_profile_source: 'contract',
    bundle_presentation: { version: 1, subtitle: null, components: [{ serviceId: id.service, name: 'Support hour', quantity: 1, pricingBasis: 'unit', order: 0, detailItemIds: [id.detail], previousQuantity: null, comparison: 'no_prior_period' }] } });
  await insert('invoice_charges', { item_id: id.credit, invoice_id: id.invoice, description: 'Goodwill', quantity: 2, unit_price: -500, net_amount: -1000, tax_amount: 0, total_price: -1000, is_manual: true, is_manual_credit: true,
    adjustment_source_kind: 'manual_adjustment', adjustment_scope: 'item', adjustment_base_amount: 10000, adjustment_reason: 'Late start', adjustment_period_start: '2026-10-01', adjustment_period_end: '2026-10-31',
    manual_line_metadata: { reason: 'Late start', confirmed_overlap_item_ids: [id.charge], partialPeriod: { version: 1, source_item_id: id.charge, contract_line_id: id.line, units: 2 } } });
  await insert('invoice_charge_details', { item_detail_id: id.detail, item_id: id.charge, service_id: id.service, config_id: id.config, quantity: 1, rate: 10000 });
  await insert('invoice_charge_fixed_details', { item_detail_id: id.detail, base_rate: 100.25, enable_proration: true, fmv: 10000, proportion: 1, allocated_amount: 10000, tax_amount: 500, tax_rate: 5, is_taxable: true, tax_region: 'AMP' });
  await insert('invoice_annotations', { invoice_id: id.invoice, user_id: id.user, content: 'Call before sending', is_internal: true });
  await insert('invoice_time_entries', { invoice_time_entry_id: randomUUID(), invoice_id: id.invoice, entry_id: id.time, item_id: id.charge, work_item_snapshot: { version: 2, workItemType: 'ticket', workItemId: id.ticket,
    ticketNumber: 'T-1', title: 'Billable work', description: null, entryDate: '2026-10-02', billedMinutes: 60, rate: 10000, rateKind: 'uniform', uniformRate: 10000, netAmount: 10000, serviceId: id.service, serviceName: 'Support hour' } });
  // Prepaid hours granted without an invoice or a contract line, partly used.
  await insert('hour_blocks', { block_id: id.block, client_id: id.client, service_id: id.service, total_minutes: 600, remaining_minutes: 540, hourly_rate: 9000, purchase_amount: 90000, currency_code: 'USD', status: 'active',
    purchased_at: '2026-09-01T00:00:00Z', expiration_date: '2027-03-01', source_type: 'grant', notes: 'Goodwill hours' });
  await insert('hour_block_time_allocations', { block_id: id.block, time_entry_id: id.time, minutes: 60 });
  await insert('hour_block_service_scopes', { block_id: id.block, service_id: id.service });
  await insert('hour_block_service_scopes', { block_id: id.block, service_id: id.otherService });
  await insert('hour_block_audit', { block_id: id.block, type: 'grant', reason: 'Goodwill', metadata: { source_invoice_id: id.invoice, previous_remaining_minutes: 600 } });
  await insert('project_billing_configs', { config_id: id.billingConfig, project_id: id.project, contract_id: id.contract, billing_model: 'fixed_price', total_price: 500000, currency: 'USD', invoice_mode: 'standalone',
    cap_amount: 600000, cap_behavior: 'hard_cap', cap_notify_thresholds: JSON.stringify([50, 100]), deposit_treatment: 'deduct_final' });
  await insert('project_billing_schedule_entries', { schedule_entry_id: id.entry, config_id: id.billingConfig, entry_type: 'milestone', description: 'Go-live', percentage: 25.5, trigger_type: 'phase', phase_id: id.phase, status: 'ready', ready_at: '2026-10-10T00:00:00Z', display_order: 1 });
  await insert('project_billing_schedule_entries', { config_id: id.billingConfig, entry_type: 'deposit', description: 'Deposit', amount: 100000, frozen_amount: 100000, trigger_type: 'manual', status: 'invoiced', approved_by: id.user, approved_at: '2026-10-11T00:00:00Z', invoice_id: id.invoice, invoice_charge_id: id.charge });
  await insert('project_billing_cap_usage', { config_id: id.billingConfig, billed_amount: 100000, written_down_amount: 2500, notified_thresholds: JSON.stringify([50]) });
  await insert('project_phase_rate_overrides', { phase_id: id.phase, service_id: id.service, rate: 11000, override_service_id: id.otherService });
  await insert('ticket_fixed_fee_services', { ticket_id: id.ticket, client_id: id.client, service_id: id.service, quantity: 2, rate: 7500, currency_code: 'USD', description: 'After-hours visit' });
  return id;
}

async function exportPackage(tenant: string, name: string) {
  const path = join(directory, `${name}.amp`), notes: WorkspaceExclusionNote[] = [];
  const service = new AmpExportService(db, tenant);
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
  });
  return { path, notes };
}

/** Declarations that stop a transfer; the rest an operator may accept. */
const blocking = (notes: WorkspaceExclusionNote[]) => notes.filter(note => !['RECORDS_NOT_CARRIED', 'DETAILS_NOT_CARRIED'].includes(note.code)).map(note => `${note.code}:${note.entity}`);

async function transfer(path: string) {
  const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
  const digest = (await preflightWorkspaceTransfer(db, path, target)).package.sha256;
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
  try {
    await installer.dispatch(target, migrationJobId, digest, async data => {
      const id = randomUUID();
      await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
      return id;
    });
  } finally { vi.unstubAllEnvs(); }
  return { target, activate: () => installer.activate(target, migrationJobId, digest) };
}

/** The package as a producer of an earlier minor would have sealed it. */
async function asVersion(path: string, formatVersion: string): Promise<string> {
  const rewritten = join(directory, `${randomUUID()}.amp`), reader = new AmpSqliteReader(path);
  try {
    const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of AMP_ALLOWLISTED_TABLES) if (table !== 'amp_manifest') rows[table] = reader.allRows(table as AmpTable).map(row => ({ ...row }));
    for (const row of rows.client_contracts) delete row.arrears_hold_through;
    const files = await Promise.all(reader.attachmentDigests().map(async sha256 => {
      const filePath = join(directory, sha256);
      await copyFile(reader.attachmentPath(sha256)!, filePath);
      return { sha256, size: reader.attachmentSize(sha256)!, filePath };
    }));
    new AmpPackageBuilder(rewritten).write({ ...manifest, format_version: formatVersion } as never, rows, files);
    return rewritten;
  } finally { reader.close(); }
}

function assignmentOf(path: string): { version: string; row: Record<string, unknown>; columns: string[] } {
  const reader = new AmpSqliteReader(path);
  try {
    return { version: String(reader.manifestRows()[0].format_version), row: reader.allRows('client_contracts')[0], columns: reader.columnNames('client_contracts') };
  } finally { reader.close(); }
}

type PeriodState = 'due' | 'held' | 'released' | 'left';

/**
 * A Fixed arrears line of 100.00 a month under the seeded contract, with its period for June 2026 in the given state.
 * The assignment is set to end on the 15th of that month, so half of the period is owed.
 */
async function endedLine(tenant: string, id: Ids, name: string, state: PeriodState) {
  const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  const line = randomUUID(), config = randomUUID();
  await db('client_contracts').where({ tenant, client_contract_id: id.assignment }).update({ end_date: '2026-06-15' });
  await insert('contract_lines', { contract_line_id: line, contract_id: id.contract, contract_line_name: name, contract_line_type: 'Fixed',
    billing_timing: 'arrears', billing_frequency: 'monthly', custom_rate: 10000, rate_provenance: 'custom', enable_proration: true });
  await insert('contract_line_services', { contract_line_id: line, service_id: id.otherService, quantity: 1 });
  await insert('contract_line_service_configuration', { config_id: config, contract_line_id: line, service_id: id.otherService, configuration_type: 'Fixed' });
  await insert('contract_line_service_fixed_config', { config_id: config });
  const period = {
    schedule_key: recurringSchedule(tenant, { obligation_id: line, cadence_owner: 'client', due_position: 'arrears' }),
    period_key: 'period:2026-06-01:2026-07-01', obligation_id: line, charge_family: 'fixed', cadence_owner: 'client', due_position: 'arrears',
    service_period_start: '2026-06-01', service_period_end: '2026-07-01', invoice_window_start: '2026-07-01', invoice_window_end: '2026-08-01',
    activity_window_start: '2026-06-01', activity_window_end: '2026-06-16', source_rule_version: 'test',
  };
  const row = (values: Record<string, unknown>) => insert('recurring_service_periods', { ...period, record_id: randomUUID(), ...values });
  const repair = { provenance_kind: 'repair' };
  if (state === 'due') await row({ revision: 1, lifecycle_state: 'generated', provenance_kind: 'generated' });
  if (state === 'held') await row({ revision: 1, lifecycle_state: 'skipped', reason_code: 'ended_contract_period_held', ...repair });
  if (state === 'left') await row({ revision: 1, lifecycle_state: 'skipped', reason_code: 'ended_contract_period_left_unbilled', ...repair });
  if (state === 'released') {
    const held = randomUUID();
    await insert('recurring_service_periods', { ...period, record_id: held, revision: 1, lifecycle_state: 'superseded', reason_code: 'ended_contract_period_held', ...repair });
    await row({ revision: 2, lifecycle_state: 'edited', reason_code: 'ended_contract_period_released', supersedes_record_id: held, ...repair });
  }
  return line;
}

/** Every period of the named lines, by line and revision. */
const periodsOf = async (tenant: string) => (await db('recurring_service_periods as p')
  .join('contract_lines as l', function () { this.on('l.tenant', 'p.tenant').andOn('l.contract_line_id', 'p.obligation_id'); })
  .where('p.tenant', tenant).orderBy(['l.contract_line_name', 'p.revision'])
  .select('l.contract_line_name as line', 'p.revision', 'p.lifecycle_state as state', 'p.provenance_kind as provenance', 'p.reason_code as reason'));

/** What invoicing June's arrears would charge, by line name. */
async function billableInJuly(tenant: string): Promise<Record<string, number>> {
  const { client_id } = await db('client_contracts').where({ tenant }).first('client_id');
  const amounts = await runWithTenant(tenant, () => new BillingEngine().previewFixedChargeAmountsForInvoiceWindow(client_id, '2026-07-01', '2026-08-01'));
  const names = new Map((await db('contract_lines').where({ tenant })).map(line => [line.contract_line_id, line.contract_line_name]));
  return Object.fromEntries([...amounts].map(([line, amount]) => [names.get(line), amount]));
}

const cutoffOf = async (tenant: string) => (await db('client_contracts').where({ tenant })
  .select(db.raw('arrears_hold_through::text as cutoff'), 'is_active'))[0];

describe('final periods of ended contracts in a full transfer', () => {
  it('carries the cutoff, and held, released and left-unbilled periods as they stand', async () => {
    const source = randomUUID(), id = await seed(source);
    for (const state of ['held', 'released', 'left'] as const) await endedLine(source, id, state, state);
    await db('client_contracts').where({ tenant: source }).update({ arrears_hold_through: '2026-08-01' });
    const { path, notes } = await exportPackage(source, 'with-cutoff');
    expect(blocking(notes)).toEqual([]);
    expect(assignmentOf(path)).toMatchObject({ version: '2.20.0', row: { arrears_hold_through: '2026-08-01' } });

    const { target, activate } = await transfer(path);
    expect((await activate()).state).toBe('activated');
    expect(await cutoffOf(target)).toEqual({ cutoff: '2026-08-01', is_active: true });
    expect(await periodsOf(target)).toEqual(await periodsOf(source));
    expect((await periodsOf(target)).map(row => [row.line, row.revision, row.state, row.reason])).toEqual([
      ['held', 1, 'skipped', 'ended_contract_period_held'],
      ['left', 1, 'skipped', 'ended_contract_period_left_unbilled'],
      ['released', 1, 'superseded', 'ended_contract_period_held'],
      ['released', 2, 'edited', 'ended_contract_period_released'],
    ]);
    expect(await billableInJuly(target)).toEqual({ released: 5000 });
  }, 240_000);

  it('holds the past final periods of a package written before the cutoff existed', async () => {
    const source = randomUUID(), id = await seed(source);
    await endedLine(source, id, 'support', 'due');
    const { path } = await exportPackage(source, 'before-cutoff');
    const older = await asVersion(path, '2.18.0');
    expect(assignmentOf(older).version).toBe('2.18.0');
    expect(assignmentOf(older).columns).not.toContain('arrears_hold_through');

    const { target, activate } = await transfer(older);
    expect((await activate()).state).toBe('activated');
    const today = new Date().toISOString().slice(0, 10);
    expect(await cutoffOf(target)).toEqual({ cutoff: today, is_active: true });
    expect((await periodsOf(target)).map(row => [row.state, row.provenance, row.reason])).toEqual([['skipped', 'repair', 'ended_contract_period_held']]);
    expect(await billableInJuly(target)).toEqual({});

    const held = await db('recurring_service_periods').where({ tenant: target }).first('record_id');
    await db.transaction(trx => restoreSkippedServicePeriod(trx, target, held.record_id, { may: { ordinary: false, endedContract: true }, onlyHeld: true }));
    expect(await billableInJuly(target)).toEqual({ support: 5000 });
  }, 240_000);

  it('leaves an older package\'s running contract alone', async () => {
    const source = randomUUID(), id = await seed(source);
    await endedLine(source, id, 'support', 'due');
    await db('client_contracts').where({ tenant: source }).update({ end_date: '2099-12-31' });
    const { path } = await exportPackage(source, 'running');
    const { target, activate } = await transfer(await asVersion(path, '2.18.0'));
    expect((await activate()).state).toBe('activated');
    expect(await cutoffOf(target)).toEqual({ cutoff: null, is_active: true });
    expect((await periodsOf(target)).map(row => row.state)).toEqual(['generated']);
  }, 240_000);

  it('bills a contract of a new package that ended without a cutoff', async () => {
    const source = randomUUID(), id = await seed(source);
    await endedLine(source, id, 'support', 'due');
    const { path } = await exportPackage(source, 'ended-after-upgrade');
    expect(assignmentOf(path)).toMatchObject({ version: '2.20.0', row: { arrears_hold_through: null } });
    const { target, activate } = await transfer(path);
    expect((await activate()).state).toBe('activated');
    expect(await cutoffOf(target)).toEqual({ cutoff: null, is_active: true });
    expect((await periodsOf(target)).map(row => [row.state, row.reason])).toEqual([['generated', null]]);
    expect(await billableInJuly(target)).toEqual({ support: 5000 });
  }, 240_000);
});

describe('billing details of a full transfer', () => {
  it('restores prepaid hours, schedules, project billing and every carried column', async () => {
    const source = randomUUID(), id = await seed(source);
    const { path, notes } = await exportPackage(source, 'complete');
    // Nothing a seeded billing table or column holds was left out.
    expect(blocking(notes)).toEqual([]);
    const preflight = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(preflight.issues).toEqual([]);
    expect(preflight.state).toBe('ready');

    const { target, activate } = await transfer(path);
    const own = (table: string) => db(table).where({ tenant: target });
    expect((await own('migration_record_outcomes').where({ action: 'failed' })).map(row => row.errors)).toEqual([]);
    const job = await own('migration_jobs').first();
    expect(job.state, job.error).toBe('completed');
    for (const entity of AMP_BILLING_TABLES) {
      const { table } = WORKSPACE_MAPPING[entity];
      if (!await db.schema.hasTable(table)) continue; // Enterprise schema only
      const rowsOf = (tenant: string) => ownRows(tenantDb(db, tenant), table);
      expect(await rowsOf(target), table).toHaveLength((await rowsOf(source)).length);
    }
    expect(await own('user_type_rates').first()).toMatchObject({ user_type: 'internal', rate: '125.50' });

    const service = await own('service_catalog').where({ service_name: 'Support hour' }).first();
    const otherService = await own('service_catalog').where({ service_name: 'Project hour' }).first();
    const client = await own('clients').first(), profile = await own('client_billing_profiles').first(), user = await own('users').where({ username: id.user }).first();
    const board = await own('boards').where({ board_name: 'Renewals' }).first(), status = await own('statuses').where({ board_id: board.board_id, name: 'Open' }).first();
    const serviceType = (await own('service_types').first()).id, ticket = await own('tickets').first(), contract = await own('contracts').where({ contract_name: 'Support' }).first();
    const line = await own('contract_lines').first(), quote = await own('quotes').first(), invoice = await own('invoices').first();
    const charge = await own('invoice_charges').where({ description: 'Support' }).first(), credit = await own('invoice_charges').where({ description: 'Goodwill' }).first();
    const phase = await own('project_phases').first(), detail = await own('invoice_charge_details').first(), time = await own('time_entries').first();

    // Prepaid hours: the balance, what may draw on it, and what already did.
    const block = await own('hour_blocks').first();
    expect(block).toMatchObject({ client_id: client.client_id, service_id: service.service_id, contract_line_id: null, total_minutes: 600, remaining_minutes: 540, hourly_rate: 9000, status: 'active', source_type: 'grant' });
    expect(await own('hour_block_time_allocations').first()).toMatchObject({ block_id: block.block_id, time_entry_id: time.entry_id, minutes: 60 });
    expect((await own('hour_block_service_scopes').where({ block_id: block.block_id })).map(row => row.service_id).sort()).toEqual([service.service_id, otherService.service_id].sort());
    expect((await own('hour_block_audit').first()).metadata).toEqual({ source_invoice_id: invoice.invoice_id, previous_remaining_minutes: 600 });

    // Rates that apply from a date, and projects billed on their own terms.
    expect(await own('contract_pricing_schedules').first()).toMatchObject({ contract_id: contract.contract_id, contract_line_id: line.contract_line_id, custom_rate: 12000 });
    const config = await own('project_billing_configs').first();
    expect(config).toMatchObject({ contract_id: contract.contract_id, billing_model: 'fixed_price', total_price: '500000', cap_notify_thresholds: [50, 100], deposit_treatment: 'deduct_final' });
    expect(await own('project_billing_schedule_entries').where({ status: 'ready' }).first()).toMatchObject({ config_id: config.config_id, phase_id: phase.phase_id, percentage: '25.5000', invoice_id: null });
    expect(await own('project_billing_schedule_entries').where({ status: 'invoiced' }).first()).toMatchObject({ frozen_amount: '100000', approved_by: user.user_id, invoice_id: invoice.invoice_id, invoice_charge_id: charge.item_id });
    expect(await own('project_billing_cap_usage').first()).toMatchObject({ config_id: config.config_id, billed_amount: '100000', written_down_amount: '2500', notified_thresholds: [50] });
    expect(await own('project_phase_rate_overrides').first()).toMatchObject({ phase_id: phase.phase_id, service_id: service.service_id, rate: '11000', override_service_id: otherService.service_id });
    expect(await own('ticket_fixed_fee_services').first()).toMatchObject({ ticket_id: ticket.ticket_id, service_id: service.service_id, quantity: 2, rate: '7500', is_billed: false, billed_invoice_id: null });

    // The wording, terms and frozen detail of documents a customer already has.
    expect(line).toMatchObject({ invoice_line_description: 'Managed support, Boston', invoice_line_subtitle: 'Covers all sites', rate_provenance: 'custom' });
    expect(contract).toMatchObject({ billing_timing: 'advance', template_metadata: { source_quote_id: quote.quote_id, source_quote_number: 'Q-1', conversion_kind: 'quote_to_contract' } });
    expect(invoice).toMatchObject({ prepayment_description: 'Block of hours', draft_adjustment_revision: 3, payment_term_id: id.term, payment_term_rule: { kind: 'next_month_day', days: 15 }, due_date_overridden: false });
    expect(new Date(invoice.credit_expiration_date).toISOString()).toBe('2027-06-30T00:00:00.000Z');
    expect(charge).toMatchObject({ external_tax_amount: 512, external_tax_code: 'TX-1', external_tax_rate: '5.12', unit_label: 'Hour', is_manual_credit: false });
    expect(charge.bundle_presentation.components[0]).toMatchObject({ serviceId: service.service_id, detailItemIds: [detail.item_detail_id] });
    expect(credit).toMatchObject({ is_manual_credit: true, adjustment_source_kind: 'manual_adjustment', adjustment_base_amount: '10000',
      manual_line_metadata: { confirmed_overlap_item_ids: [charge.item_id], partialPeriod: { source_item_id: charge.item_id, contract_line_id: line.contract_line_id, units: 2 } } });
    expect(await own('invoice_charge_fixed_details').first()).toMatchObject({ item_detail_id: detail.item_detail_id, base_rate: '100.25', allocated_amount: 10000 });
    expect((await own('invoice_time_entries').first()).work_item_snapshot).toMatchObject({ workItemId: ticket.ticket_id, serviceId: service.service_id, billedMinutes: 60, netAmount: 10000, ticketNumber: 'T-1' });
    expect(quote).toMatchObject({ internal_notes: 'Margin is thin', terms_and_conditions_block: [{ type: 'paragraph', content: 'Net 15' }], accepted_by: user.user_id, converted_contract_id: contract.contract_id });
    const quoteItem = await own('quote_items').where({ description: 'Support' }).first(), decision = await own('quote_decisions').first();
    expect(quoteItem).toMatchObject({ service_name: 'Support hour', phase: 'Year one', cost: '4200', cost_currency: 'CAD', catalog_description: 'On-site', catalog_description_edited: true, tax_unresolved: true, location_id: (await own('client_locations').first()).location_id });
    expect(await own('quote_items').where({ description: 'Setup' }).first()).toMatchObject({ catalog_description: 'Per the catalog', catalog_description_edited: false });
    // The assignment has an end date, so the package needs the minor that says what an end date without a cutoff means.
    expect(String(new AmpSqliteReader(path).manifestRows()[0].format_version)).toBe('2.20.0');
    expect(decision).toMatchObject({ signer_name: 'Casey Buyer', link_id: null, selections: { selected_optional_quote_item_ids: [quoteItem.quote_item_id], deselected_optional_quote_item_ids: [] } });
    expect((await own('quote_activities').first()).metadata).toEqual({ decision_id: decision.decision_id, link_id: null, method: 'email_link' });

    // Renewal setup, tenant defaults and the profile each record bills through.
    const assignment = await own('client_contracts').first();
    expect(assignment).toMatchObject({ use_tenant_renewal_defaults: false, renewal_due_date_action_policy: 'queue_only', created_ticket_id: ticket.ticket_id, renewal_ticket_board_id: board.board_id,
      renewal_ticket_assignee_id: user.user_id, prepaid_credit_replenishment_amount: '50000', created_draft_contract_id: (await own('contracts').where({ contract_name: 'Support renewal' }).first()).contract_id });
    expect(await own('default_billing_settings').first()).toMatchObject({ enable_credit_expiration: false, credit_expiration_days: 45, credit_expiration_notification_days: [20, 5], credit_application_order: 'oldest_first',
      default_renewal_mode: 'auto', default_payment_terms: id.term, renewal_ticket_board_id: board.board_id, renewal_ticket_status_id: status.status_id, default_time_entry_service_id: service.service_id, credit_eligible_service_type_ids: [serviceType] });
    expect((await own('tenant_settings').first()).default_tax_rate_id).toBe((await own('tax_rates').first()).tax_rate_id);
    expect((await own('client_billing_settings').first()).credit_eligible_service_type_ids).toEqual([serviceType]);
    expect(client).toMatchObject({ payment_terms: id.term, tax_id_number: 'TAX-42', tax_exemption_certificate: 'CERT-9', credit_limit: '250000' });
    for (const [table, column] of [['tickets', 'billing_profile_id'], ['assets', 'billing_profile_id'], ['projects', 'billing_profile_id'], ['client_locations', 'default_billing_profile_id']]) {
      expect((await own(table).first())[column], table).toBe(profile.billing_profile_id);
    }
    const { findPaymentTerm, listPaymentTerms } = await import('@alga-psa/shared/billingClients/tenantPaymentTerms');
    expect(await listPaymentTerms(db, target)).toEqual(await listPaymentTerms(db, source));
    expect((await listPaymentTerms(db, target)).slice(-2).map(term => term.name)).toEqual(['Net 75', 'Mid-month']);
    expect(await findPaymentTerm(db, target, client.payment_terms)).toMatchObject({ name: 'Mid-month', rule: { days: 15 } });
    expect(time).toMatchObject({ contract_line_unresolved_reason: 'no_match', catalog_pricing_acknowledged_by: user.user_id });
    expect(service).toMatchObject({ unit_code: 'hour', cost: '4200', cost_currency: 'CAD', sku: 'SKU-Support hour' });
    expect(phase.service_id).toBe(otherService.service_id);
    expect((await own('project_ticket_links').first()).bill_under_project).toBe(true);

    // Reconciliation reads the new records too: a changed balance or link stops activation.
    await own('hour_blocks').update({ remaining_minutes: 600 });
    await expect(activate()).rejects.toThrow('hour_blocks.remaining_minutes');
    await own('hour_blocks').update({ remaining_minutes: 540 });
    await own('tickets').update({ billing_profile_id: null });
    await expect(activate()).rejects.toThrow('Billing profile mismatch for tickets');
    await own('tickets').update({ billing_profile_id: profile.billing_profile_id });
    expect((await activate()).state).toBe('activated');
  }, 180_000);

  // The documents below come from the product's own writers, not from shapes this test invented.
  it('restores a package that lacks the quote line flag with every line not edited', async () => {
    const source = randomUUID();
    await seed(source);
    // Nothing was edited and no assignment ends, so the package is stamped before 2.17 and has no such column.
    await db('quote_items').where({ tenant: source }).update({ catalog_description_edited: false });
    await db('client_contracts').where({ tenant: source }).update({ end_date: null });
    const { path } = await exportPackage(source, 'before-2-17');
    const reader = new AmpSqliteReader(path);
    try {
      expect(String(reader.manifestRows()[0].format_version)).not.toBe('2.17.0');
      expect(reader.columnNames('quote_items')).not.toContain('catalog_description_edited');
    } finally { reader.close(); }
    const { target } = await transfer(path);
    const own = (table: string) => db(table).where({ tenant: target });
    expect((await own('migration_record_outcomes').where({ action: 'failed' })).map(row => row.errors)).toEqual([]);
    const lines = await own('quote_items');
    expect(lines).toHaveLength(2);
    expect(lines.map(line => line.catalog_description_edited)).toEqual([false, false]);
    expect(lines.map(line => line.catalog_description).sort()).toEqual(['On-site', 'Per the catalog']);
  }, 180_000);

  it('transfers the history ordinary billing work leaves behind', async () => {
    const source = randomUUID(), id = await seed(source);
    const [{ default: Quote }, { default: QuoteActivity }, { persistManualInvoiceCharges }, { releaseAndVoidLinkedBlock }] = await Promise.all([
      import('@alga-psa/billing/models/quote'), import('@alga-psa/billing/models/quoteActivity'),
      import('@alga-psa/billing/services/invoiceService'), import('@alga-psa/billing/services/prepaidBlockLifecycleService')]);
    const revision = await Quote.createRevision(db, source, id.quote, id.user);
    // An email provider's message id can itself be a UUID.
    const messageId = randomUUID();
    await QuoteActivity.create(db, source, { quote_id: id.quote, activity_type: 'sent', description: 'Sent', performed_by: id.user,
      metadata: { recipients: ['casey@example.invalid'], email_sent: true, message_id: messageId, deliveries: [{ email: 'casey@example.invalid', success: true, message_id: messageId, link_id: randomUUID() }] } });
    await db.transaction(async trx => {
      await persistManualInvoiceCharges(trx, id.invoice, [{ description: 'Taxed visit', service_id: id.service, quantity: 1, rate: 2500, tax_rate_id: id.rate,
        manual_line_metadata: { reason: 'After hours', tax_rate_id: id.rate } }], await trx('clients').where({ tenant: source }).first(),
        { user: { id: id.user }, expires: '2027-01-01' } as Parameters<typeof persistManualInvoiceCharges>[4], source);
      await releaseAndVoidLinkedBlock(trx, source, { blockId: id.block, status: 'active', contractLineId: null, issuanceId: null,
        invoiceId: id.invoice, userId: id.user, now: new Date().toISOString(), reason: 'Invoice voided' });
    });
    const { path, notes } = await exportPackage(source, 'written-by-the-product');
    expect(blocking(notes)).toEqual([]);

    const { target, activate } = await transfer(path);
    const own = (table: string) => db(table).where({ tenant: target });
    const job = await own('migration_jobs').first();
    expect(job.state, job.error).toBe('completed');
    const charge = await own('invoice_charges').where({ description: 'Taxed visit' }).first();
    expect(charge.manual_line_metadata).toEqual({ reason: 'After hours', tax_rate_id: (await own('tax_rates').first()).tax_rate_id });
    const revised = await own('quotes').where({ version: revision.version }).first(), original = await own('quotes').whereNot({ version: revision.version }).first();
    expect((await own('quote_activities').where({ activity_type: 'superseded' }).first()).metadata)
      .toMatchObject({ supersededByQuoteId: revised.quote_id, revised_quote_id: revised.quote_id });
    expect((await own('quote_activities').where({ activity_type: 'created_revision' }).first()).metadata).toMatchObject({ source_quote_id: original.quote_id });
    expect((await own('quote_activities').where({ activity_type: 'sent' }).first()).metadata)
      .toMatchObject({ message_id: messageId, deliveries: [{ message_id: messageId, link_id: null }] });
    expect((await own('hour_block_audit').where({ type: 'allocation_release' }).first()).metadata).toEqual({ time_entry_ids: [(await own('time_entries').first()).entry_id] });
    expect((await activate()).state).toBe('activated');
  }, 180_000);

  // PDFs are filed by the service that invoice email, quote sending and quote
  // acceptance call; only the render itself is replaced.
  it('carries filed invoice and quote PDFs and contract files with their records', async () => {
    const source = randomUUID(), id = await seed(source);
    const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
    const pdfs = new PDFGenerationService(source);
    const render = vi.spyOn(pdfs as unknown as { renderPdf: () => Promise<unknown> }, 'renderPdf');
    const file = async (name: string, options: Omit<Parameters<typeof pdfs.generateAndStore>[0], 'userId'>) => {
      render.mockResolvedValueOnce({ buffer: Buffer.from(`%PDF ${name}`), templateId: 'standard-default', templateVersion: 1, renderedLocale: 'en' });
      return pdfs.generateAndStore({ ...options, userId: id.user });
    };
    const invoicePdf = await file('invoice', { invoiceId: id.invoice });
    const sent = await file('sent quote', { quoteId: id.quote });
    const signed = await file('signed quote', { quoteId: id.quote, quoteVariant: 'signed', acceptance: {} as never });
    for (const stored of [invoicePdf, sent, signed]) expect(stored.document_id).toBeTruthy();
    // A contract somebody uploaded, which nothing could render again.
    const contractBytes = Buffer.from('signed contract'), contractFile = randomUUID(), contractDocument = randomUUID(), contractPath = `${source}/contract.pdf`;
    await storage.upload(contractBytes, contractPath, { mime_type: 'application/pdf' });
    await db('external_files').insert({ tenant: source, file_id: contractFile, file_name: 'contract.pdf', original_name: 'contract.pdf', mime_type: 'application/pdf', file_size: contractBytes.length, storage_path: contractPath, uploaded_by_id: id.user });
    await db('documents').insert({ tenant: source, document_id: contractDocument, document_name: 'Signed contract.pdf', user_id: id.user, created_by: id.user, file_id: contractFile, mime_type: 'application/pdf' });
    const link = (document_id: string, entity_type: string, entity_id: string) => db('document_associations').insert({ tenant: source, association_id: randomUUID(), document_id, entity_type, entity_id });
    await link(contractDocument, 'contract', id.contract);
    // Deleting a draft invoice leaves its PDF's link behind. An opportunity stays at the source and is declared as one.
    await link(contractDocument, 'invoice', randomUUID());
    await link(contractDocument, 'opportunity', randomUUID());

    const { path, notes } = await exportPackage(source, 'filed-documents');
    expect(blocking(notes)).toEqual([]);
    expect(notes).toContainEqual(expect.objectContaining({ code: 'DETAILS_NOT_CARRIED', entity: 'documents' }));
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    // The co-managed customer-admin export still carries none of it.
    const coManaged = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(coManaged.path);
    try {
      expect(reader.allRows('documents')).toEqual([]);
      expect(reader.allRows('files')).toEqual([]);
      for (const entity of AMP_BILLING_TABLES) expect(reader.allRows(entity), entity).toEqual([]);
      expect(reader.allRows('time_records')).toEqual([]);
      expect(reader.allRows('exclusions')).toContainEqual(expect.objectContaining({ reason: 'commercial', detail: expect.stringContaining('1 commercial time record(s)') }));
    } finally { reader.close(); await coManaged.dispose(); }

    const { target, activate } = await transfer(path);
    const own = (table: string) => db(table).where({ tenant: target });
    const job = await own('migration_jobs').first();
    expect(job.state, job.error).toBe('completed');
    /** Every document with its bytes, and what it is linked to by name. */
    const filed = async (tenant: string) => {
      const owners = new Map<string, string>();
      for (const [table, key, name] of [['invoices', 'invoice_id', 'invoice_number'], ['quotes', 'quote_id', 'quote_number'], ['contracts', 'contract_id', 'contract_name'], ['clients', 'client_id', 'client_name']]) {
        for (const row of await db(table).where({ tenant })) owners.set(row[key], row[name]);
      }
      const links = await db('document_associations').where({ tenant });
      return Promise.all((await db('documents').where({ tenant }).whereNotNull('file_id').orderBy('document_name')).map(async document => {
        const hash = createHash('sha256');
        const { storage_path } = await db('external_files').where({ tenant, file_id: document.file_id }).first();
        for await (const chunk of await storage.getReadStream(storage_path)) hash.update(chunk);
        return { name: document.document_name, folder: document.folder_path, visible: document.is_client_visible, sha256: hash.digest('hex'),
          links: links.filter(row => row.document_id === document.document_id && owners.has(row.entity_id)).map(row => `${row.entity_type}:${owners.get(row.entity_id)}`).sort() };
      }));
    };
    const restored = await filed(target);
    expect(restored).toEqual(await filed(source));
    expect(restored.map(document => document.links)).toEqual(expect.arrayContaining([['client:Customer', 'invoice:INV-1'], ['quote:Q-1'], ['contract:Support']]));
    expect(restored).toHaveLength(4);
    expect(await own('document_associations')).toHaveLength(5);
    expect((await activate()).state).toBe('activated');
  }, 180_000);

  it('gives every declaration an id of its own', async () => {
    const source = randomUUID(), user = randomUUID(), document = randomUUID(), unknown = randomUUID();
    await db('tenants').insert({ tenant: source, client_name: 'Small', email: `owner-${source}@example.invalid`, product_code: 'psa' });
    await db('users').insert({ tenant: source, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal' });
    await db('documents').insert({ tenant: source, document_id: document, document_name: 'Datasheet', user_id: user, created_by: user });
    // A kind of record nobody files documents under any more, and one nothing is known about.
    await db('document_associations').insert({ tenant: source, association_id: randomUUID(), document_id: document, entity_type: 'billing_plan', entity_id: randomUUID() });
    await db('documents').insert({ tenant: source, document_id: unknown, document_name: 'Notes', user_id: user, created_by: user });
    await db('document_associations').insert({ tenant: source, association_id: randomUUID(), document_id: unknown, entity_type: 'shipment', entity_id: randomUUID() });
    const { notes } = await exportPackage(source, 'renumbered');
    expect(blocking(notes).sort()).toEqual(['DOCUMENTS_COMMERCIAL:undefined', 'PARENT_UNAVAILABLE:document_links', 'PARENT_UNAVAILABLE:document_links']);
    expect(new Set(notes.map(note => note.packageRecordId)).size).toBe(notes.length);
  });

  it('names the business data it leaves behind and waits for the operator to accept that', async () => {
    const source = randomUUID(), id = await seed(source);
    const declared = async (name: string) => {
      const { path, notes } = await exportPackage(source, name);
      expect(blocking(notes)).toEqual([]);
      return { path, said: notes.map(note => [note.entity, note.fields].filter(Boolean).join(': ')) };
    };
    const before = (await declared('before')).said;
    for (const absent of ['tags', 'opportunities', 'canned_responses']) expect(before).not.toContain(absent);
    expect(before.some(line => /^(tickets|organizations|contacts)/.test(line))).toBe(false);

    await db('tag_definitions').insert({ tenant: source, tag_id: randomUUID(), tag_text: 'vip', tagged_type: 'client' });
    await db('webhooks').insert({ tenant: source, webhook_id: randomUUID(), name: 'Tickets', url: 'https://hooks.example.invalid', signing_secret_vault_path: 'webhooks/one', created_by_user_id: id.user });
    // Carried since 2.10, except for the bundle a ticket is in and automatic invoicing.
    await db('tickets').where({ tenant: source }).update({ due_date: '2026-12-01T00:00:00Z', escalated: true, duplicated_from_ticket_id: randomUUID() });
    await db('clients').where({ tenant: source }).update({ notes: 'Call first', account_manager_id: id.user, auto_invoice: true, properties: { phone: '555', industry: 'Law' } });
    await db('contacts').where({ tenant: source }).update({ notes: 'Prefers email' });
    const opportunity = randomUUID();
    await db('opportunities').insert({ tenant: source, opportunity_id: opportunity, opportunity_number: 'O-1', client_id: id.client, title: 'Support deal', opportunity_type: 'expansion',
      owner_id: id.user, created_by: id.user, currency_code: 'USD', last_activity_at: '2026-09-01T00:00:00Z' });
    await db('quotes').where({ tenant: source }).update({ opportunity_id: opportunity });
    const { path, said } = await declared('after');
    expect(said).toEqual(expect.arrayContaining(['webhooks', 'tickets: bundle', 'organizations: automatic_invoicing', 'opportunities', 'quotes: opportunity']));
    expect(said.some(line => line === 'tags' || line.startsWith('contacts'))).toBe(false);

    const preflight = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(preflight).toMatchObject({ state: 'ready', issues: [] });
    expect(preflight.notCarried).toEqual(expect.arrayContaining(['Webhooks: these records are not part of this export. They hold signing secrets, which never leave a workspace.', 'tickets: the records travel without bundled and duplicated tickets.',
      'Opportunities: these records are not part of this export.', 'quotes: the records travel without linked opportunity.']));
    const unaccepted = randomUUID();
    await expect(new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant: unaccepted, name: 'Waiting', email: 'admin@example.invalid', transfer: true, expectedDigest: preflight.package.sha256 }))
      .rejects.toThrow('TRANSFER_NOT_CARRIED');
    expect(await db('tenants').where({ tenant: unaccepted }).first()).toBeUndefined();

    const { target, activate } = await transfer(path);
    const report = await db('migration_reports').where({ tenant: target, report_type: 'transfer' }).first();
    expect(report.summary.notCarried.sort()).toEqual([...preflight.notCarried].sort());
    expect((await activate()).summary.notCarried!.sort()).toEqual([...preflight.notCarried].sort());
    expect(await db('quotes').where({ tenant: target })).toEqual([expect.objectContaining({ quote_number: 'Q-1', status: 'accepted', opportunity_id: null })]);
  }, 180_000);

  it('carries products with their prices, and every record that names one', async () => {
    const source = randomUUID(), id = await seed(source), product = randomUUID();
    const add = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant: source });
    const measured = async () => (await estimateExportMemory(db, source, { includeBilling: true })).rows;
    await add('service_prices', { service_id: id.service, currency_code: 'USD', rate: 9900 });
    const rows = await measured();
    await add('service_catalog', { service_id: product, service_name: 'Firewall 9000', item_kind: 'product', custom_service_type_id: id.serviceType, billing_method: 'usage', default_rate: 500, sku: 'FW-9000', cost: 300, cost_currency: 'USD' });
    await add('service_prices', { service_id: product, currency_code: 'USD', rate: 500 });
    await add('service_catalog_mode_defaults', { service_id: product, billing_mode: 'usage', currency_code: 'USD', rate: 500 });
    // The memory check counts what the export reads.
    expect(await measured()).toBe(rows + 3);
    await db('invoice_charges').where({ tenant: source, item_id: id.credit }).update({ service_id: product });
    await db('project_tasks').where({ tenant: source, task_id: id.task }).update({ service_id: product });
    await add('contract_line_services', { contract_line_id: id.line, service_id: product, quantity: 1 });

    const { path, notes } = await exportPackage(source, 'products');
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('services').map(row => [row.name, row.item_kind]).sort()).toEqual([['Firewall 9000', 'product'], ['Project hour', 'service'], ['Support hour', 'service']]);
      expect(reader.allRows('exclusions').map(row => row.package_record_id)).not.toContain('commercial-catalog-excluded');
    } finally { reader.close(); }
    expect(blocking(notes)).toEqual([]);
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    // The co-managed export keeps the catalog rows it has always had, without rates, SKU, cost or what makes one a product.
    const coManaged = await new AmpExportService(db, source).exportWorkspace(), shared = new AmpSqliteReader(coManaged.path);
    try {
      expect(shared.allRows('services').find(row => row.name === 'Firewall 9000')).toMatchObject({ default_rate: null, sku: null, cost_minor: null, item_kind: null });
      expect(shared.allRows('exclusions')).toContainEqual(expect.objectContaining({ package_record_id: 'commercial-catalog-excluded', reason: 'commercial' }));
    } finally { shared.close(); await coManaged.dispose(); }

    const { target, activate } = await transfer(path);
    const own = (table: string) => db(table).where({ tenant: target });
    const restored = await own('service_catalog').where({ service_name: 'Firewall 9000' }).first();
    expect(restored).toMatchObject({ item_kind: 'product', sku: 'FW-9000', default_rate: '500', cost: '300' });
    expect(await own('service_prices').where({ service_id: restored.service_id })).toEqual([expect.objectContaining({ rate: 500, currency_code: 'USD' })]);
    expect((await own('invoice_charges').where({ description: 'Goodwill' }).first()).service_id).toBe(restored.service_id);
    expect((await own('project_tasks').first()).service_id).toBe(restored.service_id);
    expect(await own('contract_line_services').where({ service_id: restored.service_id })).toHaveLength(1);
    expect((await activate()).state).toBe('activated');
  }, 180_000);

  it('refuses a tenant whose billing has a table or a column AMP does not carry', async () => {
    const source = randomUUID(), id = await seed(source);
    const add = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant: source });
    // What is added, how it is removed, and the area the declaration names when it is a whole table.
    const unsupported: Array<[string, () => Promise<unknown>, () => Promise<unknown>, string?]> = [
      // Prices of a price book import that nobody finished.
      ['price_list_drafts', async () => {
        const book = randomUUID(), job = randomUUID();
        await add('migration_jobs', { migration_job_id: job, owner_user_id: id.user, source_file_name: 'prices.csv' });
        await add('catalog_price_books', { price_book_id: book, name: 'Spring list', effective_date: '2027-01-01', source_migration_job_id: job });
        await add('catalog_price_book_staged_prices', { migration_job_id: job, price_book_id: book, price_id: randomUUID(), service_id: id.service, currency_code: 'USD', rate: 9500, effective_date: '2027-01-01' });
      }, async () => {
        for (const table of ['catalog_price_book_staged_prices', 'catalog_price_books', 'migration_jobs']) await db(table).where({ tenant: source }).delete();
      }, 'price_list_drafts'],
      // An identity this build cannot place inside a document.
      ['quote_activities', () => db('quote_activities').where({ tenant: source }).update({ metadata: { shipment: randomUUID() } }), () => db('quote_activities').where({ tenant: source }).update({ metadata: {} })],
    ];
    // Enterprise schema only: a quantity a provider reported.
    if (await db.schema.hasTable('marketplace_quantity_applications')) {
      const link = randomUUID(), item = { client_contract_id: id.assignment, contract_line_id: id.line, service_id: id.service, config_id: id.config };
      unsupported.push(['marketplace_quantity_updates', async () => {
        await add('marketplace_contract_item_bindings', { binding_id: link, ...item, quantity_authority: 'contracted', measure: 'seats', unit_of_measure: 'seat', effective_start: '2026-09-01T00:00:00Z' });
        await add('marketplace_quantity_applications', { application_fingerprint: link, binding_id: link, ...item, quantity_authority: 'procured', proration_mode: 'boundary_only', period_start: '2026-09-01', period_end: '2026-10-01',
          effective_period_start: '2026-09-01', baseline_quantity: 1, standing_quantity: 2, preserved_price_policy: 'override' });
      }, async () => {
        for (const table of ['marketplace_quantity_applications', 'marketplace_contract_item_bindings']) await db(table).where({ tenant: source }).delete();
      }, 'marketplace_quantity_updates']);
    }
    for (const [entity, put, take, named] of unsupported) {
      await put();
      const { path, notes } = await exportPackage(source, `unsupported-${entity}`);
      expect(blocking(notes)).toEqual([`FINANCIAL_HISTORY_UNSUPPORTED:${named ?? entity}`]);
      // The records of a carried type arrive, so the declaration names what does not.
      const gap = exportRestoreVerdict({ formats: ['amp'], rowCounts: {}, exclusions: notes }).reasons.find(reason => reason.category === 'money');
      expect(gap?.fields, entity).toBe(named ? undefined : 'record_links');
      const target = randomUUID(), refused = await preflightWorkspaceTransfer(db, path, target);
      expect(refused.issues.map(issue => issue.code), entity).toEqual(['TRANSFER_EXCLUSIONS']);
      await expect(new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant: target, name: 'Refused', email: 'admin@example.invalid', transfer: true, expectedDigest: refused.package.sha256 })).rejects.toThrow('TRANSFER_EXCLUSIONS');
      expect(await db('tenants').where({ tenant: target }).first()).toBeUndefined();
      await take();
    }
    // Schedules are declared, and cost nobody a balance; renewal rules travel.
    const renewalRules = await db.schema.hasTable('marketplace_renewal_window_rules');
    if (renewalRules) await add('marketplace_renewal_window_rules', { scope_kind: 'tenant', lead_days: 30 });
    await add('report_schedules', { report_id: 'billing', name: 'Weekly', recurrence: { frequency: 'weekly', weekday: 1 }, owner_user_id: id.user, created_by: id.user });
    // The comment and the time both travel; only which was logged with which does not.
    const comment = randomUUID(), thread = randomUUID();
    await add('comment_threads', { thread_id: thread, ticket_id: id.ticket, root_comment_id: comment, is_internal: true });
    await add('comments', { comment_id: comment, thread_id: thread, ticket_id: id.ticket, user_id: id.user, author_type: 'internal', note: 'Reset the router', is_internal: true, is_resolution: false });
    await add('comment_time_entries', { comment_id: comment, entry_id: id.time });
    const { path, notes } = await exportPackage(source, 'supported-again');
    expect(blocking(notes)).toEqual([]);
    expect(notes).toContainEqual(expect.objectContaining({ code: 'RECORDS_NOT_CARRIED', entity: 'report_schedules' }));
    expect(notes).toContainEqual(expect.objectContaining({ code: 'RECORDS_NOT_CARRIED', entity: 'comment_time' }));
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('ticket_comments').map(row => row.source_record_id)).toEqual([comment]);
      expect(reader.allRows('time_records').map(row => row.source_record_id)).toContain(id.time);
      expect(reader.allRows('marketplace_renewal_rules')).toHaveLength(renewalRules ? 1 : 0);
    } finally { reader.close(); }
    expect(notes.some(note => note.entity?.startsWith('marketplace_'))).toBe(false);
    expect((await preflightWorkspaceTransfer(db, path, randomUUID())).issues.map(issue => issue.code)).not.toContain('TRANSFER_EXCLUSIONS');
  }, 180_000);

  // alga-2026-0002746: the Xero connection does not travel, so no destination could settle a number that
  // is still waiting for Xero. The invoice arrives numbered by Alga with its provisional number, and the
  // operator is told about it before accepting the transfer.
  it('restores an invoice that was waiting for Xero\'s number as an Alga-numbered invoice and says so', async () => {
    const source = randomUUID(), id = await seed(source);
    const pendingId = randomUUID(), settledId = randomUUID();
    const invoiceRow = { tenant: source, client_id: id.client, billing_profile_id: id.profile, invoice_date: '2026-10-21', due_date: '2026-11-15', subtotal: 0, tax: 0, total_amount: 0, status: 'draft', currency_code: 'USD' };
    await db('invoices').insert({ ...invoiceRow, invoice_id: pendingId, invoice_number: 'PRV-1', invoice_number_source: 'pending_external' });
    await db('invoices').insert({ ...invoiceRow, invoice_id: settledId, invoice_number: 'INV-0042', invoice_number_source: 'external' });
    const { path, notes } = await exportPackage(source, 'xero-numbers');
    expect(blocking(notes)).toEqual([]);
    expect(notes).toContainEqual(expect.objectContaining({ code: 'DETAILS_NOT_CARRIED', entity: 'invoices', fields: 'invoice_numbering' }));

    const { target } = await transfer(path);
    const restored = await db('invoices').where({ tenant: target }).whereIn('invoice_number', ['PRV-1', 'INV-0042']).orderBy('invoice_number');
    expect(restored.map(row => [row.invoice_number, row.invoice_number_source])).toEqual([['INV-0042', 'alga'], ['PRV-1', 'alga']]);
  }, 180_000);

  // A column added to a restored billing table shows up here. Carry it, or add
  // it to this list knowing that a tenant that uses it cannot be transferred.
  it('accounts for every column of the billing tables it restores', async () => {
    const uncarried: string[] = [];
    for (const entity of [...AMP_BILLING_TABLES, 'services', 'time_records'] as const) {
      const { table } = WORKSPACE_MAPPING[entity];
      uncarried.push(...uncarriedBillingColumns(entity, Object.keys(await db(table).columnInfo())).map(column => `${table}.${column}`));
    }
    expect(uncarried.sort()).toEqual([
      'credit_tracking.refund_origin_leg_id', 'invoices.refund_origin_leg_id', 'transactions.refund_origin_leg_id',
    ]);
    expect(uncarried.filter(column => !Object.hasOwn(BILLING_DETAIL_OF, column.split('.')[1])), 'details an admin cannot be told by name').toEqual([]);
  });

  // Declarations are only as good as the column names in them.
  it('declares details by columns that exist', async () => {
    const missing: string[] = [];
    for (const { table, details } of Object.values(UNCARRIED_DETAILS)) {
      const columns = await db(table).columnInfo();
      missing.push(...Object.values(details).flat().filter(column => !columns[column]).map(column => `${table}.${column}`));
    }
    expect(missing).toEqual([]);
  });
});
