import { admittedTransferDelivery } from '@alga-psa/jobs/lib/migrations/transferDispatch';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { Readable } from 'node:stream';
import { AmpPackageBuilder, AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';

const objects = vi.hoisted(() => new Map<string, Buffer>());
const reads = vi.hoisted(() => new Set<string>());
const transport = vi.hoisted(() => ({ failAfterWrite: false }));
let local: LocalStorageProvider | undefined;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => local ?? ({
  getReadStream: async (path: string) => { reads.add(path); const bytes = objects.get(path); if (!bytes) throw new Error('unreadable'); return Readable.from([bytes]); },
  upload: async (stream: AsyncIterable<Buffer>, path: string) => { const chunks: Buffer[] = []; for await (const bytes of stream) chunks.push(bytes); objects.set(path, Buffer.concat(chunks)); if (transport.failAfterWrite) { transport.failAfterWrite = false; throw new Error('provider lost response'); } return { path }; },
  delete: async (path: string) => { objects.delete(path); },
}) } }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during import'); }) }));
import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
vi.mock('@alga-psa/db', async original => ({ ...await original<typeof import('@alga-psa/db')>(), getConnection: async () => db, createTenantKnex: async (tenant = source) => ({ knex: db, tenant }) }));
const session = vi.hoisted(() => ({ allowed: false }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => session.allowed }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ user_id: ids.person, user_type: 'internal', tenant: source }) }));
import { handleTenantExportJob } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { GET } from '@/app/api/migrations/exports/[exportJobId]/download/route';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { AMP_BILLING_TABLES, AMP_ENTITY_REFERENCES, AMP_OPTIONAL_DOMAIN_TABLES, workspaceFields, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import { nativeJson } from '@alga-psa/jobs/lib/migrations/apply/workspaceAppliers';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { audienceColumns } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { isParentScoped, ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';
import '@alga-psa/co-managed/attachmentExport';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';

/** Exports are temp-file artifacts, never buffers: copy the sealed package, then release it. */
const saveExport = async (to: string, result: { path: string; dispose: () => Promise<void> }) => { try { await copyFile(result.path, to); } finally { await result.dispose(); } };
let db: Knex, directory: string, packagePath: string;
const source = randomUUID(), target = randomUUID(), other = randomUUID();
const ids = Object.fromEntries(['person', 'client', 'status', 'project', 'phase', 'task', 'period', 'sheet', 'time', 'calendar', 'interactionKind', 'interaction', 'meeting', 'file', 'document', 'article', 'workflow', 'otherClient', 'session', 'role', 'permission', 'team', 'asset', 'assetKind', 'board', 'ticket', 'ticketStatus', 'thread', 'rootComment', 'replyComment', 'scheduledComment', 'relationship', 'conversationFile', 'privateFile', 'contact', 'phone', 'extraEmail', 'systemKind', 'systemInteraction', 'secondStatus', 'secondTicket', 'priority', 'category', 'severity'].map(key => [key, randomUUID()]));
const bytes = Buffer.from('workspace document bytes\u0000');

beforeAll(async () => {
  // The suite writes tenants and may apply the migration, so it only runs against an isolated database.
  db = openAmpTestDatabase(ampTestDatabaseName(), 12);
  // A fully migrated database already carries the change; re-running it would re-add its constraints NOT VALID.
  const migrated = await db('knex_migrations').where({ name: '20261128120000_amp_workspace_import.cjs' }).first().catch(() => undefined);
  if (!migrated) await createRequire(import.meta.url)('../../../migrations/20261128120000_amp_workspace_import.cjs').up(db);
  directory = await mkdtemp(join(tmpdir(), 'amp-roundtrip-test-')); packagePath = join(directory, 'workspace.amp');
  await db('tenants').insert([{ tenant: source, client_name: 'Source workspace', email: 'source@example.invalid', product_code: 'psa' }, { tenant: other, client_name: 'Other workspace', email: 'other@example.invalid', product_code: 'psa' }]);
  await db('users').insert({ tenant: source, user_id: ids.person, username: `source-${ids.person}`, email: `${ids.person}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false });
  await db('clients').insert({ tenant: source, client_id: ids.client, client_name: 'Customer organization' });
  await db('clients').insert({ tenant: other, client_id: ids.otherClient, client_name: 'DO NOT EXPORT' });
  await db('contacts').insert({ tenant: source, contact_name_id: ids.contact, client_id: ids.client, full_name: 'Customer Contact', email: 'primary@example.invalid' });
  await db('contact_phone_numbers').insert({ tenant: source, contact_phone_number_id: ids.phone, contact_name_id: ids.contact, phone_number: '+15551231234', canonical_type: 'work', is_default: true });
  await db('contact_additional_email_addresses').insert({ tenant: source, contact_additional_email_address_id: ids.extraEmail, contact_name_id: ids.contact, email_address: 'secondary@example.invalid', canonical_type: 'work' });
  await db('boards').insert({ tenant: source, board_id: ids.board, board_name: 'Service Desk' });
  await db('statuses').insert({ tenant: source, status_id: ids.ticketStatus, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 0, board_id: ids.board });
  await db('tickets').insert({ tenant: source, ticket_id: ids.ticket, ticket_number: 'T-1', title: 'Help desk request', client_id: ids.client, board_id: ids.board, status_id: ids.ticketStatus, entered_by: ids.person, entered_at: '2024-03-04T09:15:00.123400Z', attributes: { description: 'Original ticket description' } });
  // A second ticket in another status: the import creates one placeholder status per name, each needing its own position.
  await db('statuses').insert({ tenant: source, status_id: ids.secondStatus, name: 'In Progress', status_type: 'ticket', item_type: 'ticket', order_number: 1, board_id: ids.board });
  // Real workspaces carry ticket catalogs; categories/severities require an author on the target.
  await db('priorities').insert({ tenant: source, priority_id: ids.priority, priority_name: 'High', item_type: 'ticket', order_number: 1 });
  await db('categories').insert({ tenant: source, category_id: ids.category, category_name: 'Network', board_id: ids.board, created_by: ids.person });
  await db('severities').insert({ tenant: source, severity_id: ids.severity, severity_name: 'Major', created_by: ids.person });
  await db('tickets').insert({ tenant: source, ticket_id: ids.secondTicket, ticket_number: 'T-2', title: 'Second request', client_id: ids.client, board_id: ids.board, status_id: ids.secondStatus, priority_id: ids.priority, category_id: ids.category, entered_by: ids.person, entered_at: '2024-05-06T08:00:00Z' });
  await db('comment_threads').insert({ tenant: source, thread_id: ids.thread, root_comment_id: ids.rootComment, ticket_id: ids.ticket, is_internal: false, collaboration_audience: 'requester', created_by: ids.person });
  await db('comments').insert({ tenant: source, comment_id: ids.rootComment, ticket_id: ids.ticket, thread_id: ids.thread, user_id: ids.person, note: 'Customer message', is_internal: false, is_resolution: false });
  await db('comments').insert({ tenant: source, comment_id: ids.replyComment, ticket_id: ids.ticket, thread_id: ids.thread, parent_comment_id: ids.rootComment, user_id: ids.person, note: 'Reply message', is_internal: false, is_resolution: false });
  await db('comments').insert({ tenant: source, comment_id: ids.scheduledComment, ticket_id: ids.ticket, thread_id: ids.thread, user_id: ids.person, note: 'Future message', is_internal: false, is_resolution: false, publish_state: 'scheduled', scheduled_publish_at: new Date(Date.now() + 3600_000) });
  await db('comment_threads').where({ tenant: source, thread_id: ids.thread }).update({ root_comment_id: ids.rootComment });
  await db('asset_type_registry').insert({ tenant: source, type_id: ids.assetKind, slug: 'workstation', name: 'Workstation', fields_schema: JSON.stringify([{ key: 'rack', label: 'Rack', kind: 'text' }]), is_builtin: true });
  await db('assets').insert({ tenant: source, asset_id: ids.asset, asset_tag: `asset-${ids.asset}`, name: 'Customer laptop', status: 'active', client_id: ids.client, asset_type: 'workstation', contact_name_id: ids.contact, warranty_end_date: '2027-11-01', attributes: { rack: 'R-23' } });
  await db('workstation_assets').insert({ tenant: source, asset_id: ids.asset, os_type: 'Linux', cpu_model: 'Example CPU', cpu_cores: 4, ram_gb: 16 });
  await db('statuses').insert({ tenant: source, status_id: ids.status, name: 'Active', status_type: 'project', item_type: 'project', order_number: 0 });
  await db('projects').insert({ tenant: source, project_id: ids.project, project_name: 'Deployment', client_id: ids.client, status: ids.status, project_number: 'P-1', wbs_code: '1' });
  await db('project_phases').insert({ tenant: source, phase_id: ids.phase, project_id: ids.project, phase_name: 'Build', status: 'pending', order_number: 0, wbs_code: '1.1' });
  await db('project_tasks').insert({ tenant: source, task_id: ids.task, phase_id: ids.phase, task_name: 'Configure', wbs_code: '1.1.1' });
  await db('time_periods').insert({ tenant: source, period_id: ids.period, start_date: '2026-11-01', end_date: '2026-11-07' });
  await db('time_sheets').insert({ tenant: source, id: ids.sheet, user_id: ids.person, period_id: ids.period });
  await db('time_entries').insert({ tenant: source, entry_id: ids.time, user_id: ids.person, time_sheet_id: ids.sheet, start_time: '2026-11-02T10:00:00Z', end_time: '2026-11-02T11:00:00Z', work_date: '2026-11-02', work_timezone: 'UTC', work_item_id: ids.task, work_item_type: 'project_task', billing_mode: 'operational', notes: 'Deployment effort' });
  await db('schedule_entries').insert({ tenant: source, entry_id: ids.calendar, title: 'Install window', scheduled_start: '2026-11-03T10:00:00Z', scheduled_end: '2026-11-03T11:00:00Z', status: 'scheduled', work_item_type: 'project_task', work_item_id: ids.task });
  await db('interaction_types').insert({ tenant: source, type_id: ids.interactionKind, type_name: 'Call' });
  await db('interactions').insert({ tenant: source, interaction_id: ids.interaction, type_id: ids.interactionKind, user_id: ids.person, title: 'Customer review', client_id: ids.client });
  // Most interactions reference a global system type (Call, Email, Note...) rather than a tenant type.
  await db('system_interaction_types').insert({ type_id: ids.systemKind, type_name: `AMP system note ${ids.systemKind}` });
  await db('interactions').insert({ tenant: source, interaction_id: ids.systemInteraction, type_id: ids.systemKind, user_id: ids.person, title: 'System-typed note', client_id: ids.client });
  await db('online_meetings').insert({ tenant: source, meeting_id: ids.meeting, subject: 'Review meeting', start_time: '2026-11-03T10:00:00Z', end_time: '2026-11-03T11:00:00Z', interaction_id: ids.interaction, provider: 'teams', provider_meeting_id: 'SECRET-PROVIDER-BINDING' });
  const storagePath = `${source}/uploads/${ids.file}`; objects.set(storagePath, bytes);
  await db('external_files').insert({ tenant: source, file_id: ids.file, file_name: ids.file, original_name: 'guide.txt', mime_type: 'text/plain', file_size: bytes.length, storage_path: storagePath, uploaded_by_id: ids.person });
  await db('documents').insert({ tenant: source, document_id: ids.document, document_name: 'Runbook', user_id: ids.person, created_by: ids.person, file_id: ids.file, ...audienceColumns('organization_private'), content: `Runbook [download](/api/documents/download/${ids.file}?temporary=secret#guide) and \`/api/documents/download/${ids.file}\`` });
  await db('kb_articles').insert({ tenant: source, article_id: ids.article, document_id: ids.document, slug: 'runbook', audience: 'internal', status: 'draft' });
  await db('workflow_definitions').insert({ tenant: source, workflow_id: ids.workflow, name: 'Review procedure', payload_schema_ref: 'payload.Empty.v1', draft_definition: { steps: [] }, trigger: { type: 'event', eventName: 'TICKET_CREATED' }, is_paused: false });
  const folderParent = `ffffffff-${randomUUID().slice(9)}`, folderChild = `00000000-${randomUUID().slice(9)}`;
  await db('document_folders').insert({ tenant: source, folder_id: folderParent, folder_name: 'Parent folder', folder_path: 'Parent', ...audienceColumns('organization_private') });
  await db('document_folders').insert({ tenant: source, folder_id: folderChild, parent_folder_id: folderParent, folder_name: 'Child folder', folder_path: 'Parent/Child', ...audienceColumns('organization_private') });
  await db('teams').insert({ tenant: source, team_id: ids.team, team_name: 'Customer IT' });
  await db('team_members').insert({ tenant: source, team_id: ids.team, user_id: ids.person });
  await db('roles').insert({ tenant: source, role_id: ids.role, role_name: 'Workspace admin', msp: true });
  await db('permissions').insert({ tenant: source, permission_id: ids.permission, resource: 'co_management', action: 'manage', msp: true });
  await db('role_permissions').insert({ tenant: source, role_id: ids.role, permission_id: ids.permission });
  await db('user_roles').insert({ tenant: source, user_id: ids.person, role_id: ids.role });
  await db('sessions').insert({ tenant: source, session_id: ids.session, user_id: ids.person, expires_at: new Date(Date.now() + 3600_000) });
  await db('co_management_relationships').insert({ tenant: source, relationship_id: ids.relationship, sponsor_tenant: other, sponsor_client_id: ids.otherClient, state: 'active', accepted_at: db.fn.now(), accepted_by: ids.person });
  for (const [attachmentId, customer, name, content] of [[ids.conversationFile, source, 'conversation.txt', Buffer.from('conversation bytes')], [ids.privateFile, other, 'MSP PRIVATE FILE', Buffer.from('MSP-private bytes')]] as const) {
    const path = `co-management/${source}/${attachmentId}`; objects.set(path, content);
    const digest = createHash('sha256').update(content).digest('hex');
    await db('co_management_conversation_attachments').insert({ tenant: source, attachment_id: attachmentId, customer_tenant: customer, relationship_id: ids.relationship,
      ticket_id: ids.ticket, thread_id: ids.thread, comment_id: ids.rootComment, actor_tenant: source, actor_user_id: ids.person,
      file_name: name, mime_type: 'text/plain', file_size: content.length, content_hash: digest, request_hash: digest, storage_path: path, status: 'ready', ready_at: db.fn.now() });
  }
  await saveExport(packagePath, await new AmpExportService(db, source).exportWorkspace());
  if (process.env.AMP_WORKSPACE_REVIEW_PACKAGE) await copyFile(packagePath, process.env.AMP_WORKSPACE_REVIEW_PACKAGE);
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); await db?.('system_interaction_types').where({ type_id: ids.systemKind }).delete().catch(() => {}); await db?.destroy(); });

describe('AMP workspace replacement', () => {
  it('restores financial history and profile ownership through the apply worker without dispatch', async () => {
    const refund = randomUUID(), portal = randomUUID(), location = randomUUID(), usage = randomUUID(), deposit = randomUUID();
    const invoice = randomUUID(), payment = randomUUID(), transaction = randomUUID(), credit = randomUUID();
    const profile = randomUUID(), allocation = randomUUID(), link = randomUUID(), otherTransaction = randomUUID();
    await db('client_billing_profiles').insert({ tenant: source, billing_profile_id: profile, client_id: ids.client, name: 'Billing partition', is_default: true });
    const rate = randomUUID(), type = randomUUID(), serviceId = randomUUID(), contract = randomUUID();
    const assignment = randomUUID(), line = randomUUID(), config = randomUUID(), charge = randomUUID(), quote = randomUUID();
    const priceBook = randomUUID(), cycle = randomUUID(), reversal = randomUUID(), reversalTransaction = randomUUID();
    const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant: source });
    await insert('default_billing_settings', { default_currency_code: 'EUR' });
    await db('clients').where({ tenant: source, client_id: ids.client }).update({ default_currency_code: 'CAD', auto_invoice: true, is_inactive: true });
    const auditId = randomUUID();
    await insert('ticket_audit_logs', { audit_id: auditId, ticket_id: ids.ticket, event_type: 'ticket.updated',
      entity_type: 'ticket', entity_id: ids.ticket, actor_type: 'system', source: 'migration', occurred_at: db.fn.now(),
      changes: { title: { from: 'Original', to: 'Updated' } }, details: {} });
    // Declarative tenant policy an activated destination bills under, and the
    // allocator a restored invoice number must not collide with.
    await db('tenant_settings').insert({ tenant: source, default_tax_source: 'external', allow_external_tax_override: true })
      .onConflict('tenant').merge({ default_tax_source: 'external', allow_external_tax_override: true });
    await insert('next_number', { entity_type: 'INVOICE', prefix: 'INV-', padding_length: 6, initial_value: 1, last_number: 412 });
    await insert('next_number', { entity_type: 'QUOTE', prefix: 'QUO-', padding_length: 4, initial_value: 1, last_number: 7 });
    await db('clients').where({ tenant: source, client_id: ids.client }).update({ billing_contact_id: ids.contact });
    // The client's own billing policy: the anchor its cycle windows are counted
    // from, how a zero-dollar invoice is handled, and how its credit expires and
    // is drawn down. A restore without it re-anchors the cadence and changes
    // how credit is applied.
    await insert('client_billing_settings', { client_id: ids.client, zero_dollar_invoice_handling: 'finalized',
      suppress_zero_dollar_invoices: true, billing_cycle_anchor_day_of_month: 15,
      billing_cycle_anchor_reference_date: '2026-01-15T00:00:00.000Z', enable_credit_expiration: true,
      credit_expiration_days: 90, credit_expiration_notification_days: [30, 14], credit_auto_apply_enabled: false,
      credit_application_order: 'oldest_first', has_external_credit: true, external_credit_note: 'Carried from the source',
      prepaid_credit_alert_threshold: 5000, prepaid_credit_alert_currency_code: 'USD',
      notify_client_on_prepaid_alert: true, prepaid_replenishment_tier: 'draft', prepaid_replenishment_horizon_days: 30 });
    await insert('tax_regions', { region_code: 'AMP', region_name: 'Local' });
    await insert('tax_rates', { tax_rate_id: rate, region_code: 'AMP', tax_percentage: 5, start_date: '2026-01-01', currency_code: 'USD' });
    await insert('users', { user_id: portal, username: portal, email: portal + '@example.invalid', hashed_password: 'no-login',
      user_type: 'client', contact_id: ids.contact, is_inactive: false });
    // An inactive, non-default address that is still the billing one: exactly
    // the combination invoice delivery and invoice display read.
    await insert('client_locations', { location_id: location, client_id: ids.client, location_name: 'Tax office', city: 'Boston',
      address_line1: '1 Main St', country_code: 'US', country_name: 'United States', region_code: 'AMP',
      email: 'ap@example.invalid', is_active: false, is_default: false, is_billing_address: true });
    await insert('client_tax_rates', { client_id: ids.client, location_id: location, tax_rate_id: rate, is_default: true });
    await insert('client_tax_settings', { client_id: ids.client, billing_profile_id: profile, is_reverse_charge_applicable: true });
    await insert('tax_components', { tax_component_id: randomUUID(), tax_rate_id: rate, name: 'State', sequence: 1, rate: 500 });
    await insert('service_types', { id: type, name: 'Support' });
    // A future book owns the rate and holds the item inactive until it starts.
    await insert('catalog_price_books', { price_book_id: priceBook, name: 'Spring list', effective_date: '2027-01-01', status: 'scheduled' });
    await insert('service_catalog', { service_id: serviceId, service_name: 'Support hour', custom_service_type_id: type, billing_method: 'hourly', tax_rate_id: rate,
      is_active: false, available_from_price_book_id: priceBook, available_from: '2027-01-01', available_requested_active: true });
    await insert('service_prices', { service_id: serviceId, rate: 10000, currency_code: 'USD', effective_date: '2026-01-01', price_book_id: priceBook });
    await insert('contracts', { contract_id: contract, contract_name: 'Support', currency_code: 'USD', owner_client_id: ids.client });
    await insert('client_contracts', { client_contract_id: assignment, contract_id: contract, client_id: ids.client, billing_profile_id: profile, start_date: '2026-01-01', is_active: true });
    await insert('contract_lines', { contract_line_id: line, contract_id: contract, contract_line_name: 'Hourly', contract_line_type: 'Hourly', billing_timing: 'arrears' });
    await insert('contract_line_services', { contract_line_id: line, service_id: serviceId, quantity: 1 });
    await insert('contract_line_service_configuration', { config_id: config, contract_line_id: line, service_id: serviceId, configuration_type: 'Hourly' });
    await insert('contract_line_service_hourly_config', { config_id: config, minimum_billable_time: 15 });
    await insert('quotes', { quote_id: quote, quote_number: 'Q-1', title: 'Support quote', client_id: ids.client, currency_code: 'USD', subtotal: 10000, tax: 500, total_amount: 10500 });
    await insert('quote_items', { quote_id: quote, service_id: serviceId, description: 'Support', quantity: 1, unit_price: 10000, total_price: 10500, tax_amount: 500 });
    await db('time_entries').where({ tenant: source, entry_id: ids.time }).update({ service_id: serviceId, billing_mode: 'commercial', billable_duration: 60, invoiced: true, contract_line_id: line, tax_rate_id: rate });
    // The settled period this invoice belongs to. Without it the engine would
    // invent a default cycle and re-bill the window.
    await insert('client_billing_cycles', { billing_cycle_id: cycle, client_id: ids.client, billing_profile_id: profile, billing_cycle: 'quarterly',
      effective_date: '2026-01-01', period_start_date: '2026-10-01', period_end_date: '2027-01-01', is_active: true });
    await db('invoices').insert({ tenant: source, invoice_id: invoice, client_contract_id: assignment, invoice_number: 'AMP-HISTORY-1', client_id: ids.client,
      billing_profile_id: profile, billing_cycle_id: cycle, invoice_date: '2026-11-01', due_date: '2026-12-01', subtotal: 10000, tax: 500,
      total_amount: 10500, credit_applied: 1000, status: 'partially_paid', currency_code: 'USD' });
    await insert('usage_tracking', { usage_id: usage, client_id: ids.client, service_id: serviceId, contract_line_id: line,
      usage_date: '2026-11-01', quantity: '2.50', invoiced: true });
    await insert('usage_tracking', { client_id: ids.client, service_id: serviceId, contract_line_id: line,
      usage_date: '2026-11-02', quantity: '1.25', invoiced: false });
    await insert('invoice_usage_records', { invoice_usage_record_id: randomUUID(), invoice_id: invoice, usage_id: usage });
    await insert('invoice_charges', { invoice_id: invoice, item_id: charge, service_id: serviceId, description: 'Support', quantity: 1, unit_price: 10000, net_amount: 10000, tax_amount: 500, total_price: 10500 });
    const detail = randomUUID();
    await insert('invoice_charge_details', { item_detail_id: detail, item_id: charge, service_id: serviceId, config_id: config, quantity: 1, rate: 10000 });
    await insert('recurring_service_periods', { record_id: randomUUID(), obligation_id: line, cadence_owner: 'contract', due_position: 'arrears',
      schedule_key: `schedule:${source}:${line}:contract:arrears`, period_key: 'period:2026-10-01:2026-11-01', revision: 1,
      service_period_start: '2026-10-01', service_period_end: '2026-11-01', invoice_window_start: '2026-11-01', invoice_window_end: '2026-12-01',
      charge_family: 'hourly', lifecycle_state: 'billed', provenance_kind: 'generated', source_rule_version: '1',
      timing_metadata: { boundarySource: 'assignment_start_date', anchorDate: '2026-01-01' },
      invoice_id: invoice, invoice_charge_id: charge, invoice_charge_detail_id: detail, invoice_linked_at: '2026-11-01' });
    await db('invoice_payments').insert({ tenant: source, payment_id: payment, invoice_id: invoice, amount: 3500,
      status: 'completed', payment_method: 'check', metadata: { provider_token: 'NEVER-EXPORT-PAYMENT-TOKEN' } });
    await insert('invoice_payments', { payment_id: refund, invoice_id: invoice, amount: -500, status: 'refunded', payment_method: 'check' });
    // One reversal keyed both ways: row metadata and the sync's reference
    // marker, plus the payment_reversal transaction both writers stamp.
    await insert('invoice_payments', { payment_id: reversal, invoice_id: invoice, amount: -3500, status: 'completed',
      payment_method: 'check', reference_number: `reversal:${payment}`, metadata: { reversed_payment_id: payment } });
    await insert('transactions', { transaction_id: reversalTransaction, invoice_id: invoice, client_id: ids.client,
      billing_profile_id: profile, type: 'payment_reversal', amount: -3500, currency_code: 'USD', balance_after: 2000,
      metadata: { reversed_payment_row: payment } });
    await insert('transactions', { transaction_id: deposit, invoice_id: invoice, client_id: ids.client, billing_profile_id: profile,
      type: 'credit_issuance', balance_after: 2500, amount: 2500, currency_code: 'USD',
      metadata: { project_billing_credit_kind: 'project_deposit', project_id: ids.project } });
    const expectedRows = (entity: string) => entity === 'usage_records' ? 2
      : entity === 'invoice_payments' ? 3 : entity === 'financial_transactions' ? 3 : 1;
    await db('transactions').insert([{ tenant: source, transaction_id: transaction, client_id: ids.client, invoice_id: invoice,
      billing_profile_id: profile, amount: -1000, currency_code: 'USD', type: 'credit_application', balance_after: 1500,
      metadata: { applied_credits: [{ creditId: credit, amount: 1000 }], provider_token: 'NEVER-EXPORT-TRANSACTION-TOKEN' } },
    { tenant: other, transaction_id: otherTransaction, client_id: ids.otherClient, amount: 99999, currency_code: 'USD', type: 'payment' }]);
    await db('credit_tracking').insert({ tenant: source, credit_id: credit, client_id: ids.client, transaction_id: deposit,
      billing_profile_id: profile, amount: '2500.00', remaining_amount: '1500.00', currency_code: 'USD', is_expired: false });
    await db('credit_allocations').insert({ tenant: source, allocation_id: allocation, transaction_id: transaction,
      invoice_id: invoice, billing_profile_id: profile, amount: '1000.00' });
    await db('invoice_time_entries').insert({ tenant: source, invoice_time_entry_id: link, invoice_id: invoice, entry_id: ids.time, item_id: charge });
    try {
      const service = new AmpExportService(db, source);
      const path = join(directory, 'financial-history.amp');
      local = new LocalStorageProvider({ type: 'local', basePath: process.env.AMP_TRANSFER_TEST_STORAGE ?? join(directory, 'storage'), maxFileSize: 50_000_000,
        allowedMimeTypes: ['*/*'], retentionDays: 7 });
      vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
      for (const [key, content] of objects) await local.upload(Readable.from([content]), key, { size: content.length, mime_type: 'text/plain' });
      // Neither inventory entry has readable bytes. A previous export must
      // be classified separately and an unreferenced tombstone ignored.
      for (const deleted of [false, true]) {
        const id = randomUUID();
        await insert('external_files', { file_id: id, file_name: id, original_name: 'old.amp', mime_type: 'application/octet-stream',
          file_size: 123, storage_path: `${source}/uploads/${id}`, uploaded_by_id: ids.person, is_deleted: deleted,
          metadata: deleted ? null : { alga_artifact: 'tenant-export' } });
      }
      const repo = new TenantExportJobRepository(db, source);
      const { exportJobId } = await repo.create({ requestedBy: ids.person, formats: ['amp'], includeFiles: true });
      await handleTenantExportJob({ id: randomUUID(), data: { tenantId: source, userId: ids.person, exportJobId } } as Parameters<typeof handleTenantExportJob>[0]);
      const artifact = (await repo.get(exportJobId))?.artifacts[0];
      expect(artifact?.kind).toBe('amp');
      const download = () => GET(new Request(`https://source.invalid/api/migrations/exports/${exportJobId}/download?artifact=amp`,
        { headers: { 'sec-fetch-site': 'same-origin' } }), { params: Promise.resolve({ exportJobId }) });
      expect((await download()).status).toBe(403);
      session.allowed = true;
      const response = await download();
      expect(response.status).toBe(200);
      const content = Buffer.from(await response.arrayBuffer());
      expect(createHash('sha256').update(content).digest('hex')).toBe(artifact?.sha256);
      await writeFile(path, content);
      expect(await db('tenant_export_downloads').where({ tenant: source, export_job_id: exportJobId })).toHaveLength(1);
      // Exercise the destination's chunked source flow with the exact response
      // body. The receiving account has no co-management relationship.
      const { createUploadSession, receiveChunk, completeUploadSession } = await import('@alga-psa/documents/lib/documentUploadSessions');
      const { handleMigrationPrepareJob } = await import('@alga-psa/jobs/handlers/migrationPrepareHandler');
      const receivingTenant = randomUUID();
      await db('tenants').insert({ tenant: receivingTenant, client_name: 'Receiving account', email: 'receiver@example.invalid', product_code: 'psa' });
      const userId = randomUUID(), migrationJobId = randomUUID();
      const [user] = await db('users').insert({ tenant: receivingTenant, user_id: userId, username: userId, email: userId + '@example.invalid',
        hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false }).returning('*');
      const receiver = { knex: db, tenant: receivingTenant, user };
      const upload = () => createUploadSession({ ...receiver, purpose: 'migration-source', fileName: 'transfer.amp',
        mimeType: null, size: content.length, entityType: null, entityId: null });
      session.allowed = false;
      await expect(upload()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      session.allowed = true;
      vi.mocked(publishWorkflowEvent).mockClear();
      const { sessionId } = await upload();
      await receiveChunk({ knex: db, tenant: receivingTenant, userId, sessionId, contentLength: String(content.length),
        contentRange: `bytes 0-${content.length - 1}/${content.length}`, body: new Response(content).body });
      const { runWithTenant, resumeTenant } = await import('@alga-psa/db');
      const { file } = await runWithTenant(receivingTenant, () => completeUploadSession({ ...receiver, sessionId }));
      await db('migration_jobs').insert({ tenant: receivingTenant, migration_job_id: migrationJobId, owner_user_id: userId, source_type: 'amp',
        state: 'uploaded', source_file_name: 'transfer.amp', source_file_id: file!.file_id, source_file_ids: JSON.stringify([file!.file_id]) });
      await handleMigrationPrepareJob(randomUUID(), { tenantId: receivingTenant, userId, migrationJobId });
      const handoff = await db('migration_jobs').where({ tenant: receivingTenant, migration_job_id: migrationJobId }).first();
      expect(handoff, handoff.error).toMatchObject({ created_target: false, state: 'transfer_review', entity_type: 'workspaces', failure_code: null, package_sha256: artifact?.sha256 });
      expect(await db('migration_staged_records').where({ tenant: receivingTenant, migration_job_id: migrationJobId })).toHaveLength(0);
      expect(publishWorkflowEvent).not.toHaveBeenCalled();
      const { productArtifactFileIds } = await import('@alga-psa/storage/productArtifacts');
      expect(await productArtifactFileIds(db, receivingTenant)).toContain(file!.file_id);
      await db('external_files').where({ tenant: receivingTenant, file_id: file!.file_id }).update({ metadata: null });
      expect(await productArtifactFileIds(db, receivingTenant)).toContain(file!.file_id);
      const validation = validateAmpPackage(path);
      expect(validation).toMatchObject({ valid: true, manifest: { format_version: '2.13.0' } });
      if (process.env.AMP_TRANSFER_REVIEW_PACKAGE) await copyFile(path, process.env.AMP_TRANSFER_REVIEW_PACKAGE);
      const proposedTarget = randomUUID();
      const preflight = await preflightWorkspaceTransfer(db, path, proposedTarget);
      expect(preflight.exclusions.sample).toContainEqual(expect.objectContaining({ package_record_id: 'product-artifacts-excluded' }));
      expect(preflight.issues).toEqual([]);
      expect(preflight.state).toBe('ready');
      expect(preflight.issues.filter(issue => ['TRANSFER_FIELDS_MISSING', 'TRANSFER_DOMAIN_MISSING'].includes(issue.code)
        && AMP_BILLING_TABLES.includes(issue.entity as never))).toEqual([]);
      expect(await db('tenants').where({ tenant: proposedTarget }).first()).toBeUndefined();
      if (process.env.AMP_TRANSFER_PREFLIGHT_REPORT) await writeFile(process.env.AMP_TRANSFER_PREFLIGHT_REPORT, JSON.stringify(preflight, null, 2));
      const reader = new AmpSqliteReader(path);
      try {
        const rows = Object.fromEntries(['invoices', 'invoice_payments', 'financial_transactions', 'credits', 'credit_allocations', 'invoice_time_links', 'billing_profiles']
          .map(entity => [entity, reader.allRows(entity as never)]));
        for (const entity of Object.keys(rows)) expect(rows[entity], entity).toHaveLength(expectedRows(entity));
        expect(rows.credits[0]).toMatchObject({ amount_minor: 2500, remaining_minor: 1500, billing_profile_package_record_id: `billing_profiles:${profile}` });
        expect(rows.financial_transactions.find(row => row.kind === 'credit_application')).toMatchObject({ amount_minor: -1000, balance_after_minor: 1500, currency_code: 'USD' });
        expect(rows.invoice_time_links[0]).toMatchObject({ invoice_package_record_id: `invoices:${invoice}`, time_package_record_id: `time_records:${ids.time}` });
        expect(rows.invoices[0].billing_profile_package_record_id).toBe(`billing_profiles:${profile}`);
        const outstanding = Number(rows.invoices[0].total_minor) - Number(rows.invoices[0].credit_applied_minor) - rows.invoice_payments.reduce((sum, row) => sum + Number(row.amount_minor), 0);
        expect(outstanding).toBe(10000);
        expect(JSON.stringify(rows)).not.toContain('NEVER-EXPORT');
        expect(JSON.stringify(rows)).not.toContain(otherTransaction);
      } finally { reader.close(); }
      const installer = new AmpWorkspaceImportService(db);
      const input = { packagePath: path, targetTenant: proposedTarget, name: 'Isolated transfer', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: preflight.package.sha256 };
      await expect(installer.importPackage({ ...input, targetTenant: other })).rejects.toThrow('TRANSFER_TARGET_NOT_FRESH');
      await expect(installer.importPackage({ ...input, expectedDigest: '0'.repeat(64) })).rejects.toThrow('digest differs');
      expect(await db('tenants').where({ tenant: proposedTarget }).first()).toBeUndefined();
      const admitted = await installer.importPackage(input);
      expect(admitted.state).toBe('ready');
      expect(admitted.plan?.find(row => row.entityType === 'invoices')?.toCreate).toBe(1);
      const jobId = admitted.migrationJobId;
      expect((await installer.importPackage(input)).migrationJobId).toBe(jobId);
      await expect(installer.importPackage({ ...input, packagePath })).rejects.toThrow('TRANSFER_TARGET_NOT_FRESH');
      const own = (table: string) => db(table).where({ tenant: proposedTarget });
      const dispatch = () => installer.dispatch(proposedTarget, jobId, preflight.package.sha256, async data => {
        const id = randomUUID();
        expect(await admittedTransferDelivery(db, proposedTarget, data)).toBe(true);
        expect(await admittedTransferDelivery(db, proposedTarget, { ...data, userId: randomUUID() })).toBe(false);
        await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
        return id;
      });
      vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
      vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
      vi.mocked(publishWorkflowEvent).mockClear();
      try {
        // Simulate a bad provider read after billing commits. Repeating the
        // same admission must reconcile all rows without recreating them.
        const abandoned = new Date(Date.now() - 3600_000).toISOString();
        await own('migration_jobs').update({ state: 'queued', job_id: null, queued_at: abandoned });
        expect(await installer.importPackage(input)).toMatchObject({ state: 'ready', migrationJobId: jobId });
        expect(await admittedTransferDelivery(db, proposedTarget, { migrationJobId: jobId, migrationQueuedAt: abandoned,
          userId: (await own('migration_jobs').first()).owner_user_id })).toBe(false);
        const read = vi.spyOn(local, 'getReadStream').mockResolvedValueOnce(Readable.from([Buffer.from('damaged')]));
        try { await expect(dispatch()).rejects.toThrow('Restored file hash mismatch'); }
        finally { read.mockRestore(); }
        expect((await own('migration_jobs').first()).state).toBe('failed');
        expect(await own('invoices')).toHaveLength(1);
        expect(await own('migration_reports').where({ report_type: 'transfer' })).toHaveLength(0);
        expect(await resumeTenant(db, proposedTarget, 'amp_workspace_review')).toBe(false);
        expect(await installer.importPackage(input)).toMatchObject({ state: 'ready', migrationJobId: jobId });
        expect(await own('migration_record_outcomes').where({ attempt: 1 }).first()).toBeDefined();
        await dispatch();
        const job = await own('migration_jobs').where({ migration_job_id: jobId }).first();
        const failures = await own('migration_record_outcomes').where({ action: 'failed' });
        expect(failures.map(row => row.errors)).toEqual([]);
        expect(job.state, job.error).toBe('completed');
        expect(publishWorkflowEvent).not.toHaveBeenCalled();
        for (const entity of AMP_BILLING_TABLES) {
          if (AMP_OPTIONAL_DOMAIN_TABLES.includes(entity)) continue; // not in Community's schema
          const rowsOf = (tenant: string) => ownRows(tenantDb(db, tenant), WORKSPACE_MAPPING[entity].table);
          expect(await rowsOf(proposedTarget), entity).toHaveLength((await rowsOf(source)).length);
        }
        const restoredLocation = await own('client_locations').first();
        expect(restoredLocation).toMatchObject({ region_code: 'AMP', email: 'ap@example.invalid',
          is_active: false, is_default: false, is_billing_address: true });
        // Declarative tenant policy and the allocator, restored where the
        // source left them: the next invoice number cannot collide with history.
        expect((await own('tenant_settings').first()).default_tax_source).toBe('external');
        expect(await own('next_number').where({ entity_type: 'INVOICE' }).first())
          .toMatchObject({ prefix: 'INV-', last_number: '412' });
        expect(Number((await own('next_number').where({ entity_type: 'QUOTE' }).first()).last_number)).toBe(7);
        // The client's own policy: a cadence anchor that is not today's default,
        // and credit rules the drawdown reads before it applies anything.
        expect(await own('client_billing_settings').first()).toMatchObject({
          zero_dollar_invoice_handling: 'finalized', suppress_zero_dollar_invoices: true,
          billing_cycle_anchor_day_of_month: 15, credit_expiration_days: 90,
          credit_expiration_notification_days: [30, 14], credit_auto_apply_enabled: false,
          credit_application_order: 'oldest_first', has_external_credit: true,
          external_credit_note: 'Carried from the source', prepaid_credit_alert_currency_code: 'USD',
        });
        // The cadence an invoice settled, and the book that owns its rate.
        const restoredCycle = await own('client_billing_cycles').first();
        expect(restoredCycle).toMatchObject({ billing_cycle: 'quarterly', is_active: true });
        const restoredBook = await own('catalog_price_books').first();
        expect(restoredBook).toMatchObject({ name: 'Spring list', status: 'scheduled' });
        expect((await own('service_prices').first()).price_book_id).toBe(restoredBook.price_book_id);
        expect(await own('service_catalog').first()).toMatchObject({ is_active: false,
          available_from_price_book_id: restoredBook.price_book_id, available_requested_active: true });
        // A reversal that kept its identity cannot be offered for reversal again.
        const restoredPayment = await own('invoice_payments').where({ amount: 3500 }).first();
        const restoredReversal = await own('invoice_payments').where({ amount: -3500 }).first();
        expect(restoredReversal.metadata).toEqual({ reversed_payment_id: restoredPayment.payment_id });
        expect(restoredReversal.reference_number).toBe(`reversal:${restoredPayment.payment_id}`);
        expect((await own('transactions').where({ type: 'payment_reversal' }).first()).metadata)
          .toEqual({ reversed_payment_row: restoredPayment.payment_id });
        const { loadReversedPaymentIds } = await import('@alga-psa/billing/lib/payments/paymentSources');
        expect([...await loadReversedPaymentIds(db, proposedTarget, (await own('invoices').first()).invoice_id)])
          .toEqual([restoredPayment.payment_id]);
        expect((await own('clients').first()).billing_contact_id).toBe((await own('contacts').first()).contact_name_id);
        expect(await own('users').where({ user_type: 'client' }).first()).toMatchObject({
          contact_id: (await own('contacts').first()).contact_name_id, is_inactive: true });
        expect((await own('contacts').first()).is_inactive).toBe((await db('contacts').where({ tenant: source }).first()).is_inactive);
        expect(await own('client_tax_rates').first()).toMatchObject({ location_id: restoredLocation.location_id,
          tax_rate_id: (await own('tax_rates').first()).tax_rate_id, is_default: true });
        expect(await own('client_tax_settings').first()).toMatchObject({ billing_profile_id: (await own('client_billing_profiles').first()).billing_profile_id,
          is_reverse_charge_applicable: true });
        expect(Number((await own('usage_tracking').where({ invoiced: false }).first()).quantity)).toBe(1.25);
        expect((await own('invoice_usage_records').first()).usage_id).toBe((await own('usage_tracking').where({ invoiced: true }).first()).usage_id);
        const time = await own('time_entries').first();
        expect(time).toMatchObject({ billing_mode: 'commercial', billable_duration: 60, invoiced: true,
          contract_line_id: (await own('contract_lines').first()).contract_line_id, tax_rate_id: (await own('tax_rates').first()).tax_rate_id });
        expect((await own('contract_line_service_hourly_config').first()).minimum_billable_time).toBe(15);
        expect(await own('clients')).toHaveLength(1);
        expect(await own('clients').first()).toMatchObject({ default_currency_code: 'CAD', auto_invoice: false, is_inactive: true });
        expect((await own('default_billing_settings').first()).default_currency_code).toBe('EUR');
        const history = await own('ticket_audit_logs').first();
        expect(history.changes.title.to).toBe('Updated');
        expect(await own('tickets').where({ ticket_id: history.ticket_id })).toHaveLength(1);
        const restored = await own('invoices').first();
        expect(await own('recurring_service_periods').first()).toMatchObject({
          schedule_key: `schedule:${proposedTarget}:${time.contract_line_id}:contract:arrears`, invoice_id: restored.invoice_id,
          invoice_charge_detail_id: (await own('invoice_charge_details').first()).item_detail_id, lifecycle_state: 'billed' });
        expect(restored.billing_profile_id).toBe((await own('client_billing_profiles').first()).billing_profile_id);
        const paid = await own('invoice_payments').where({ invoice_id: restored.invoice_id }).sum('amount as amount').first();
        expect(Number(restored.total_amount) - Number(restored.credit_applied) - Number(paid?.amount)).toBe(10000);
        const restoredCredit = await own('credit_tracking').first();
        expect(Number(restoredCredit.remaining_amount)).toBe(1500);
        expect((await own('transactions').where({ transaction_id: restoredCredit.transaction_id }).first()).metadata)
          .toEqual({ project_id: (await own('projects').first()).project_id, project_billing_credit_kind: 'project_deposit' });
        expect((await own('transactions').where({ type: 'credit_application' }).first()).metadata).toEqual({ applied_credits: [{ creditId: restoredCredit.credit_id, amount: 1000 }] });
        expect((await installer.importPackage(input)).state).toBe('completed');
        expect(await own('invoices')).toHaveLength(1);
        expect(await own('users').where({ is_inactive: false })).toHaveLength(0);
        expect(await own('tenants').first()).toMatchObject({ suspended_reason: 'amp_workspace_review' });
        const summary = (await own('migration_reports').where({ report_type: 'transfer' }).first()).summary;
        expect(summary.currencies.USD).toEqual({ total: '10500', tax: '500', paid: '-500', appliedCredit: '1000', outstanding: '10000' });
        expect((await own('client_contracts').first()).is_active).toBe(false);
        await expect(installer.activate(proposedTarget, jobId, '0'.repeat(64))).rejects.toThrow('Activation requires');
        await own('invoice_payments').where({ status: 'refunded' }).update({ amount: -400 });
        await expect(installer.activate(proposedTarget, jobId, preflight.package.sha256)).rejects.toThrow(/Invoice payment mismatch|invoice_payments.amount_minor/);
        await own('invoice_payments').where({ status: 'refunded' }).update({ amount: -500 });
        await own('client_tax_settings').update({ is_reverse_charge_applicable: false });
        await expect(installer.activate(proposedTarget, jobId, preflight.package.sha256)).rejects.toThrow('client_tax_settings.reverse_charge');
        await own('client_tax_settings').update({ is_reverse_charge_applicable: true });
        await own('invoices').update({ tax: 501 });
        await expect(installer.activate(proposedTarget, jobId, preflight.package.sha256)).rejects.toThrow('invoices.tax_minor');
        await own('invoices').update({ tax: 500 });
        expect((await installer.activate(proposedTarget, jobId, preflight.package.sha256)).state).toBe('activated');
        expect((await own('client_contracts').first()).is_active).toBe(true);
        expect(await own('users').where({ is_inactive: false })).toHaveLength(0);
        expect(publishWorkflowEvent).not.toHaveBeenCalled();
      } finally { vi.unstubAllEnvs(); }
      const restricted = join(directory, 'financial-co-managed.amp');
      await saveExport(restricted, await service.exportWorkspace());
      const coManaged = new AmpSqliteReader(restricted);
      try {
        for (const entity of AMP_BILLING_TABLES) expect(coManaged.allRows(entity), entity).toHaveLength(0);
        for (const person of coManaged.allRows('people')) {
          expect(person).toMatchObject({ principal_type: null, contact_package_record_id: null, inactive: null });
        }
      }
      finally { coManaged.close(); }
      await db('recurring_service_periods').where({ tenant: source }).update({ timing_metadata: { provider_token: 'NEVER-EXPORT' } });
      const unsupported = join(directory, 'unsupported-period.amp');
      await service.withTenantOwnerSnapshot({ includeFiles: true }, async snapshot => {
        await saveExport(unsupported, await service.writeAmpPackage(snapshot));
      });
      const refused = await preflightWorkspaceTransfer(db, unsupported, randomUUID());
      expect(refused.issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_EXCLUSIONS' }));
      expect(refused.package.rowCounts.recurring_periods).toBe(0);
      await db('credit_tracking').where({ tenant: source, credit_id: credit }).update({ remaining_amount: '1500.25' });
      await expect(service.withTenantOwnerSnapshot({ includeFiles: false }, async () => {}))
        .rejects.toThrow('Non-integral minor units: credits.remaining_minor');
    } finally {
      local = undefined;
      session.allowed = false;
      vi.unstubAllEnvs();
      await db('external_files').where({ tenant: source, original_name: 'old.amp' }).delete();
      await db('default_billing_settings').where({ tenant: source }).delete();
      await db('clients').where({ tenant: source, client_id: ids.client }).update({ default_currency_code: 'USD', auto_invoice: false, is_inactive: false });
      await db('ticket_audit_logs').where({ tenant: source, audit_id: auditId }).delete();
      await db('invoice_time_entries').where({ tenant: source, invoice_time_entry_id: link }).delete();
      await db('credit_allocations').where({ tenant: source, allocation_id: allocation }).delete();
      await db('credit_tracking').where({ tenant: source, credit_id: credit }).delete();
      await db('transactions').where({ tenant: source }).whereIn('transaction_id', [transaction, deposit, reversalTransaction]).delete();
      await db('users').where({ tenant: source, user_id: portal }).delete();
      await db('invoice_payments').where({ tenant: source }).whereIn('payment_id', [refund, reversal]).delete();
      await db('transactions').where({ tenant: other, transaction_id: otherTransaction }).delete();
      await db('invoice_payments').where({ tenant: source, payment_id: payment }).delete();
      await db('time_entries').where({ tenant: source, entry_id: ids.time }).update({ service_id: null, billing_mode: 'operational', billable_duration: 0, invoiced: false, contract_line_id: null, tax_rate_id: null });
      for (const table of ['recurring_service_periods', 'client_tax_settings', 'client_tax_rates', 'client_locations', 'invoice_usage_records', 'usage_tracking', 'invoice_charge_details', 'invoice_charges', 'invoices', 'client_billing_cycles', 'client_billing_settings', 'quote_items', 'quotes', 'contract_line_service_hourly_config',
        'contract_line_service_configuration', 'contract_line_services', 'contract_lines', 'client_contracts', 'contracts', 'service_prices',
        'service_catalog', 'catalog_price_books', 'service_types', 'tax_components', 'tax_rates', 'tax_regions', 'next_number']) await db(table).where({ tenant: source }).delete();
      await db('tenant_settings').where({ tenant: source }).delete();
      await db('clients').where({ tenant: source, client_id: ids.client }).update({ billing_contact_id: null });
      await db('client_billing_profiles').where({ tenant: source, billing_profile_id: profile }).delete();
    }
  }, 60000);

  it('maps every workspace entity to columns the migrated schema has', async () => {
    const missing: string[] = [];
    for (const [entity, mapping] of Object.entries(WORKSPACE_MAPPING)) {
      const columns = await db(mapping.table).columnInfo();
      if (Object.keys(columns).length === 0) { missing.push(`${entity}: ${mapping.table}`); continue; }
      for (const column of [...isParentScoped(mapping.table) ? [] : ['tenant'], mapping.key, ...Object.values(mapping.columns)]) {
        if (!columns[column]) missing.push(`${entity}: ${mapping.table}.${column}`);
      }
    }
    // Handoff history and marketplace pricing are Enterprise tables; this schema is Community's.
    const enterprise = ['handoff_activity', ...AMP_OPTIONAL_DOMAIN_TABLES].map(entity => `${entity}: ${WORKSPACE_MAPPING[entity as AmpWorkspaceEntity].table}`);
    expect(missing.filter(item => !enterprise.includes(item))).toEqual([]);
  });
  it('writes every mapped array column as an array', async () => {
    const arrays: string[] = [];
    for (const [entity, mapping] of Object.entries(WORKSPACE_MAPPING)) {
      const columns = await db(mapping.table).columnInfo();
      for (const [field, column] of Object.entries(mapping.columns)) {
        if (columns[column]?.type !== 'ARRAY') continue;
        arrays.push(`${mapping.table}.${column}`);
        expect(workspaceFields(entity as AmpWorkspaceEntity)[field].kind, `${entity}.${field}`).toBe('json');
        const { rows: [{ type }] } = await db.raw(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = ?::regclass AND attname = ?`, [mapping.table, column]);
        const values = /^(integer|bigint|smallint|numeric)/.test(type) ? [30, 7] : type.startsWith('uuid') ? [randomUUID(), randomUUID()] : ['in_app', 'email'];
        // What the applier binds, against the column's own type.
        const { rows: [stored] } = await db.raw(`SELECT ?::${type} AS value`, [nativeJson(JSON.stringify(values), columns[column].type)]);
        expect(stored.value, `${mapping.table}.${column}`).toEqual(values);
      }
    }
    expect(arrays.sort()).toEqual(['checklist_template_apply_rules.client_ids', 'checklist_template_apply_rules.keywords', 'checklist_template_apply_rules.ticket_origins',
      'client_billing_settings.credit_expiration_notification_days', 'interactions.tags', 'sla_notification_thresholds.channels']);
    expect(nativeJson('["a"]', 'jsonb')).toBe('["a"]');
    expect(() => nativeJson('{"a":1}', 'ARRAY')).toThrow();
  });
  it('maps tenant-owner billing projections to real migrated columns', async () => {
    for (const entity of AMP_BILLING_TABLES) {
      if (AMP_OPTIONAL_DOMAIN_TABLES.includes(entity)) continue; // checked above, and on their own schema by the marketplace suite
      const mapping = WORKSPACE_MAPPING[entity];
      const columns = await db(mapping.table).columnInfo();
      for (const nativeColumn of [mapping.key, ...Object.values(mapping.columns)]) {
        expect(columns, `${entity}.${nativeColumn}`).toHaveProperty(nativeColumn);
      }
    }
  });

  it('validates a tenant-owner records-only package without false billing field exclusions', async () => {
    const notes: WorkspaceExclusionNote[] = [];
    const service = new AmpExportService(db, source);
    const path = join(directory, 'tenant-owner.amp');
    await service.withTenantOwnerSnapshot({ includeFiles: false, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
      await saveExport(path, await service.writeAmpPackage(snapshot));
    });
    expect(validateAmpPackage(path)).toMatchObject({ valid: true });
    expect(notes.filter(note => note.code === 'FIELDS_NOT_PROVISIONED' && AMP_BILLING_TABLES.includes(note.entity as never))).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('organizations').map(row => row.name)).toEqual(['Customer organization']);
      expect(reader.allRows('exclusions').filter(row => row.package_record_id === 'files-not-requested')).toHaveLength(1);
      expect(reader.allRows('attachments')).toEqual([]);
    } finally { reader.close(); }
  });

  it('keeps the existing general export within its core-record scope without reading files', async () => {
    reads.clear();
    const path = join(directory, 'core.amp');
    await saveExport(path, await new AmpExportService(db, source).exportTenant());
    expect(validateAmpPackage(path).valid).toBe(true);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('organizations')).toHaveLength(1);
      for (const entity of ['people', 'projects', 'time_records', 'documents', 'files', 'attachments'] as const) expect(reader.allRows(entity)).toHaveLength(0);
      expect(reads.size).toBe(0);
    } finally { reader.close(); }
  });
  it('exports a tenant snapshot with neutral domain records, files and explicit exclusions', async () => {
    const result = await new AmpExportService(db, source).exportWorkspace();
    // Never replace the immutable beforeAll package used by resume tests.
    const exportedPath = join(directory, 'snapshot.amp');
    await saveExport(exportedPath, result);
    if (process.env.AMP_WORKSPACE_TEST_EXPORT_PACKAGE) {
      await copyFile(exportedPath, process.env.AMP_WORKSPACE_TEST_EXPORT_PACKAGE);
    }
    expect(validateAmpPackage(exportedPath)).toMatchObject({ valid: true });
    const reader = new AmpSqliteReader(exportedPath);
    try {
      expect(reader.allRows('organizations').map(row => row.name)).toEqual(['Customer organization']);
      expect(reader.allRows('projects')[0].name).toBe('Deployment');
      expect(reader.allRows('work_items')[0].name).toBe('Configure');
      expect(JSON.stringify(reader.allRows('people'))).not.toContain('not-a-login');
      expect(reader.allRows('time_records')[0].notes).toBe('Deployment effort');
      expect(reader.allRows('meetings')[0].title).toBe('Review meeting');
      expect(reader.allRows('knowledge_articles')[0].slug).toBe('runbook');
      expect(reader.allRows('documents')[0].body).toContain('amp://files/');
      expect(reader.allRows('documents')[0].body).not.toContain('temporary=secret');
      const attachment = reader.allRows('attachments').find(row => row.entity_type === 'files')!;
      expect(reader.allRows('attachments').some(row => row.file_name === 'MSP PRIVATE FILE')).toBe(false);
      expect(readFileSync(reader.attachmentPath(String(attachment.sha256))!)).toEqual(bytes);
      expect(reader.allRows('exclusions')).toContainEqual(expect.objectContaining({ reason: 'secret' }));
      expect(JSON.stringify(reader.allRows('meetings'))).not.toContain('SECRET-PROVIDER-BINDING');
      expect(result.manifest.export_started_at).toBeTruthy(); expect(result.manifest.export_completed_at).toBeTruthy();
    } finally { reader.close(); }
  });
  it('restores through AMP staging and ledger into a safe fresh tenant and resumes idempotently', async () => {
    const service = new AmpWorkspaceImportService(db);
    const input = { packagePath, targetTenant: target, name: 'Restored workspace', email: 'owner@example.invalid' };
    const result = await service.importPackage(input);
    const failures = await db('migration_record_outcomes').where({ tenant: target, action: 'failed' });
    expect(failures.map(row => row.errors)).toEqual([]);
    expect(result.state).toBe('completed');
    const { isTenantSuspended } = await import('@alga-psa/db');
    expect(await isTenantSuspended(db, target)).toBe(true);
    expect(await isTenantSuspended(db, source)).toBe(false);
    expect(await db('tenants').where({ tenant: target }).first()).toMatchObject({ suspended_reason: 'amp_workspace_review' });
    expect(await db('projects').where({ tenant: target }).first()).toMatchObject({ project_name: 'Deployment' });
    const folders = await db('document_folders').where({ tenant: target });
    expect(folders.find(row => row.folder_name === 'Child folder')!.parent_folder_id).toBe(folders.find(row => row.folder_name === 'Parent folder')!.folder_id);
    const task = await db('project_tasks').where({ tenant: target }).first();
    const time = await db('time_entries').where({ tenant: target }).first();
    expect(time.work_item_id).toBe(task.task_id); expect(time.user_id).not.toBe(ids.person); expect(time.billable_duration).toBe(0);
    expect(await db('users').where({ tenant: target, is_inactive: false })).toHaveLength(0);
    expect(await db('team_members').where({ tenant: target })).toHaveLength(1);
    expect(await db('user_roles').where({ tenant: target })).toHaveLength(1);
    expect(await db('workflow_definitions').where({ tenant: target }).first()).toMatchObject({ is_paused: true, trigger: { type: 'event', eventName: 'TICKET_CREATED' } });
    expect(await db('schedule_entries').where({ tenant: target }).first()).toMatchObject({ status: 'cancelled', is_recurring: false });
    expect(await db('online_meetings').where({ tenant: target }).first()).toMatchObject({ provider_meeting_id: null });
    const restoredTickets = await db('tickets').where({ tenant: target }).select('title', 'status_id');
    expect(restoredTickets.map(row => row.title).sort()).toEqual(['Help desk request', 'Second request']);
    expect(new Set(restoredTickets.map(row => row.status_id)).size).toBe(2);
    // A transferred ticket keeps the day it was raised and the number the source showed a human;
    // outside a whole-tenant transfer the destination allocates its own ticket_number, so the carried
    // origin identity is the only thing left that answers to "T-1".
    const opened = await db('tickets').where({ tenant: target, title: 'Help desk request' }).first();
    expect(new Date(opened.entered_at).toISOString()).toBe('2024-03-04T09:15:00.123Z');
    expect(opened.ticket_number).not.toBe('T-1');
    expect(await db('external_entity_links').where({ tenant: target, entity_id: opened.ticket_id, relationship: 'origin' })
      .first('external_id')).toMatchObject({ external_id: 'T-1' });
    const second = await db('tickets').where({ tenant: target, title: 'Second request' }).first();
    expect(await db('priorities').where({ tenant: target, priority_id: second.priority_id }).first()).toMatchObject({ priority_name: 'High' });
    expect(await db('categories').where({ tenant: target, category_id: second.category_id }).first()).toMatchObject({ category_name: 'Network' });
    // T322 — `ee/plans/2026-11-21-itil-remediation` (F158): neither board this import creates (the
    // workspace's own, and the service's "Imported workspace") is an ITIL board. No AMP field maps
    // to category_type or priority_type, so they take the column default; an ITIL board without
    // its per-board standard category set cannot come from here. An AMP field that changed that
    // would have to go through the one board create, which seeds the set.
    const importedBoards = await db('boards').where({ tenant: target }).select('board_name', 'category_type', 'priority_type');
    expect(importedBoards.length).toBeGreaterThanOrEqual(2);
    for (const board of importedBoards) {
      expect(board, board.board_name).toMatchObject({ category_type: 'custom', priority_type: 'custom' });
    }
    expect(await db('categories').where({ tenant: target }).whereNotNull('standard_category_id')).toHaveLength(0);
    expect(await db('priorities').where({ tenant: target, is_from_itil_standard: true })).toHaveLength(0);
    expect(await db('severities').where({ tenant: target, severity_name: 'Major' })).toHaveLength(1);
    const restoredNote = await db('interactions').where({ tenant: target, title: 'System-typed note' }).first();
    expect(await db('interaction_types').where({ tenant: target, type_id: restoredNote.type_id }).first()).toMatchObject({ type_name: `AMP system note ${ids.systemKind}` });
    const contact = await db('contacts').where({ tenant: target }).first();
    expect(await db('contact_additional_email_addresses').where({ tenant: target, contact_name_id: contact.contact_name_id }).first()).toMatchObject({ email_address: 'secondary@example.invalid' });
    expect(await db('assets').where({ tenant: target }).first()).toMatchObject({ name: 'Customer laptop', contact_name_id: contact.contact_name_id, attributes: { rack: 'R-23' } });
    expect(await db('workstation_assets').where({ tenant: target }).first()).toMatchObject({ cpu_model: 'Example CPU', cpu_cores: 4 });
    expect(await db('comments').where({ tenant: target, note: 'Future message' }).first()).toMatchObject({ publish_state: 'canceled' });
    const conversationFile = await db('ticket_comment_attachments').where({ tenant: target }).first();
    expect(conversationFile.state).toBe('attached');
    const document = (await db('documents').where({ tenant: target, document_name: 'Runbook' }).first())!;
    const file = await db('external_files').where({ tenant: target, file_id: document.file_id }).first();
    expect(file.file_id).not.toBe(ids.file); expect(objects.get(file.storage_path)).toEqual(bytes);
    expect((document as { content?: string | null }).content).toContain(`[download](/api/documents/download/${file.file_id}#guide)`);
    expect((document as { content?: string | null }).content).toContain(`\`/api/documents/download/${ids.file}\``);
    const inspection = await db('migration_reports').where({ tenant: target, migration_job_id: result.migrationJobId, report_type: 'inspection' }).first();
    expect(inspection.summary.exclusions).toContainEqual(expect.objectContaining({ reason: 'secret' }));
    // The retired restore tables survive this release for N-1 compatibility, but the AMP restore never writes them.
    for (const table of ['portable_workspace_activations', 'portable_workspace_restore_uploads', 'portable_workspace_restores', 'portable_restore_suspensions']) {
      if ((await db.raw('select to_regclass(?) as name', [table])).rows[0].name) expect(await db(table).where({ tenant: target }), table).toHaveLength(0);
    }
    const before = await db('migration_identity_mappings').where({ tenant: target });
    expect((await service.importPackage(input)).state).toBe('completed');
    expect(await db('migration_identity_mappings').where({ tenant: target })).toHaveLength(before.length);
    expect(await db('projects').where({ tenant: target })).toHaveLength(1);
    expect(await db('clients').where({ tenant: other })).toHaveLength(1);
    await expect(service.importPackage({ ...input, targetTenant: other })).rejects.toThrow('already exists');
    // Retry binds to the same job: one job row, same id, no duplicate records.
    expect((await service.importPackage(input)).migrationJobId).toBe(result.migrationJobId);
    expect(await db('migration_jobs').where({ tenant: target })).toHaveLength(1);
    expect(await db('migration_jobs').where({ tenant: target }).first()).toMatchObject({ created_target: true,
      target_policies: { createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true } });
    // Sessions, provider bindings and co-managed relationships never travel: every connection needs reauthorization.
    for (const table of ['sessions', 'co_management_relationships']) expect(await db(table).where({ tenant: target }), table).toHaveLength(0);
    expect(JSON.stringify(await db('online_meetings').where({ tenant: target }))).not.toContain('SECRET-PROVIDER-BINDING');
    // A different package must not be admitted into the target this one created.
    const variant = join(directory, 'variant.amp'), variantReader = new AmpSqliteReader(packagePath);
    try {
      const rows = Object.fromEntries(variantReader.tableNames().filter(table => table !== 'amp_manifest').map(table => [table, variantReader.allRows(table as import('@alga-psa/migration-spec').AmpTable)]));
      new AmpPackageBuilder(variant).write({ ...variantReader.manifestRows()[0], package_id: randomUUID() }, rows,
        variantReader.attachmentDigests().map(sha256 => ({ sha256, size: variantReader.attachmentSize(sha256)!, filePath: variantReader.attachmentPath(sha256)! })));
    } finally { variantReader.close(); }
    await expect(service.importPackage({ ...input, packagePath: variant })).rejects.toThrow('not this AMP import');
    expect(await db('projects').where({ tenant: target })).toHaveLength(1);
  });
  it('excludes unreadable files with a reason and no dangling file reference', async () => {
    const key = `${source}/uploads/${ids.file}`; objects.delete(key);
    try {
      const path = join(directory, 'unreadable.amp');
      await saveExport(path, await new AmpExportService(db, source).exportWorkspace());
      expect(validateAmpPackage(path).valid).toBe(true);
      const reader = new AmpSqliteReader(path);
      try {
        expect(reader.allRows('files')).toHaveLength(0);
        expect(reader.allRows('documents')[0].file_package_record_id).toBeNull();
        expect(reader.allRows('exclusions')).toContainEqual(expect.objectContaining({ reason: 'attachment_unreadable' }));
      } finally { reader.close(); }
    } finally { objects.set(key, bytes); }
  });
  it('retains file metadata from the same repeatable-read snapshot as the records', async () => {
    const original = `${source}/uploads/${ids.file}`, changed = `${source}/uploads/changed-after-snapshot`;
    const path = join(directory, 'snapshot.amp');
    reads.clear();
    try {
      const result = await new AmpExportService(db, source).exportWorkspace(async () => {
        await db('external_files').where({ tenant: source, file_id: ids.file }).update({ storage_path: changed });
        await db('documents').where({ tenant: source, document_id: ids.document }).update({ document_name: 'Changed after snapshot' });
      });
      await saveExport(path, result);
      const reader = new AmpSqliteReader(path);
      try { expect(reader.allRows('documents')[0].name).toBe('Runbook'); expect(reader.allRows('files')).toHaveLength(1); }
      finally { reader.close(); }
      expect(reads.has(original)).toBe(true); expect(reads.has(changed)).toBe(false);
    } finally {
      await db('external_files').where({ tenant: source, file_id: ids.file }).update({ storage_path: original });
      await db('documents').where({ tenant: source, document_id: ids.document }).update({ document_name: 'Runbook' });
    }
  });
  it('never reads a file locator belonging to a different tenant', async () => {
    const otherPath = `${other}/uploads/${randomUUID()}`; objects.set(otherPath, Buffer.from('foreign file bytes'));
    await db('external_files').where({ tenant: source, file_id: ids.file }).update({ storage_path: otherPath });
    try {
      const path = join(directory, 'foreign-locator.amp');
      await saveExport(path, await new AmpExportService(db, source).exportWorkspace());
      expect(reads.has(otherPath)).toBe(false);
      const reader = new AmpSqliteReader(path);
      try { expect(reader.allRows('files')).toHaveLength(0); } finally { reader.close(); }
    } finally {
      await db('external_files').where({ tenant: source, file_id: ids.file }).update({ storage_path: `${source}/uploads/${ids.file}` });
      objects.delete(otherPath);
    }
  });
  it('stages ordinary billing rows and records carried outcomes without creating contracts', async () => {
    const path = join(directory, 'partial.amp');
    const { sampleManifest } = await import('@alga-psa/migration-sdk');
    new AmpPackageBuilder(path).write(sampleManifest(), {
      billing_contracts: [{ package_record_id: 'annual', source_record_id: 'annual', external_identifier_namespace: 'partial', name: 'Annual support' }],
    });
    const migrationJobId = randomUUID();
    await db('migration_jobs').insert({ tenant: source, migration_job_id: migrationJobId, owner_user_id: ids.person,
      source_file_name: 'partial.amp', package_sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
    const { MigrationStager } = await import('./MigrationStager');
    const { MigrationDomainApplier } = await import('./appliers/MigrationDomainApplier');
    const staged = await new MigrationStager(db, source).stage(migrationJobId, path);
    expect(staged.stagedCounts.billing_contracts).toBe(1);
    const { MigrationPlanner } = await import('./MigrationPlanner');
    const report = await new MigrationPlanner(db, source).preflight(migrationJobId);
    expect(report.state).toBe('ready');
    expect(report.plan.find(entry => entry.entityType === 'billing_contracts')).toMatchObject({ carriedNotApplied: 1, toCreate: 0 });
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'BILLING_CARRIED_NOT_APPLIED', severity: 'warning' }));
    const result = await new MigrationDomainApplier(db, source).applyJob(migrationJobId, ids.person);
    expect(result).toMatchObject({ skipped: 1, failed: 0, created: 0 });
    const outcome = await db('migration_record_outcomes').where({ tenant: source, migration_job_id: migrationJobId }).first();
    expect(outcome.action).toBe('skipped');
    expect(outcome.warnings).toContain('RECORD_CARRIED_NOT_APPLIED');
    expect(await db('contracts').where({ tenant: source, contract_name: 'Annual support' })).toHaveLength(0);
  });

  it('does not accept fresh-target claims from editable job configuration', async () => {
    const jobId = randomUUID();
    await db('migration_jobs').insert({ tenant: source, migration_job_id: jobId, owner_user_id: ids.person,
      source_file_name: 'workspace.amp', package_sha256: createHash('sha256').update(readFileSync(packagePath)).digest('hex'),
      configuration: { targetPolicies: { createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true } } });
    const { MigrationStager } = await import('./MigrationStager');
    await expect(new MigrationStager(db, source).stage(jobId, packagePath)).rejects.toThrow('fresh installation target');
    expect(await db('migration_staged_records').where({ tenant: source, migration_job_id: jobId })).toHaveLength(0);
  });
  it('recovers provider writes after failure and resumes the same isolated AMP job', async () => {
    const targetTenant = randomUUID();
    const input = { packagePath, targetTenant, name: 'Retry target', email: 'retry@example.invalid' };
    const service = new AmpWorkspaceImportService(db);
    transport.failAfterWrite = true;
    expect((await service.importPackage(input)).state).toBe('failed');
    const retained = await db('external_files').where({ tenant: targetTenant });
    expect([...objects.keys()].filter(path => path.startsWith(`${targetTenant}/`)).sort()).toEqual(retained.map(row => row.storage_path).sort());
    await db('migration_staged_attachments').where({ tenant: targetTenant }).update({ expires_at: new Date(Date.now() - 1000) });
    const { cleanupAmpStaging } = await import('./cleanupAmpStaging');
    expect(await cleanupAmpStaging(db, targetTenant)).toBeGreaterThan(0);
    expect((await service.importPackage(input)).state).toBe('completed');
    expect(await db('migration_staged_attachments').where({ tenant: targetTenant })).toHaveLength(0);
    expect(await db('external_files').where({ tenant: targetTenant })).toHaveLength(2);
    expect(await db('projects').where({ tenant: targetTenant })).toHaveLength(1);
  });
  it('imports attachments owned directly by other AMP entities through the same ledger', async () => {
    const reader = new AmpSqliteReader(packagePath);
    const path = join(directory, 'project-attachment.amp'), addedPath = join(directory, 'project.txt');
    const added = Buffer.from('project-owned attachment'), sha256 = createHash('sha256').update(added).digest('hex');
    await writeFile(addedPath, added);
    try {
      const tables = reader.tableNames().filter(table => table !== 'amp_manifest');
      const rows = Object.fromEntries(tables.map(table => [table, reader.allRows(table as import('@alga-psa/migration-spec').AmpTable)]));
      rows.attachments.push({ package_record_id: 'project-attachment', entity_type: 'projects', entity_package_record_id: `projects:${ids.project}`, sha256, size: added.length, file_name: 'project.txt', media_type: 'text/plain' });
      new AmpPackageBuilder(path).write({ ...reader.manifestRows()[0], package_id: randomUUID() }, rows, [
        ...reader.attachmentDigests().map(digest => ({ sha256: digest, size: reader.attachmentSize(digest)!, filePath: reader.attachmentPath(digest)! })),
        { sha256, size: added.length, filePath: addedPath },
      ]);
    } finally { reader.close(); }
    const targetTenant = randomUUID();
    expect((await new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant, name: 'Other consumer', email: 'consumer@example.invalid' })).state).toBe('completed');
    const document = (await db('documents').where({ tenant: targetTenant, document_name: 'project.txt' }).first())!;
    const link = await db('document_associations').where({ tenant: targetTenant, document_id: document.document_id, entity_type: 'project' }).first();
    expect(link).toBeTruthy();
    const file = await db('external_files').where({ tenant: targetTenant, file_id: document.file_id }).first();
    expect(objects.get(file.storage_path)).toEqual(added);
  });
  /**
   * A package can carry attachments and no native file rows at all: every
   * document in it hangs off a ticket comment or a project rather than the file
   * store. The stager has to open its files phase for that shape too, because
   * the synthetic file row each such attachment needs is written there.
   */
  it('imports a package whose only files are attachments of other entities', async () => {
    const reader = new AmpSqliteReader(packagePath);
    const path = join(directory, 'attachments-only.amp'), addedPath = join(directory, 'note.txt');
    const added = Buffer.from('attachment with no file row'), sha256 = createHash('sha256').update(added).digest('hex');
    await writeFile(addedPath, added);
    try {
      const tables = reader.tableNames().filter(table => table !== 'amp_manifest');
      const rows = Object.fromEntries(tables.map(table => [table, reader.allRows(table as import('@alga-psa/migration-spec').AmpTable)]));
      // Nothing in this package is a file-store object; references to one go
      // with the rows that carried them.
      rows.files = [];
      // Article bodies cite their attachments by AMP URI; with the file rows
      // gone those citations would dangle, so the prose travels without them.
      for (const row of rows.documents ?? []) row.body = 'Body with no file citations';
      rows.attachments = [{ package_record_id: 'project-note', entity_type: 'projects',
        entity_package_record_id: `projects:${ids.project}`, sha256, size: added.length, file_name: 'note.txt', media_type: 'text/plain' }];
      for (const [entity, entityRows] of Object.entries(rows)) {
        const edges = (AMP_ENTITY_REFERENCES as Record<string, Array<{ column: string; targetTable: string; required: boolean }>>)[entity] ?? [];
        const fileEdges = edges.filter(edge => edge.targetTable === 'files');
        if (!fileEdges.length) continue;
        rows[entity] = entityRows.filter(row => !fileEdges.some(edge => edge.required && row[edge.column] != null));
        for (const row of rows[entity]) for (const edge of fileEdges) row[edge.column] = null;
      }
      new AmpPackageBuilder(path).write({ ...reader.manifestRows()[0], package_id: randomUUID() }, rows,
        [{ sha256, size: added.length, filePath: addedPath }]);
    } finally { reader.close(); }
    const targetTenant = randomUUID();
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    expect((await new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant, name: 'Attachments only', email: 'attachments@example.invalid' })).state).toBe('completed');
    const document = (await db('documents').where({ tenant: targetTenant, document_name: 'note.txt' }).first())!;
    expect(document).toBeTruthy();
    const file = await db('external_files').where({ tenant: targetTenant, file_id: document.file_id }).first();
    expect(objects.get(file.storage_path)).toEqual(added);
  });
  it('enforces tenant-local customer-admin RBAC and retained session expiry', async () => {
    const { withCoManagedExportAdmin } = await import('@alga-psa/co-managed/exportAuthorization');
    const actor = { kind: 'session' as const, tenant: source, userId: ids.person, sessionId: ids.session };
    const extract = vi.fn(async () => 'authorized');
    await expect(withCoManagedExportAdmin(db, actor, extract)).resolves.toBe('authorized');
    extract.mockClear();
    await expect(withCoManagedExportAdmin(db, { ...actor, tenant: other }, extract)).rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
    expect(extract).not.toHaveBeenCalled();
    await db('sessions').where({ tenant: source, session_id: ids.session }).update({ revoked_at: db.fn.now() });
    await expect(withCoManagedExportAdmin(db, actor, extract)).rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
    expect(extract).not.toHaveBeenCalled();
    await db('sessions').where({ tenant: source, session_id: ids.session }).update({ revoked_at: null });
  });
  it('denies a provisioned domain without a grant before reading any file bytes', async () => {
    const { withCoManagedExportAdmin } = await import('@alga-psa/co-managed/exportAuthorization');
    const { authorizeAmpWorkspaceExport } = await import('../co-managed/ampExportAuthorization');
    const permission = randomUUID();
    await db('permissions').insert({ tenant: source, permission_id: permission, resource: 'document', action: 'read', msp: true });
    reads.clear();
    try {
      await expect(withCoManagedExportAdmin(db, { kind: 'session', tenant: source, userId: ids.person, sessionId: ids.session },
        (trx, actor, subject) => new AmpExportService(trx, source).exportWorkspace((snapshot, rows) => authorizeAmpWorkspaceExport(snapshot, actor, subject, rows))))
        .rejects.toMatchObject({ code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN' });
      expect(reads.size).toBe(0);
    } finally { await db('permissions').where({ tenant: source, permission_id: permission }).delete(); }
  });
  it('retains imported workflow responses as re-exportable historical evidence without recreating executions', async () => {
    const reader = new AmpSqliteReader(packagePath), path = join(directory, 'workflow-history.amp');
    try {
      const rows = Object.fromEntries(reader.tableNames().filter(table => table !== 'amp_manifest').map(table => [table, reader.allRows(table as import('@alga-psa/migration-spec').AmpTable)]));
      const base = { external_identifier_namespace: 'other-consumer', created_at: '2026-11-01T00:00:00Z' };
      rows.workflow_tasks = [{ ...base, package_record_id: 'history-task', source_record_id: 'task', title: 'Review response', state: 'completed', response: '{"approved":true}' }];
      rows.workflow_history = [{ ...base, package_record_id: 'history-event', source_record_id: 'event', task_package_record_id: 'history-task', action: 'completed', state: 'completed' }];
      new AmpPackageBuilder(path).write({ ...reader.manifestRows()[0], package_id: randomUUID() }, rows,
        reader.attachmentDigests().map(sha256 => ({ sha256, size: reader.attachmentSize(sha256)!, filePath: reader.attachmentPath(sha256)! })));
    } finally { reader.close(); }
    const targetTenant = randomUUID();
    expect((await new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant, name: 'Historical', email: 'history@example.invalid' })).state).toBe('completed');
    expect(await db('workflow_tasks').where({ tenant: targetTenant })).toHaveLength(0);
    const exported = join(directory, 'reexport.amp');
    await saveExport(exported, await new AmpExportService(db, targetTenant).exportWorkspace());
    const check = new AmpSqliteReader(exported);
    try {
      expect(validateAmpPackage(exported).valid).toBe(true);
      expect(check.allRows('workflow_tasks')[0]).toMatchObject({ title: 'Review response', response: '{"approved":true}' });
      expect(check.allRows('workflow_history')[0].task_package_record_id).toBe(check.allRows('workflow_tasks')[0].package_record_id);
    } finally { check.close(); }
  });
  it('rejects the retired archive format before creating a tenant', async () => {
    const path = join(directory, 'retired.alga');
    await writeFile(path, Buffer.concat([Buffer.from('ALGA-WORKSPACE-ARCHIVE\0\x01', 'binary'), Buffer.alloc(24)]));
    const targetTenant = randomUUID();
    await expect(new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant, name: 'Rejected', email: 'rejected@example.invalid' })).rejects.toThrow('AMP package rejected');
    expect(await db('tenants').where({ tenant: targetTenant })).toHaveLength(0);
  });
  it('allows an authorized workspace resume with co-management disabled', async () => {
    const before = process.env.FORCE_CAPABILITIES; process.env.FORCE_CAPABILITIES = 'co-managed:off';
    try {
      const input = { packagePath, targetTenant: randomUUID(), name: 'Restored workspace', email: 'owner@example.invalid' };
      const service = new AmpWorkspaceImportService(db);
      expect((await service.importPackage(input)).state).toBe('completed');
      expect(await service.importPackage(input)).toMatchObject({ state: 'completed', resumed: true });
    }
    finally { if (before == null) delete process.env.FORCE_CAPABILITIES; else process.env.FORCE_CAPABILITIES = before; }
  });
});
