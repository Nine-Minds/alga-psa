import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_211_COLUMNS, AMP_211_TABLES, AMP_212_COLUMNS, AMP_212_TABLES, AMP_213_TABLES, AMP_29_COLUMNS, AMP_29_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { recurringSchedule } from '@alga-psa/jobs/lib/migrations/workspaceBillingSupport';

/**
 * A tenant admin's own import, from the export screen of tenant A to the confirmed result in
 * tenant B, through the actions and jobs the screens use. B is created the way each edition
 * creates a tenant and then taken through the onboarding wizard; it is never a bare row.
 */
const session = vi.hoisted(() => ({ tenant: '', userId: '' }));
const scheduled = vi.hoisted(() => [] as Array<{ name: string; data: Record<string, any> }>);
let db: Knex, directory: string, storage: LocalStorageProvider;

const runner = vi.hoisted(() => {
  const scheduleJob = async (name: string, data: Record<string, any>) => {
    scheduled.push({ name, data });
    return { jobId: data.runnerId ?? globalThis.crypto.randomUUID() };
  };
  // A preparation deferred for want of a conversion slot comes back through here.
  return { scheduleJob, scheduleJobAt: (name: string, data: Record<string, any>, _runAt: Date) => scheduleJob(name, data) };
});
// Most cases export, import and reconcile whole tenants: well over the default 20 s on a CI runner.
const WHOLE_IMPORT_TIMEOUT_MS = 120_000;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(), StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', async original => ({
  ...await original<typeof import('@alga-psa/event-bus/publishers')>(), publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(),
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(), getConnection: async () => db,
  createTenantKnex: async (tenant = session.tenant) => ({ knex: db, tenant }),
}));
vi.mock('@alga-psa/db/admin', async original => ({ ...await original<typeof import('@alga-psa/db/admin')>(), getAdminConnection: async () => db }));
vi.mock('@alga-psa/db/admin.js', async original => ({ ...await original<any>(), getAdminConnection: async () => db,
  withAdminTransactionRetryReadOnly: (work: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(work) }));
vi.mock('@alga-psa/user-composition/actions', async original => ({ ...await original<any>(), getCurrentUser: async () => signedIn() }));
vi.mock('@alga-psa/auth', async original => ({ ...await original<any>(),
  withAuth: (action: any) => async (...args: any[]) => action(await signedIn(), { tenant: session.tenant }, ...args) }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => undefined }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: async () => runner }));
vi.mock('@alga-psa/jobs/lib/jobRunnerAccessor', () => ({ getJobRunner: async () => runner }));
vi.mock('@alga-psa/jobs/runner', () => ({ getJobRunner: async () => runner }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_noStore: vi.fn() }));

// As the job hosts do, so a package naming the seat role is refused.
import '@alga-psa/co-managed/seatRole';
import '@alga-psa/conversations/files/exportSource';
import { getUserWithRoles, isTenantSuspended, runWithTenant, tenantDb } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { signUp, type Edition, type Workspace } from '../../../test-utils/signedUpWorkspace';
import * as wizard from '@alga-psa/onboarding/actions/onboarding-actions/onboardingActions';
import { handleTenantExportJob } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { MigrationPlanner } from '@alga-psa/jobs/lib/migrations/apply/MigrationPlanner';
import { admittedApplyDelivery, admittedTransferDelivery } from '@alga-psa/jobs/lib/migrations/transferDispatch';
import { createRecordsImport } from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { exportRestoreVerdict, statedId } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { latestEffectivePriceRowsByCurrency } from '@alga-psa/billing/lib/catalog/publishedPriceBookRows';
import { todayCalendarDate, writeServiceCatalogPricing } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { findOwnWork } from '@alga-psa/jobs/lib/migrations/tenantImportFreshness';
import { seedCommerce } from '../../../test-utils/commerceFixture';
import { seedContractPricing } from '../../../test-utils/contractPricingFixture';
import { seedContractTemplates } from '../../../test-utils/contractTemplatesFixture';
import { completeUploadSession, createUploadSession, receiveChunk } from '@alga-psa/documents/lib/documentUploadSessions';
import { requirePuller } from '@alga-psa/migration-sources';
import { createMigrationJob } from './migrationJobCreation';
import { recountPull, retryPull, startPull } from './pullJobControl';
import { createSnipeItApiMigrationJob } from './snipeItJobCreation';
import { estimateTenantExport, startTenantExport } from './tenantExportActions';
import { cancelMigrationJob, executeMigrationJob, saveMigrationConfiguration } from './migrationActions';
import { applyPriceBookImport, previewPriceBookImport, updatePriceBookJobConfiguration } from './priceBookImportActions';
import { confirmTenantImport, getTenantImport, recheckTenantImport, resumeTenantImport, startTenantImport } from './tenantImportActions';
import { POST as priceBookUpload } from '@/app/api/migrations/price-books/route';
import { featureFlags } from '@alga-psa/core/server';
import { getTenantImportMode } from './tenantImportMode';
import { tenantImportStages } from './tenantImportStage';

const signedIn = () => getUserWithRoles(session.userId, session.tenant);
const signIn = (who: { tenant: string; admin: string }) => { session.tenant = who.tenant; session.userId = who.admin; };
const rows = (table: string, tenant: string, where: Record<string, unknown> = {}) => db(table).where({ tenant, ...where });
const insert = (table: string, tenant: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
const only = async (table: string, tenant: string, where: Record<string, unknown> = {}) => (await rows(table, tenant, where))[0];

beforeAll(async () => {
  db = openAmpTestDatabase(ampTestDatabaseName(), 16);
  directory = await mkdtemp(join(tmpdir(), 'tenant-import-test-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 100_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
  vi.stubEnv('NEXTAUTH_SECRET', 'tenant-import-test-secret-tenant-import');
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db?.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});
beforeEach(() => { scheduled.length = 0; });

const createWorkspace = (edition: Edition, name: string) => signUp(db, edition, name);

/** The wizard step every tenant has to finish. */
async function finishTicketing(workspace: Workspace, boardName: string): Promise<void> {
  signIn(workspace);
  const result = await runWithTenant(workspace.tenant, () => wizard.configureTicketing({
    boardName, supportEmail: '', isDefaultBoard: true, ticketPrefix: 'TIC', ticketStartNumber: 1, ticketPaddingLength: 4,
    categories: [{ category_id: 'manual-1', category_name: 'Hardware', display_order: 1 }], priorities: ['High', 'Low'],
    statuses: [{ status_id: 'manual-1', name: 'Open', is_closed: false, is_default: true, order_number: 1 },
      { status_id: 'manual-2', name: 'Closed', is_closed: true, is_default: false, order_number: 2 }],
  } as any));
  expect(result.success, JSON.stringify(result)).toBe(true);
}

/** The optional wizard steps: two colleagues, a client, a contact and a service, and a team beside them. */
async function finishOptionalSteps(workspace: Workspace, colleague: string) {
  signIn(workspace);
  return runWithTenant(workspace.tenant, async () => {
    const here = `here-${randomUUID()}@example.test`;
    for (const email of [here, `second-${randomUUID()}@example.test`]) {
      const added = await wizard.addSingleTeamMember({ firstName: 'Kim', lastName: 'Colleague', email, role: 'Technician', password: 'Passw0rd!test' } as any);
      expect(added.success, JSON.stringify(added)).toBe(true);
    }
    // On one installation the wizard refuses an address A uses; on two, as in a move, it cannot know.
    await rows('users', workspace.tenant, { email: here }).update({ email: colleague, username: colleague });
    const client = await wizard.createClient({ clientName: 'Customer organization', clientEmail: 'client@here.test', clientPhone: '5551234567', clientUrl: 'https://here.test' });
    expect(client.success, JSON.stringify(client)).toBe(true);
    const contact = await wizard.addClientContact({ contactName: 'Customer Contact', contactEmail: 'primary@example.invalid', contactRole: 'Owner', clientId: client.data.clientId } as any);
    expect(contact.success, JSON.stringify(contact)).toBe(true);
    let type = await only('service_types', workspace.tenant);
    if (!type) [type] = await db('service_types').insert({ tenant: workspace.tenant, name: 'Managed services', is_active: true }).returning('*');
    const billing = await wizard.setupBilling({ serviceName: 'Support hour', serviceDescription: '', servicePrice: '90', serviceBillingMode: 'hourly', serviceTypeId: type.id, currencyCode: 'USD', contractLineName: '' } as any);
    expect(billing.success, JSON.stringify(billing)).toBe(true);
    const team = randomUUID();
    await insert('teams', workspace.tenant, { team_id: team, team_name: 'Service desk', manager_id: workspace.admin });
    await insert('team_members', workspace.tenant, { team_id: team, user_id: workspace.admin });
  });
}

/** A working tenant: one of everything a transfer is compared on, and one of everything it has to leave behind. */
async function fillSource(source: Workspace, sharedEmail: string, options: { gaps: boolean }) {
  const id = new Proxy({} as Record<string, string>, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => insert(table, source.tenant, row);
  await finishTicketing(source, 'support');
  const board = await only('boards', source.tenant), open = await only('statuses', source.tenant, { status_type: 'ticket', name: 'Open' });
  const high = await only('priorities', source.tenant, { priority_name: 'High' }), hardware = await only('categories', source.tenant);
  const technician = await only('roles', source.tenant, { role_name: 'Technician', msp: true });

  await put('users', { user_id: id.colleague, username: sharedEmail, email: sharedEmail, first_name: 'Kim', last_name: 'Source', hashed_password: 'x', user_type: 'internal', is_inactive: false, phone: '555-0100' });
  await put('users', { user_id: id.engineer, username: id.engineer, email: `engineer-${id.engineer}@example.test`, first_name: 'Robin', last_name: 'Engineer', hashed_password: 'x', user_type: 'internal', is_inactive: false });
  const finance = await only('roles', source.tenant, { role_name: 'Finance', msp: true });
  await put('user_roles', { user_id: id.colleague, role_id: finance.role_id });
  await put('user_roles', { user_id: id.engineer, role_id: technician.role_id });
  // The source changed what a standard role may do, and made a role of its own.
  const dropped = await rows('role_permissions', source.tenant, { role_id: technician.role_id }).first();
  await rows('role_permissions', source.tenant, { role_id: technician.role_id, permission_id: dropped.permission_id }).delete();
  await put('roles', { role_id: id.role, role_name: 'Night shift', msp: true, client: false });
  await put('role_permissions', { role_id: id.role, permission_id: dropped.permission_id });
  await put('teams', { team_id: id.team, team_name: 'Service desk', manager_id: id.colleague });
  await put('team_members', { team_id: id.team, user_id: id.colleague });

  await put('clients', { client_id: id.client, client_name: 'Customer organization', default_currency_code: 'USD', created_at: '2018-04-05T06:07:08.000Z' });
  await put('client_locations', { location_id: id.office, client_id: id.client, location_name: 'Head office', address_line1: '1 Main Street', city: 'New York', country_code: 'US', country_name: 'United States', created_at: '2018-05-06T07:08:09.000Z' });
  await put('contacts', { contact_name_id: id.contact, client_id: id.client, full_name: 'Customer Contact', email: 'primary@example.invalid', created_at: '2019-02-03T04:05:06.000Z' });
  await put('contact_phone_type_definitions', { contact_phone_type_id: id.phoneLabel, label: 'Night  Desk', normalized_label: 'night desk' });
  await put('contact_phone_numbers', { contact_name_id: id.contact, phone_number: '+1 555 0199', custom_phone_type_id: id.phoneLabel, is_default: true });
  await put('contact_email_type_definitions', { contact_email_type_id: id.emailLabel, label: 'Escalation', normalized_label: 'escalation' });
  await put('contact_additional_email_addresses', { contact_name_id: id.contact, email_address: `escalation-${id.contact}@example.invalid`, custom_email_type_id: id.emailLabel });
  await put('users', { user_id: id.portal, username: id.portal, email: `portal-${id.portal}@example.test`, hashed_password: 'x', user_type: 'client', contact_id: id.contact, is_inactive: false });
  await put('boards', { board_id: id.projectsBoard, board_name: 'Projects desk' });
  await put('statuses', { status_id: id.waiting, name: 'Waiting', status_type: 'ticket', item_type: 'ticket', order_number: 1, board_id: id.projectsBoard });
  await put('statuses', { status_id: id.parked, name: 'Parked', status_type: 'ticket', item_type: 'ticket', order_number: 7, board_id: board.board_id });
  await put('tickets', { ticket_id: id.ticket, ticket_number: 'TIC0077', title: 'Transferred request', client_id: id.client, contact_name_id: id.contact,
    board_id: board.board_id, status_id: open.status_id, priority_id: high.priority_id, category_id: hardware.category_id, assigned_to: id.colleague,
    entered_by: source.admin, entered_at: '2025-02-03T08:30:00.000Z' });
  await put('tickets', { ticket_id: id.second, ticket_number: 'TIC0078', title: 'Second request', client_id: id.client,
    board_id: id.projectsBoard, status_id: id.waiting, entered_by: source.admin, assigned_to: id.engineer });
  await put('comment_threads', { thread_id: id.thread, root_comment_id: id.comment, ticket_id: id.ticket, is_internal: false, collaboration_audience: 'requester', created_by: source.admin });
  await put('comments', { comment_id: id.comment, ticket_id: id.ticket, thread_id: id.thread, user_id: source.admin, note: 'Customer message', is_internal: false, is_resolution: false, created_at: '2025-02-03T09:00:00.000Z' });
  await put('assets', { asset_id: id.asset, asset_tag: `asset-${id.asset}`, name: 'Customer laptop', status: 'active', client_id: id.client, asset_type: 'workstation', created_at: '2020-01-02T03:04:05.000Z' });
  await put('statuses', { status_id: id.projectStatus, name: 'Active', status_type: 'project', item_type: 'project', order_number: 1 });
  await put('projects', { project_id: id.project, project_name: 'Deployment', client_id: id.client, status: id.projectStatus, project_number: 'P-9', wbs_code: '1' });
  await put('project_phases', { phase_id: id.phase, project_id: id.project, phase_name: 'Build', status: 'pending', order_number: 0, wbs_code: '1.1' });
  await put('project_tasks', { task_id: id.task, phase_id: id.phase, task_name: 'Configure', wbs_code: '1.1.1' });

  await rows('next_number', source.tenant, { entity_type: 'TICKET' }).update({ last_number: 78 });

  // What opening records leaves behind: the same folder names on every one, beside one of the whole workspace.
  const folder = (folder_id: string, folder_path: string, entity_type: string | null, entity_id: string | null, more: Record<string, unknown> = {}) =>
    put('document_folders', { folder_id, folder_path, folder_name: folder_path.split('/').pop(), entity_type, entity_id, is_client_visible: true, ...more });
  await folder(id.sharedFolder, '/Attachments', null, null, { is_client_visible: false });
  for (const [type, owner] of [['ticket', id.ticket], ['ticket', id.second], ['project_task', id.task], ['client', id.client], ['asset', id.asset], ['contract', id.contract], ['tenant', source.tenant]]) {
    await folder(id[`folder of ${owner}`], '/Attachments', type, owner);
  }
  await folder(id.photos, '/Attachments/Photos', 'ticket', id.ticket, { parent_folder_id: id[`folder of ${id.ticket}`] });
  // Its ticket was deleted; nothing removes the folder.
  await folder(id.orphan, '/Attachments', 'ticket', randomUUID());

  await put('sla_policies', { sla_policy_id: id.policy, policy_name: 'Gold' });
  for (const [threshold_percent, channels] of [[50, ['in_app']], [90, ['in_app', 'email']]]) {
    await put('sla_notification_thresholds', { threshold_id: randomUUID(), sla_policy_id: id.policy, threshold_percent, channels });
  }

  const content = Buffer.from(`runbook of ${source.tenant}`), path = `${source.tenant}/uploads/${id.file}`;
  await storage.upload(Readable.from([content]), path, { size: content.length, mime_type: 'text/plain' });
  await put('external_files', { file_id: id.file, file_name: id.file, original_name: 'runbook.txt', mime_type: 'text/plain', file_size: content.length, storage_path: path, uploaded_by_id: source.admin });
  await put('documents', { document_id: id.document, document_name: 'Runbook', user_id: source.admin, created_by: source.admin, file_id: id.file, content: 'Runbook body' });
  await put('documents', { document_id: id.notes, document_name: 'Site notes', user_id: source.admin, created_by: source.admin });
  await put('document_content', { document_id: id.notes, content: 'The key is under the mat', created_by_id: id.engineer, updated_by_id: source.admin });

  await put('default_billing_settings', { default_currency_code: 'USD', credit_expiration_days: 365 });
  await put('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Main', is_default: true });
  await put('tax_regions', { region_code: 'US-NY', region_name: 'New York' });
  await put('tax_rates', { tax_rate_id: id.rate, region_code: 'US-NY', tax_percentage: 5, description: 'State', start_date: '2026-01-01' });
  await db('service_types').insert({ tenant: source.tenant, id: id.type, name: 'Support', is_active: true });
  await put('service_catalog', { service_id: id.service, service_name: 'Support hour', custom_service_type_id: id.type, billing_method: 'hourly', tax_rate_id: id.rate });
  await put('service_prices', { service_id: id.service, rate: 10000, currency_code: 'USD', effective_date: '2026-01-01' });
  await put('contracts', { contract_id: id.contract, contract_name: 'Support', currency_code: 'USD', owner_client_id: id.client });
  await put('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, billing_profile_id: id.profile, start_date: '2026-01-01', is_active: true });
  await put('contract_lines', { contract_line_id: id.line, contract_id: id.contract, contract_line_name: 'Hourly', contract_line_type: 'Hourly', billing_timing: 'arrears' });
  await put('contract_line_services', { contract_line_id: id.line, service_id: id.service, quantity: 1 });
  await put('contract_line_service_configuration', { config_id: id.config, contract_line_id: id.line, service_id: id.service, configuration_type: 'Hourly' });
  await put('invoices', { invoice_id: id.invoice, client_contract_id: id.assignment, invoice_number: 'INV-000412', client_id: id.client, billing_profile_id: id.profile,
    invoice_date: '2026-11-01', due_date: '2026-12-01', subtotal: 10000, tax: 500, total_amount: 10500, credit_applied: 1000, status: 'partially_paid', currency_code: 'USD' });
  await put('invoice_charges', { invoice_id: id.invoice, item_id: id.charge, service_id: id.service, description: 'Support', quantity: 1, unit_price: 10000, net_amount: 10000, tax_amount: 500, total_price: 10500 });
  await put('invoice_payments', { payment_id: id.payment, invoice_id: id.invoice, amount: 3500, status: 'completed', payment_method: 'check' });
  await put('transactions', { transaction_id: id.deposit, invoice_id: id.invoice, client_id: id.client, billing_profile_id: id.profile, type: 'credit_issuance', amount: 2500, balance_after: 2500, currency_code: 'USD' });
  await put('credit_tracking', { credit_id: id.credit, client_id: id.client, transaction_id: id.deposit, billing_profile_id: id.profile, amount: '2500.00', remaining_amount: '1500.00', currency_code: 'USD', is_expired: false });
  await put('next_number', { entity_type: 'INVOICE', prefix: 'INV-', padding_length: 6, initial_value: 1, last_number: 412 });

  // Set up ahead of any time: a period nobody has a sheet in, and a sheet without an entry.
  await put('time_periods', { period_id: id.nextPeriod, start_date: '2027-02-08', end_date: '2027-02-15' });
  await put('time_periods', { period_id: id.period, start_date: '2027-02-01', end_date: '2027-02-08' });
  await put('time_sheets', { id: id.sheet, user_id: id.colleague, period_id: id.period, approval_status: 'APPROVED' });

  if (options.gaps) {
    // On records a packaged calendar entry has no reference for.
    await put('interactions', { interaction_id: id.call, title: 'Quarterly call', user_id: id.engineer, client_id: id.client, type_id: (await db('system_interaction_types').first()).type_id });
    for (const [title, work_item_type, work_item_id] of [['Call', 'interaction', id.call], ['On site', 'appointment_request', id.appointment], ['Lunch', 'ad_hoc', null]]) {
      await put('schedule_entries', { entry_id: randomUUID(), title, work_item_type, work_item_id, scheduled_start: '2026-03-02T10:00:00Z', scheduled_end: '2026-03-02T11:00:00Z', status: 'completed' });
    }
    // Live in A; an import may not make any of it fire in B.
    await put('schedule_entries', { entry_id: id.visit, title: 'Weekly visit', scheduled_start: '2027-01-04T10:00:00Z', scheduled_end: '2027-01-04T11:00:00Z', status: 'scheduled',
      work_item_type: 'ticket', work_item_id: id.ticket, is_recurring: true, recurrence_pattern: JSON.stringify({ frequency: 'weekly', interval: 1, startDate: '2027-01-04T10:00:00Z' }) });
    await put('appointment_requests', { appointment_request_id: id.appointment, client_id: id.client, contact_id: id.contact, service_id: id.service, requested_date: '2027-01-05', requested_time: '10:00', requested_duration: 60, status: 'approved' });
    await put('online_meetings', { meeting_id: id.meeting, subject: 'Review meeting', start_time: '2027-01-06T10:00:00Z', end_time: '2027-01-06T11:00:00Z', status: 'scheduled', provider: 'teams', provider_meeting_id: 'secret-binding' });
    await put('checklist_templates', { template_id: id.checklist, name: 'New laptop' });
    await put('checklist_template_apply_rules', { apply_rule_id: id.checklistRule, template_id: id.checklist, board_id: board.board_id, is_enabled: true });
    await put('time_period_settings', { time_period_settings_id: id.periodRule, start_day: 1, end_day: 7, frequency: 1, frequency_unit: 'week', is_active: true, effective_from: '2026-01-01' });
    await put('asset_maintenance_schedules', { schedule_id: id.maintenance, asset_id: id.asset, schedule_name: 'Clean the fans', maintenance_type: 'preventive', frequency: 'monthly', frequency_interval: 1,
      schedule_config: JSON.stringify({}), next_maintenance: '2027-01-07T10:00:00Z', created_by: source.admin, is_active: true });
    await put('comments', { comment_id: id.later, ticket_id: id.ticket, thread_id: id.thread, user_id: source.admin, note: 'Sent tomorrow', is_internal: false, is_resolution: false, publish_state: 'scheduled', scheduled_publish_at: '2027-01-08T10:00:00Z' });
    await put('ticket_materials', { ticket_material_id: id.material, ticket_id: id.ticket, client_id: id.client, service_id: id.service, quantity: 2, rate: 500, currency_code: 'USD' });
    await put('stock_locations', { location_id: id.store, name: 'Store room' });
    await put('stock_levels', { service_id: id.service, location_id: id.store, quantity_on_hand: 3 });
    await put('vendors', { vendor_id: id.vendor, vendor_name: 'Supplier' });
    await put('purchase_orders', { po_id: id.order, po_number: 'PO-1', vendor_id: id.vendor, status: 'draft' });
    await put('invoice_templates', { template_id: id.layout, name: 'Our own layout', version: 1, templateAst: JSON.stringify({}) });
    await rows('clients', source.tenant, { client_id: id.client }).update({ invoice_template_id: id.layout });
    await put('discounts', { discount_id: id.discount, discount_name: 'Loyalty', discount_type: 'percentage', value: 5, start_date: '2026-01-01', is_active: true });
    await put('contract_templates', { template_id: id.contractTemplate, template_name: 'Standard', currency_code: 'USD' });
    // Money that has no place: a price in euros whose key is of another line.
    await put('contract_template_lines', { template_line_id: id.templateLine, template_id: id.contractTemplate, template_line_name: 'Hourly', line_type: 'Hourly' });
    await put('contract_template_price_sets', { template_id: id.contractTemplate, currency_code: 'EUR' });
    await put('contract_template_prices', { template_id: id.contractTemplate, currency_code: 'EUR', template_line_id: id.templateLine, slot_kind: 'line_overtime_rate', slot_key: `line:${id.line}:overtime_rate`, rate: 9000 });
    for (const name of ['photo.png', 'contract scan.pdf']) {
      const file = randomUUID();
      await put('external_files', { file_id: file, file_name: file, original_name: name, mime_type: 'image/png', file_size: 10, storage_path: `${source.tenant}/uploads/${file}`, uploaded_by_id: source.admin });
      await put('documents', { document_id: randomUUID(), document_name: name, user_id: source.admin, created_by: source.admin, file_id: file });
    }
  }
  return id;
}

/** Settings > Import/Export > Exports, run by its worker. */
async function exportPackage(source: Workspace, includeFiles = true) {
  signIn(source);
  const repository = new TenantExportJobRepository(db, source.tenant);
  const { exportJobId } = await repository.create({ requestedBy: source.admin, formats: ['amp'], includeFiles });
  await handleTenantExportJob({ id: randomUUID(), data: { tenantId: source.tenant, userId: source.admin, exportJobId } } as any);
  const record = await repository.get(exportJobId);
  expect(record?.state, record?.error ?? undefined).toBe('completed');
  const file = await only('external_files', source.tenant, { file_id: record!.artifacts[0].fileId });
  const chunks: Buffer[] = [];
  for await (const chunk of await storage.getReadStream(file.storage_path)) chunks.push(Buffer.from(chunk));
  return { record: record!, bytes: Buffer.concat(chunks) };
}

/** Settings > Import/Export > Imports: the upload and the job it creates, checked in the background. */
async function uploadPackage(target: Workspace, bytes: Buffer): Promise<string> {
  signIn(target);
  const user = await only('users', target.tenant, { user_id: target.admin });
  const uploader = { knex: db, tenant: target.tenant, user };
  const { sessionId } = await createUploadSession({ ...uploader, purpose: 'migration-source', fileName: 'export.amp', mimeType: null, size: bytes.length, entityType: null, entityId: null } as any);
  await receiveChunk({ knex: db, tenant: target.tenant, userId: target.admin, sessionId, contentLength: String(bytes.length),
    contentRange: `bytes 0-${bytes.length - 1}/${bytes.length}`, body: new Response(bytes as any).body } as any);
  const { file } = await runWithTenant(target.tenant, () => completeUploadSession({ ...uploader, sessionId } as any));
  const { migrationJobId } = await createMigrationJob(db, target.tenant, target.admin, { fileIds: [file!.file_id], sourceType: 'amp', sourceAccountKey: null, entityType: null } as any);
  await work();
  return migrationJobId;
}

/** Runs what the actions and jobs queued, the way the runners do: a held tenant only gets its own admitted apply. */
async function work(options: { signal?: AbortSignal } = {}): Promise<void> {
  while (scheduled.length) {
    const { name, data } = scheduled.shift()!;
    if (await isTenantSuspended(db, data.tenantId) && !(name === 'migration_apply' && await admittedApplyDelivery(db, data.tenantId, data))) continue;
    const id = (await db('migration_jobs').where({ migration_job_id: data.migrationJobId }).first('job_id')).job_id ?? randomUUID();
    if (name === 'migration_prepare') await handleMigrationPrepareJob(id, data as any);
    else await handleMigrationApplyJob({ id, data } as any, options).catch(error => { if (!options.signal) lastApplyError = error; });
  }
}
let lastApplyError: unknown;
const jobOf = (target: Workspace, migrationJobId: string) => only('migration_jobs', target.tenant, { migration_job_id: migrationJobId });
async function start(migrationJobId: string) {
  const { review } = (await getTenantImport(migrationJobId))!;
  return startTenantImport(migrationJobId, { fingerprint: review!.fingerprint, acceptGaps: true, acceptReplacements: true });
}
const failedOutcomes = async (target: Workspace) => (await rows('migration_record_outcomes', target.tenant, { action: 'failed' })).map(row => row.errors);

/** Two rows a person would call the same thing. */
async function repeated(tenant: string, table: string, columns: string[]): Promise<unknown[]> {
  return rows(table, tenant).groupByRaw(columns.map(column => `lower(${column}::text)`).join(', ')).havingRaw('count(*) > 1')
    .select(columns.map(column => db.raw(`lower(${column}::text) as ??`, [column])));
}

/** Every folder whose record exists: its path, whose it is, who sees it and what it hangs under. */
async function foldersOf(tenant: string): Promise<string[]> {
  const owners: Record<string, [string, string, string]> = { ticket: ['tickets', 'ticket_id', 'title'], project_task: ['project_tasks', 'task_id', 'task_name'], client: ['clients', 'client_id', 'url'],
    asset: ['assets', 'asset_id', 'name'], contract: ['contracts', 'contract_id', 'contract_name'], tenant: ['tenants', 'tenant', 'product_code'] };
  const all = await rows('document_folders', tenant);
  const described = await Promise.all(all.map(async row => {
    const [table, key, label] = owners[row.entity_type] ?? [];
    const owner = table && await only(table, tenant, { [key]: row.entity_id });
    if (table && !owner) return [];
    const parent = all.find(other => other.folder_id === row.parent_folder_id);
    return [[row.folder_path, row.entity_type, owner && String(owner[label]), row.is_client_visible, parent && `${parent.folder_path} of ${parent.entity_id === row.entity_id ? 'the same' : 'another'}`].join('|')];
  }));
  return described.flat().sort();
}

/** The book of business both tenants must answer for in the same way. */
async function book(tenant: string) {
  const invoice = await only('invoices', tenant), credit = await only('credit_tracking', tenant);
  const ticket = await only('tickets', tenant, { title: 'Transferred request' });
  const name = async (table: string, key: string, value: unknown, column: string) => value ? (await only(table, tenant, { [key]: value }))?.[column] : null;
  return {
    counts: Object.fromEntries(await Promise.all(['tickets', 'comments', 'assets', 'projects', 'project_phases', 'project_tasks', 'contracts', 'client_contracts',
      'contract_lines', 'contract_line_services', 'invoices', 'invoice_charges', 'invoice_payments', 'transactions', 'credit_tracking']
      .map(async table => [table, (await rows(table, tenant)).length]))),
    ticket: { opened: ticket.entered_at.toISOString(), board: String(await name('boards', 'board_id', ticket.board_id, 'board_name')).toLowerCase(),
      status: await name('statuses', 'status_id', ticket.status_id, 'name'), priority: await name('priorities', 'priority_id', ticket.priority_id, 'priority_name'),
      category: await name('categories', 'category_id', ticket.category_id, 'category_name'), assignee: await name('users', 'user_id', ticket.assigned_to, 'email') },
    invoice: [invoice.invoice_number, invoice.currency_code, Number(invoice.total_amount), Number(invoice.tax), Number(invoice.credit_applied)],
    paid: Number((await rows('invoice_payments', tenant).sum({ value: 'amount' }))[0].value), remainingCredit: Number(credit.remaining_amount),
    numbering: (await rows('next_number', tenant).orderBy('entity_type')).map(row => [row.entity_type, row.prefix, Number(row.last_number)]),
    ticketNumbers: (await rows('tickets', tenant).orderBy('ticket_number')).map(row => [row.ticket_number, row.title]),
    created: {
      client: (await only('clients', tenant, { client_id: ticket.client_id })).created_at, contact: (await only('contacts', tenant, { contact_name_id: ticket.contact_name_id })).created_at,
      location: (await only('client_locations', tenant, { client_id: ticket.client_id })).created_at,
      asset: (await only('assets', tenant)).created_at, comment: (await only('comments', tenant, { note: 'Customer message' })).created_at,
    },
    alerts: (await rows('sla_notification_thresholds', tenant).orderBy('threshold_percent')).map(row => [row.threshold_percent, row.channels]),
    folders: await foldersOf(tenant),
    labels: [(await rows('contact_phone_type_definitions', tenant)).map(row => [row.label, row.normalized_label]), (await rows('contact_email_type_definitions', tenant)).map(row => [row.label, row.normalized_label])],
    labelled: [await name('contact_phone_type_definitions', 'contact_phone_type_id', (await only('contact_phone_numbers', tenant, { phone_number: '+1 555 0199' }))?.custom_phone_type_id, 'label'),
      await name('contact_email_type_definitions', 'contact_email_type_id', (await rows('contact_additional_email_addresses', tenant).whereLike('email_address', 'escalation-%'))[0]?.custom_email_type_id, 'label')],
    notes: (await only('document_content', tenant))?.content,
    region: (await rows('tax_regions', tenant).orderBy('region_code')).map(row => row.region_code),
  };
}
const accountOf = async (tenant: string, user: string) => ({
  user: await only('users', tenant, { user_id: user }), roles: (await rows('user_roles', tenant, { user_id: user })).map(row => row.role_id).sort(),
});

describe('a tenant admin restores a full export into their own new tenant', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  it.each<Edition>(['community', 'enterprise'])('imports, stops, resumes, reconciles and is confirmed in a tenant created by the %s edition', async edition => {
    const shared = `kim-${randomUUID()}@example.test`;
    const source = await createWorkspace(edition, 'Moving MSP');
    const seeded = await fillSource(source, shared, { gaps: true });
    const { record, bytes } = await exportPackage(source);
    expect(await foldersOf(source.tenant)).toHaveLength(9);
    expect(record.exclusions).toContainEqual(expect.objectContaining({ code: 'FOLDER_OWNER_UNAVAILABLE', count: 1 }));

    // The export says it itself, before anyone relies on it: money first, then the files by name.
    const verdict = exportRestoreVerdict(record);
    expect(verdict.verdict).toBe('partial');
    expect(verdict.reasons[0].category).toBe('money');

    // The same company moving house: B has its name, a colleague's account, and a first client, contact and service.
    const target = await createWorkspace(edition, 'Moving MSP');
    await finishTicketing(target, 'Support');
    await finishOptionalSteps(target, shared);
    const colleague = await only('users', target.tenant, { email: shared });
    const accounts = await rows('users', target.tenant);
    expect(accounts).toHaveLength(3);
    const before = await Promise.all(accounts.map(user => accountOf(target.tenant, user.user_id)));
    const setup = { client: await only('clients', target.tenant, { client_name: 'Customer organization' }), contact: await only('contacts', target.tenant),
      service: await only('service_catalog', target.tenant, { service_name: 'Support hour' }), team: await only('teams', target.tenant) };
    // The colleague already has a sheet here, for a week that is in the package too.
    const [ownPeriod] = await db('time_periods').insert({ tenant: target.tenant, start_date: '2027-02-01', end_date: '2027-02-08' }).returning('period_id');
    await insert('time_sheets', target.tenant, { user_id: colleague.user_id, period_id: ownPeriod.period_id, approval_status: 'DRAFT' });
    const adminRole = await only('roles', target.tenant, { role_name: 'Admin', msp: true });
    const adminGrants = (await rows('role_permissions', target.tenant, { role_id: adminRole.role_id })).length;

    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    const migrationJobId = await uploadPackage(target, bytes);

    // The review: nothing is staged, nothing is called failed, and everything that stays behind is listed.
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'transfer_review', failure_code: null, created_target: false });
    expect(await rows('migration_staged_records', target.tenant)).toHaveLength(0);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.blockers).toEqual([]);
    expect(review!.state, JSON.stringify(review!.found)).toBe('ready');
    const money = review!.gaps.filter(gap => gap.category === 'money').map(gap => gap.entity);
    expect(money).toEqual(expect.arrayContaining(['contract_template_prices']));
    for (const carried of ['contract_templates', 'discounts', 'materials', 'purchasing', 'stock', 'billing_layouts', 'suppliers']) expect(review!.gaps.map(gap => gap.entity)).not.toContain(carried);
    expect(money).not.toContain('organizations');
    expect(review!.gaps.slice(0, money.length).every(gap => gap.category === 'money')).toBe(true);
    expect(review!.gaps.find(gap => gap.code === 'FILE_UNREADABLE')!.names).toEqual(expect.arrayContaining(['contract scan.pdf', 'photo.png']));
    expect(review!.gaps.filter(gap => gap.category === 'unknown')).toEqual([]);
    // What arrives cancelled or switched off is part of what the admin accepts, on both sides.
    const changed = review!.gaps.filter(gap => gap.category === 'changed').map(gap => [gap.code, gap.entity, gap.count]);
    expect(changed).toEqual(expect.arrayContaining([['ARRIVES_UNSCHEDULED', 'calendar_entries', 4], ['ARRIVES_CANCELLED', 'appointments', 1], ['ARRIVES_ENDED', 'meetings', 1],
      ['ARRIVES_OFF', 'checklist_rules', 1], ['ARRIVES_OFF', 'asset_maintenance_rules', 1], ['ARRIVES_OFF', 'time_rules', 1]]));
    expect(verdict.reasons.filter(reason => reason.category === 'changed').map(gap => [gap.code, gap.entity, gap.count])).toEqual(changed);
    expect(review!.gaps.find(gap => gap.code === 'DETAILS_NOT_CARRIED' && gap.entity === 'ticket_comments')!.fields).toContain('scheduled_publication');
    // Two entries lose what they were made for; the one on a ticket and the ad-hoc one lose nothing.
    const unlinked = (gap: { entity?: string; fields?: string }) => gap.entity === 'calendar_entries' && gap.fields?.split(',').includes('work_link');
    expect(review!.gaps.filter(unlinked)).toEqual([expect.objectContaining({ code: 'DETAILS_NOT_CARRIED' })]);
    expect(verdict.reasons.filter(unlinked)).toHaveLength(1);
    expect(review!.people.matched).toEqual([shared]);
    // A's own people are still signed in to A.
    expect(review!.people.activeElsewhere).toEqual(expect.arrayContaining([source.email, `engineer-${seeded.engineer}@example.test`]));
    expect(review!.duplicates).toEqual(expect.arrayContaining([
      { area: 'organizations', count: 2, names: expect.arrayContaining(['Customer organization', 'Moving MSP']) },
      { area: 'contacts', count: 1, names: ['Customer Contact'] }, { area: 'services', count: 1, names: ['Support hour'] }, { area: 'teams', count: 1, names: ['Service desk'] }]));
    expect(review!.rolesChanging).toEqual([{ name: 'Technician', side: 'staff' }]);

    // The steps of an ordinary import do not start this one, and the start needs the admin's word.
    await expect(executeMigrationJob(migrationJobId)).rejects.toThrow();
    await expect(saveMigrationConfiguration(migrationJobId, {})).rejects.toThrow();
    expect(await startTenantImport(migrationJobId, { fingerprint: review!.fingerprint, acceptGaps: false, acceptReplacements: false })).toEqual({ ok: false, code: 'NOT_ACCEPTED' });
    expect(await startTenantImport(migrationJobId, { fingerprint: 'another review', acceptGaps: true, acceptReplacements: false })).toEqual({ ok: false, code: 'CHANGED' });
    expect(await getTenantImportMode()).toEqual({ active: false, migrationJobId: null });

    // The worker is lost in the middle of a record type.
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await prepareOnly();
    expect(await getTenantImportMode()).toEqual({ active: true, migrationJobId });
    expect(await only('tenants', target.tenant)).toMatchObject({ suspended_reason: 'amp_tenant_import' });
    // The operator's exception does not cover an admin's import.
    expect(await admittedTransferDelivery(db, target.tenant, scheduled[0].data)).toBe(false);
    await breakAfter(target.tenant, 'tickets', 1, () => work());
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'failed' });
    expect(await rows('tickets', target.tenant)).toHaveLength(1);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: false, code: 'NOT_READY' });
    // The screen gets what is missing by type, and the cause by name before what only waited for it.
    const { stop } = (await getTenantImport(migrationJobId))!;
    expect(stop).toMatchObject({ code: 'RECORDS_FAILED', detail: null, failed: { tickets: 1 } });
    expect(stop!.records[0]).toMatchObject({ entity: 'tickets', name: expect.stringMatching(/^TIC007[78] /), reason: 'OTHER', detail: 'worker lost' });
    expect(stop!.records.slice(1).every(failure => failure.reason === 'DEPENDENCY'), JSON.stringify(stop!.records)).toBe(true);

    // Somebody who is signed in makes a record meanwhile.
    await insert('interactions', target.tenant, { interaction_id: randomUUID(), title: 'Called the customer', user_id: colleague.user_id,
      client_id: setup.client.client_id, type_id: (await db('system_interaction_types').first()).type_id });

    expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await rows('migration_record_outcomes', target.tenant, { action: 'failed' }).orderBy('attempt', 'desc')).filter(row => row.attempt > 1).map(row => row.errors)).toEqual([]);
    const applied = await jobOf(target, migrationJobId);
    expect(applied.state, applied.error).toBe('completed');

    // Held until the admin confirms; the result is partial, with everything that is missing still listed.
    const finished = (await getTenantImport(migrationJobId))!;
    expect(finished).toMatchObject({ held: true, confirmed: null, report: { partial: true, gaps: review!.gaps } });
    expect(finished.report!.currencies.USD).toEqual({ total: '10500', tax: '500', paid: '3500', appliedCredit: '1000', outstanding: '6000' });
    expect(finished.report!.made).toEqual([{ area: 'interactions', count: 1, names: ['Called the customer'] }]);
    expect(finished.report!.adjustments.CLIENT_RENAMED!.sort()).toEqual(['Customer organization', 'Moving MSP']);
    expect(finished.report!.adjustments.CONTACT_EMAIL_TAKEN).toEqual(['primary@example.invalid']);
    expect(finished.stop).toBeNull();
    expect(finished.report!.adjustments.TIME_SHEET_KEPT).toEqual(['Kim Colleague 2027-02-01']);
    expect(finished.report!.adjustments).not.toHaveProperty('TICKET_RENUMBERED');
    expect(finished.report!.adjustments).not.toHaveProperty('FOLDER_LEFT_OUT');
    expect(finished.report!.kept.find(entry => entry.area === 'teams')).toEqual({ area: 'teams', count: 1, names: ['Service desk'] });
    expect(await only('client_contracts', target.tenant)).toMatchObject({ is_active: false });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect((await getTenantImport(migrationJobId))!).toMatchObject({ held: false, confirmed: { by: 'Dana Admin' }, report: { partial: true, gaps: review!.gaps } });
    expect(await only('tenants', target.tenant)).toMatchObject({ suspended_at: null, suspended_reason: null });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: false, code: 'NOT_READY' });

    // What the review announced is what was done.
    expect(await only('schedule_entries', target.tenant, { title: 'Weekly visit' })).toMatchObject({ status: 'cancelled', is_recurring: false });
    expect(await rows('schedule_entries', target.tenant)).toHaveLength(4);
    // Every period and sheet of A is here; the sheet that was here keeps its own status.
    expect((await rows('time_periods', target.tenant).select(db.raw('start_date::text')).orderBy('start_date')).map(row => row.start_date)).toEqual(['2027-02-01', '2027-02-08']);
    expect(await rows('time_sheets', target.tenant)).toEqual([expect.objectContaining({ user_id: colleague.user_id, approval_status: 'DRAFT' })]);
    for (const [table, state] of [['appointment_requests', { status: 'cancelled' }], ['online_meetings', { status: 'ended', provider_meeting_id: null }],
      ['checklist_template_apply_rules', { is_enabled: false }], ['time_period_settings', { is_active: false }], ['asset_maintenance_schedules', { is_active: false }]] as const) {
      expect(await rows(table, target.tenant), table).toEqual([expect.objectContaining(state)]);
    }
    expect(await only('comments', target.tenant, { note: 'Sent tomorrow' })).toMatchObject({ publish_state: 'canceled' });

    // B answers for the same book of business as A, and has one of each setting.
    expect(await book(target.tenant)).toEqual(await book(source.tenant));
    expect(await only('client_contracts', target.tenant)).toMatchObject({ is_active: true });
    for (const [table, columns] of [['boards', ['board_name']], ['priorities', ['priority_name', 'item_type']], ['roles', ['role_name', 'msp', 'client']],
      ['permissions', ['resource', 'action', 'msp', 'client']], ['statuses', ['name', 'status_type', "coalesce(board_id::text, '')"]], ['tax_regions', ['region_code']],
      ['tax_rates', ['region_code', 'description']], ['next_number', ['entity_type']], ['service_types', ['name']], ['asset_type_registry', ['slug']],
      ['document_default_folders', ['entity_type', 'folder_path']], ['workflow_definitions', ['name']]] as Array<[string, string[]]>) {
      expect(await repeated(target.tenant, table, columns.filter(column => !column.includes('(')).concat(columns.some(column => column.includes('(')) ? ['board_id'] : [])), table).toEqual([]);
    }
    expect((await only('statuses', target.tenant, { name: 'Parked' })).order_number).toBe(7);

    // Standard roles do what they did at the source; Admin lost nothing.
    const technician = await only('roles', target.tenant, { role_name: 'Technician', msp: true });
    expect(await rows('role_permissions', target.tenant, { role_id: technician.role_id }))
      .toHaveLength((await rows('role_permissions', source.tenant, { role_id: (await only('roles', source.tenant, { role_name: 'Technician', msp: true })).role_id })).length);
    expect(await rows('role_permissions', target.tenant, { role_id: adminRole.role_id })).toHaveLength(adminGrants);

    // The accounts, client, contact, service and team that were there are as they were.
    expect(await Promise.all(accounts.map(user => accountOf(target.tenant, user.user_id)))).toEqual(before);
    expect(await only('clients', target.tenant, { client_id: setup.client.client_id })).toEqual(setup.client);
    expect(await only('contacts', target.tenant, { contact_name_id: setup.contact.contact_name_id })).toEqual(setup.contact);
    expect(await only('service_catalog', target.tenant, { service_id: setup.service.service_id })).toEqual(setup.service);
    expect(await only('teams', target.tenant, { team_id: setup.team.team_id })).toEqual(setup.team);
    expect(await rows('users', target.tenant, { is_inactive: false })).toHaveLength(3);
    // Nothing went out.
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(await rows('workflow_definitions', target.tenant, { is_paused: false }).whereNot({ is_system: true })).toEqual([]);

    // An imported colleague whose address is in use in A cannot be switched on here yet.
    const { updateUser } = await import('@alga-psa/users/actions/user-actions/userActions');
    const engineer = await only('users', target.tenant, { email: `engineer-${seeded.engineer}@example.test` });
    const activate = () => runWithTenant(target.tenant, () => updateUser(engineer.user_id, { is_inactive: false } as any));
    expect(await activate()).toMatchObject({ success: false, code: 'EMAIL_ALREADY_EXISTS' });
    await rows('users', source.tenant, { user_id: seeded.engineer }).update({ is_inactive: true });
    expect(await activate()).toMatchObject({ success: true });
  });
});

describe('the products, stock and orders of a tenant admin', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  it('restores them beside what was set up here, and merges only what can exist once', async () => {
    const source = await createWorkspace('community', 'Hardware MSP');
    const id = await seedCommerce(db, { tenant: source.tenant, user: source.admin,
      store: (path, bytes) => storage.upload(Readable.from([bytes]), path, { size: bytes.length, mime_type: 'image/png' }) });
    const { record, bytes } = await exportPackage(source);
    expect(exportRestoreVerdict(record).reasons.filter(reason => reason.category === 'money')).toEqual([]);

    // Setting up: the same vendor and location under the names people type, one product that is already sold, a layout.
    const target = await createWorkspace('community', 'Hardware MSP, new'), own = (table: string) => rows(table, target.tenant);
    const here = new Proxy({} as Record<string, string>, { get: (known, key: string) => known[key] ??= randomUUID() });
    const put = (table: string, row: Record<string, unknown>) => insert(table, target.tenant, row);
    await put('vendors', { vendor_id: here.vendor, vendor_name: 'distributor', phone: '555-0999' });
    await put('vendors', { vendor_id: here.otherVendor, vendor_name: 'Corner shop' });
    await put('stock_locations', { location_id: here.main, name: 'Main' });
    await put('stock_locations', { location_id: here.warehouse, name: 'Warehouse', is_default: true });
    await db('service_types').insert({ tenant: target.tenant, id: here.type, name: `Products ${here.type}`, is_active: true });
    await put('service_catalog', { service_id: here.firewall, service_name: 'Firewall', item_kind: 'product', sku: 'FW-9000', custom_service_type_id: here.type, billing_method: 'usage', description: 'Typed here', unit_of_measure: 'box' });
    await put('service_catalog', { service_id: here.cable, service_name: 'Patch cable', item_kind: 'product', sku: 'OTHER-1', custom_service_type_id: here.type, billing_method: 'usage' });
    await put('product_inventory_settings', { service_id: here.firewall, track_stock: false, cost_currency: 'EUR' });
    await put('vendor_products', { service_id: here.firewall, vendor_id: here.vendor, unit_cost: 1 });
    await put('vendor_products', { service_id: here.firewall, vendor_id: here.otherVendor, unit_cost: 2, is_preferred: true });
    await put('stock_levels', { service_id: here.firewall, location_id: here.main });
    await put('stock_levels', { service_id: here.firewall, location_id: here.warehouse, reorder_point: 5 });
    await put('kit_components', { kit_service_id: here.firewall, component_service_id: here.cable, quantity: 2 });
    await put('kit_components', { kit_service_id: here.cable, component_service_id: here.firewall, quantity: 1 });
    await put('service_catalog_mode_defaults', { service_id: here.firewall, billing_mode: 'fixed', currency_code: 'USD', rate: 4000 });
    // A price is dated the day it is typed, which is later than any of the source's.
    await db.transaction(trx => writeServiceCatalogPricing(trx, target.tenant, here.firewall, { current: [{ currency_code: 'USD', rate: 5000 }, { currency_code: 'EUR', rate: 4500 }], actorUserId: target.admin }));
    await db.transaction(trx => writeServiceCatalogPricing(trx, target.tenant, here.cable, { current: [{ currency_code: 'USD', rate: 700 }], actorUserId: target.admin }));
    await put('invoice_templates', { template_id: here.layout, name: 'House style', version: 1, is_default: true, templateAst: JSON.stringify({ kind: 'invoice-template-ast' }) });
    // Sign-up may have chosen a layout for the workspace.
    await own('invoice_template_assignments').where({ scope_type: 'tenant' }).delete();
    await put('invoice_template_assignments', { assignment_id: here.assignment, scope_type: 'tenant', template_source: 'custom', invoice_template_id: here.layout });

    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    expect(review!.gaps.filter(gap => gap.category === 'money')).toEqual([]);
    // The product with the same SKU becomes one; the cable is another product with the same name.
    expect(review!.duplicates.find(entry => entry.area === 'services')).toEqual({ area: 'services', count: 1, names: ['Patch cable'] });
    expect(review!.replaces).toEqual({ codes: [], records: [
      expect.objectContaining({ entity: 'services', id: here.firewall, name: 'Firewall', incoming: 'Firewall 9000', code: 'sku', value: 'FW-9000' }),
      expect.objectContaining({ entity: 'suppliers', id: here.vendor, name: 'distributor', incoming: 'Distributor' }),
      expect.objectContaining({ entity: 'inventory_locations', id: here.main, name: 'Main', incoming: 'Main' }),
    ] });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');

    const { report } = (await getTenantImport(migrationJobId))!;
    expect(report!.commerce).toMatchObject({ stock: { onHand: '95', levelsOffLedger: { source: 0, restored: 0 } }, money: { USD: { received: '300000', materialsBilled: '9900', materialsUnbilled: '2800' }, EUR: { billed: '7000' } } });
    expect(report!.made).toEqual([]);
    expect(report!.kept).toEqual(expect.arrayContaining([{ area: 'suppliers', count: 1, names: ['Corner shop'] }, { area: 'inventory_locations', count: 1, names: ['Warehouse'] },
      { area: 'invoice_layouts', count: 1, names: ['House style'] }]));

    // One vendor, one Main and one Firewall, with the source's values; its default and its preferred vendor win.
    expect(await only('vendors', target.tenant, { vendor_id: here.vendor })).toMatchObject({ vendor_name: 'Distributor', phone: '555-0101', account_number: 'AC-9' });
    expect(await own('vendors').whereRaw("lower(vendor_name) = 'distributor'")).toHaveLength(1);
    expect(await only('stock_locations', target.tenant, { location_id: here.main })).toMatchObject({ is_default: true, address_line1: '9 Dock Rd' });
    expect(await only('stock_locations', target.tenant, { location_id: here.warehouse })).toMatchObject({ is_default: false, is_active: true });
    expect(await only('service_catalog', target.tenant, { service_id: here.firewall })).toMatchObject({ service_name: 'Firewall 9000', manufacturer: 'Acme', default_rate: '9900', description: null, unit_of_measure: null });
    expect(await own('service_catalog').where({ service_name: 'Patch cable' })).toHaveLength(2);
    expect(await only('product_inventory_settings', target.tenant, { service_id: here.firewall })).toMatchObject({ track_stock: true, cost_currency: 'USD', average_cost: '5120', default_location_id: here.main });
    expect(await own('vendor_products').where({ service_id: here.firewall }).orderBy('unit_cost')).toEqual([expect.objectContaining({ vendor_id: here.vendor, unit_cost: '5000', is_preferred: true }),
      expect.objectContaining({ unit_cost: '5600', is_preferred: false })]);
    // What was typed here for the merged product is gone, so its price is the source's. The other product keeps its own.
    const effective = async (service_id: string) => [...latestEffectivePriceRowsByCurrency((await own('service_prices').where({ service_id })) as any[], todayCalendarDate()).values()].map(price => [price.currency_code, Number(price.rate)]);
    expect(await effective(here.firewall)).toEqual([['USD', 9900]]);
    expect(await effective(here.cable)).toEqual([['USD', 700]]);
    expect(await own('service_catalog_mode_defaults').where({ service_id: here.firewall })).toEqual([expect.objectContaining({ billing_mode: 'usage', rate: 9900 })]);
    expect(await own('kit_components').where({ kit_service_id: here.firewall })).toEqual([]);
    expect(await own('kit_components').where({ kit_service_id: here.cable })).toEqual([expect.objectContaining({ component_service_id: here.firewall })]);
    expect(await own('stock_levels').where({ service_id: here.firewall })).toHaveLength((await rows('stock_levels', source.tenant, { service_id: id.firewall })).length);
    expect(await only('stock_levels', target.tenant, { service_id: here.firewall, location_id: here.main })).toMatchObject({ quantity_on_hand: 2, reserved_quantity: 2 });
    expect(await only('invoice_templates', target.tenant, { template_id: here.layout })).toMatchObject({ name: 'House style', is_default: false });
    const layout = await only('invoice_templates', target.tenant, { is_default: true });
    expect(layout.name).toBe('Our invoice');
    expect(await own('invoice_template_assignments').where({ scope_type: 'tenant' })).toEqual([expect.objectContaining({ assignment_id: here.assignment, invoice_template_id: layout.template_id })]);

    // The orders, bills and movements hang on the merged records, and nothing went out because of them.
    const order = await only('purchase_orders', target.tenant, { po_number: 'PO-1' });
    expect(order.vendor_id).toBe(here.vendor);
    expect(await own('stock_movements').where({ service_id: here.firewall, source_doc_type: 'purchase_order', source_doc_id: order.po_id })).toHaveLength(2);
    expect(await own('stock_movements')).toHaveLength((await rows('stock_movements', source.tenant)).length);
    expect(await own('stock_movements').where({ source_doc_id: id.salesOrder })).toEqual([]);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('gives the SKU and the barcode of a restored product to that product, however they are spread here', async () => {
    const types: Record<string, string> = {};
    const product = async (tenant: string, service_name: string, codes: Record<string, unknown>) => {
      const service_id = randomUUID();
      await insert('service_catalog', tenant, { service_id, service_name, item_kind: 'product', custom_service_type_id: types[tenant], billing_method: 'usage', ...codes });
      return service_id;
    };
    const source = await createWorkspace('community', 'Codes MSP'), target = await createWorkspace('community', 'Codes MSP, new');
    for (const { tenant } of [source, target]) await db('service_types').insert({ tenant, id: types[tenant] = randomUUID(), name: 'Hardware', is_active: true });
    // The first two share one product here; the third is two products here.
    await product(source.tenant, 'Switch', { sku: 'SW-1' });
    await product(source.tenant, 'Switch, boxed', { barcode: '0400' });
    await product(source.tenant, 'Router', { sku: 'RT-1', barcode: '0500' });
    const both = await product(target.tenant, 'Some switch', { sku: 'SW-1', barcode: '0400' });
    const bySku = await product(target.tenant, 'Some router', { sku: 'RT-1' }), byBarcode = await product(target.tenant, 'Scanned router', { sku: 'OWN-1', barcode: '0500' });

    const migrationJobId = await uploadPackage(target, (await exportPackage(source)).bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    // One router becomes the package's; the other only gives its barcode up.
    expect(review!.replaces).toEqual({
      records: [expect.objectContaining({ id: bySku, incoming: 'Router', code: 'sku', value: 'RT-1' }), expect.objectContaining({ id: both, incoming: 'Switch', code: 'sku', value: 'SW-1' })],
      codes: [{ id: byBarcode, name: 'Scanned router', code: 'barcode', value: '0500', incoming: 'Router' }],
    });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
    const products = await rows('service_catalog', target.tenant, { item_kind: 'product' });
    const named = (service_name: string) => products.filter(row => row.service_name === service_name).map(({ sku, barcode }) => ({ sku, barcode }));
    expect(named('Switch')).toEqual([{ sku: 'SW-1', barcode: null }]);
    expect(named('Switch, boxed')).toEqual([{ sku: null, barcode: '0400' }]);
    expect(named('Router')).toEqual([{ sku: 'RT-1', barcode: '0500' }]);
    // One switch and one router became the package's; the router that did not is still here under its own name.
    expect(products).toHaveLength(4);
    expect(products.map(row => row.service_id)).toEqual(expect.arrayContaining([both, bySku, byBarcode]));
    expect(products.find(row => row.service_id === byBarcode)).toMatchObject({ service_name: 'Scanned router', sku: 'OWN-1', barcode: null });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('replaces nothing the admin did not agree to, whenever it was made', async () => {
    const source = await createWorkspace('community', 'Asking MSP'), target = await createWorkspace('community', 'Asking MSP, new');
    const own = (table: string) => rows(table, target.tenant);
    const types: Record<string, string> = {};
    for (const { tenant } of [source, target]) await db('service_types').insert({ tenant, id: types[tenant] = randomUUID(), name: 'Hardware', is_active: true });
    const product = (tenant: string, service_name: string, sku: string) => insert('service_catalog', tenant,
      { service_id: randomUUID(), service_name, sku, item_kind: 'product', custom_service_type_id: types[tenant], billing_method: 'usage' });
    for (const vendor_name of ['Distributor', 'Second source', 'Late vendor']) await insert('vendors', source.tenant, { vendor_name, phone: 'theirs' });
    await product(source.tenant, 'Firewall', 'FW-1');
    await insert('vendors', target.tenant, { vendor_name: 'distributor', phone: 'ours' });
    await product(target.tenant, 'Our firewall', 'FW-1');
    const migrationJobId = await uploadPackage(target, (await exportPackage(source)).bytes);
    const named = async () => (await getTenantImport(migrationJobId))!.review!.replaces?.records.map(row => row.name) ?? [];
    const untouched = async () => {
      expect((await own('vendors')).map(row => row.phone)).not.toContain('theirs');
      expect((await own('service_catalog').where({ item_kind: 'product' })).map(row => row.service_name)).toEqual(['Our firewall']);
      expect((await only('tenants', target.tenant)).suspended_at).toBeNull();
    };
    expect(await named()).toEqual(['Our firewall', 'distributor']);

    // The server asks for the consent itself, whatever the screen sent.
    const { fingerprint } = (await getTenantImport(migrationJobId))!.review!;
    for (const input of [{ fingerprint, acceptGaps: true }, { fingerprint, acceptGaps: true, acceptReplacements: 'yes' }]) {
      expect(await startTenantImport(migrationJobId, input as any)).toEqual({ ok: false, code: 'NOT_ACCEPTED' });
    }
    expect((await jobOf(target, migrationJobId)).state).toBe('transfer_review');
    expect(scheduled).toEqual([]);

    // Renamed or given another SKU, they are no longer in the way.
    await own('vendors').update({ vendor_name: 'Our distributor' });
    expect(await recheckTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await named()).toEqual(['Our firewall']);

    // A vendor made after the start is not on the list that was agreed to: the import does not begin, and says why.
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await insert('vendors', target.tenant, { vendor_name: 'second source', phone: 'ours' });
    await work();
    await untouched();
    expect((await getTenantImport(migrationJobId))!).toMatchObject({ started: null, held: false, review: { state: 'ready', replacesChanged: true } });
    expect((await tenantImportStages(db, target.tenant, [await jobOf(target, migrationJobId)])).get(migrationJobId)).toBe('review');
    expect(await named()).toEqual(['Our firewall', 'second source']);
    // What was on the screen before is no longer what would be started.
    expect(await startTenantImport(migrationJobId, { fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: false, code: 'CHANGED' });
    await own('service_catalog').where({ sku: 'FW-1' }).update({ sku: 'OURS-1' });

    // Made while the import runs, a record stops it instead of being written over.
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await prepareOnly();
    await insert('vendors', target.tenant, { vendor_name: 'Late vendor', phone: 'made meanwhile' });
    await work();
    expect(await only('vendors', target.tenant, { vendor_name: 'Late vendor' })).toMatchObject({ phone: 'made meanwhile' });
    expect((await getTenantImport(migrationJobId))!.stop!.records).toEqual([expect.objectContaining({ entity: 'suppliers', name: 'Late vendor', reason: 'DUPLICATE' })]);
    await own('vendors').where({ vendor_name: 'Late vendor' }).update({ vendor_name: 'Our late vendor' });
    expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
    expect((await own('vendors').orderBy('vendor_name')).map(row => [row.vendor_name, row.phone])).toEqual(expect.arrayContaining([
      ['Distributor', 'theirs'], ['Late vendor', 'theirs'], ['Our distributor', 'ours'], ['Our late vendor', 'made meanwhile'], ['Second source', 'theirs']]));
    expect(await own('vendors')).toHaveLength(5);
    expect((await own('service_catalog').where({ item_kind: 'product' }).orderBy('sku')).map(row => [row.service_name, row.sku])).toEqual([['Firewall', 'FW-1'], ['Our firewall', 'OURS-1']]);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('restores a source that still has the layouts of clients deleted since', async () => {
    const source = await createWorkspace('community', 'Layout MSP'), layout = randomUUID(), quoteLayout = randomUUID();
    const templateAst = JSON.stringify({ kind: 'invoice-template-ast', version: 1, layout: { id: 'root', type: 'document', children: [] } });
    await insert('invoice_templates', source.tenant, { template_id: layout, name: 'Our invoice', version: 1, templateAst });
    await insert('quote_document_templates', source.tenant, { template_id: quoteLayout, name: 'Our quote', version: 1, templateAst });
    const kept = await only('clients', source.tenant);
    for (const scope_id of [kept.client_id, randomUUID()]) {
      await insert('invoice_template_assignments', source.tenant, { scope_type: 'company', scope_id, template_source: 'custom', invoice_template_id: layout });
      await insert('quote_document_template_assignments', source.tenant, { scope_type: 'company', scope_id, template_source: 'custom', quote_document_template_id: quoteLayout });
    }
    const { bytes } = await exportPackage(source);

    const target = await createWorkspace('community', 'Layout MSP, new');
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');
    for (const table of ['invoice_template_assignments', 'quote_document_template_assignments']) {
      const assigned = await rows(table, target.tenant, { scope_type: 'company' });
      expect(assigned, table).toHaveLength(1);
      expect(await only('clients', target.tenant, { client_id: assigned[0].scope_id }), table).toBeDefined();
    }
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('refuses a workspace that already moved stock, by the names of what it holds', async () => {
    const target = await createWorkspace('community', 'Busy MSP');
    await insert('vendors', target.tenant, { vendor_id: target.admin, vendor_name: 'Distributor' });
    await insert('purchase_orders', target.tenant, { po_number: 'PO-7', vendor_id: target.admin, status: 'draft' });
    await insert('vendor_bills', target.tenant, { bill_number: 'B-7', vendor_id: target.admin });
    expect(await findOwnWork(db, target.tenant)).toEqual([{ area: 'purchase_orders', count: 1, names: ['PO-7'] }, { area: 'supplier_bills', count: 1, names: ['B-7'] }]);
  });
});

/** The background check and staging of a started import, up to the apply it queues. */
describe('the contracts, discounts and tax rules of a tenant admin', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  it('counts them before the export starts, and counts a tenant that has none', async () => {
    const plain = await createWorkspace('community', 'Plain MSP'), source = await createWorkspace('community', 'Care MSP');
    await insert('clients', plain.tenant, { client_id: randomUUID(), client_name: 'Only client', default_currency_code: 'USD' });
    await seedContractPricing(db, { tenant: source.tenant, user: source.admin });
    const estimated = async (workspace: Workspace) => {
      signIn(workspace);
      const { entities, fitsWithFiles } = await estimateTenantExport();
      return { fitsWithFiles, counts: Object.fromEntries(entities.map(item => [item.entity, item.count])) };
    };

    // The dialog enables its start button only with an estimate, and with one that fits.
    const none = await estimated(plain);
    expect(none.fitsWithFiles).toBe(true);
    expect(none.counts.organizations).toBe((await rows('clients', plain.tenant)).length);
    expect(AMP_29_TABLES.filter(entity => none.counts[entity])).toEqual([]);

    const { record } = await exportPackage(source), all = await estimated(source);
    expect(all.fitsWithFiles).toBe(true);
    for (const entity of AMP_29_TABLES) {
      expect(all.counts[entity], entity).toBeGreaterThan(0);
      expect(all.counts[entity], entity).toBe(record.rowCounts[entity]);
    }
  });

  it('restores them beside what was set up here, and doubles no tax rule', async () => {
    const source = await createWorkspace('community', 'Care MSP');
    const id = await seedContractPricing(db, { tenant: source.tenant, user: source.admin });
    const { record, bytes } = await exportPackage(source);
    expect(exportRestoreVerdict(record).reasons.filter(reason => reason.category === 'money')).toEqual([]);

    // Setting up: a discount of the same name, and the same tax rate with one rule the source has and one of its own.
    const target = await createWorkspace('community', 'Care MSP, new'), own = (table: string) => ownRows(tenantDb(db, target.tenant), table) as any;
    const here = new Proxy({} as Record<string, string>, { get: (known, key: string) => known[key] ??= randomUUID() });
    const put = (table: string, row: Record<string, unknown>) => insert(table, target.tenant, row);
    await put('discounts', { discount_id: here.discount, discount_name: 'loyalty', discount_type: 'percentage', value: 3, start_date: '2026-06-01T00:00:00Z' });
    const { region_code } = await only('tax_rates', source.tenant, { tax_rate_id: id.rate });
    await put('tax_regions', { region_code, region_name: 'Typed here' });
    await put('tax_rates', { tax_rate_id: here.rate, region_code, tax_percentage: 8, start_date: '2026-02-01' });
    await put('tax_components', { tax_component_id: here.cityTax, tax_rate_id: here.rate, name: 'City', rate: 2, sequence: 1 });
    await db('composite_tax_mappings').insert({ composite_tax_id: here.rate, tax_component_id: here.cityTax, sequence: 1 });
    await db('tax_holidays').insert({ tax_holiday_id: here.holiday, tax_rate_id: here.rate, start_date: '2026-08-01', end_date: '2026-08-07', description: 'Back to school' });
    await db('tax_rate_thresholds').insert({ tax_rate_threshold_id: here.threshold, tax_rate_id: here.rate, min_amount: 0, max_amount: 100000, rate: 6 });
    await db('tax_rate_thresholds').insert({ tax_rate_threshold_id: here.ownThreshold, tax_rate_id: here.rate, min_amount: 500000, rate: 9 });

    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    expect(review!.gaps.filter(gap => gap.category === 'money')).toEqual([]);
    expect(review!.duplicates.find(entry => entry.area === 'discounts')).toEqual({ area: 'discounts', count: 1, names: ['Loyalty'] });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');

    const { report } = (await getTenantImport(migrationJobId))!;
    expect(report!.contractUsage).toEqual({ buckets: { used: '236.25', overage: '40.75', rolledOver: '30.5', periodsOffHistory: 0 },
      prepaid: { purchased: '900', remaining: '340', scheduled: 1 }, usage: { recorded: '140', billed: '100' }, discounts: 4 });
    expect(report!.kept).toEqual(expect.arrayContaining([{ area: 'discounts', count: 1, names: ['loyalty'] }]));

    // Both discounts of that name, each with its own percentage; the contract line has the source's.
    expect((await own('discounts').whereRaw("lower(discount_name) = 'loyalty'").orderBy('value')).map((row: any) => row.value)).toEqual(['3.0000', '7.1234']);
    expect(await own('contract_line_discounts')).toEqual([expect.not.objectContaining({ discount_id: here.discount })]);
    // One rate, with every rule once.
    expect(await own('tax_rates').where({ region_code, tax_percentage: 8 })).toEqual([expect.objectContaining({ tax_rate_id: here.rate })]);
    expect(await own('tax_holidays')).toEqual([expect.objectContaining({ tax_holiday_id: here.holiday, tax_rate_id: here.rate })]);
    expect((await own('tax_rate_thresholds').orderBy('min_amount')).map((row: any) => [row.tax_rate_id, row.min_amount, row.max_amount, row.rate]))
      .toEqual([[here.rate, '0', '100000', '6'], [here.rate, '100001', null, '8'], [here.rate, '500000', null, '9']]);
    const state = await only('tax_components', target.tenant, { name: 'State' });
    expect(await own('tax_components').where({ name: 'City' })).toHaveLength(1);
    expect((await own('composite_tax_mappings').orderBy('sequence')).map((row: any) => [row.composite_tax_id, row.tax_component_id, row.sequence]))
      .toEqual([[here.rate, state.tax_component_id, 1], [here.rate, here.cityTax, 2]]);

    // Held or released, nothing is issued, billed or sent because of what arrived.
    const issued = async () => ({ blocks: (await own('hour_blocks')).length, invoices: (await own('invoices')).length, due: (await own('contract_line_block_issuances').where({ status: 'scheduled' })).length });
    expect(await issued()).toEqual({ blocks: 3, invoices: 1, due: 1 });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect(await issued()).toEqual({ blocks: 3, invoices: 1, due: 1 });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('keeps the balance of a contract block from a package that does not say which purchase brought it', async () => {
    const source = await createWorkspace('community', 'Care MSP');
    const id = await seedContractPricing(db, { tenant: source.tenant, user: source.admin });
    const older = await rewritten((await exportPackage(source)).bytes, (records, manifest) => {
      manifest.format_version = '2.8.0';
      for (const table of [...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES]) delete records[table];
      for (const [table, columns] of [...Object.entries(AMP_29_COLUMNS), ...Object.entries(AMP_210_COLUMNS), ...Object.entries(AMP_211_COLUMNS), ...Object.entries(AMP_212_COLUMNS)]) for (const row of records[table] ?? []) for (const column of columns!) delete row[column];
      // As that version declared them.
      records.exclusions.push({ package_record_id: statedId({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'contract_pricing' }, 1), reason: 'deferred', detail: 'Contract buckets, block schedules and unit pricing: this format does not carry these records, which prevents a complete transfer.' },
        { package_record_id: statedId({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'hour_blocks', fields: 'prepaid_origin' }, 2), reason: 'deferred', detail: 'hour_blocks: the billing records travel without where a prepaid block came from.' });
    });
    const target = await createWorkspace('community', 'Care MSP, new');
    const migrationJobId = await uploadPackage(target, older);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    expect(review!.gaps.filter(gap => gap.category === 'money').map(gap => gap.entity).sort()).toEqual(['contract_pricing', 'hour_blocks']);
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');

    const block = await only('hour_blocks', target.tenant, { source_type: 'contract' });
    expect(block).toMatchObject({ total_minutes: 600, remaining_minutes: 100, status: 'active' });
    // The database takes no contract block without its purchase, so one stands in, already done.
    expect(await rows('contract_line_block_issuances', target.tenant)).toEqual([expect.objectContaining({ issuance_id: block.issuance_id, block_id: block.block_id, status: 'invoiced', block_minutes: 600, block_price: '90000', invoice_id: block.source_invoice_id })]);
    expect((await getTenantImport(migrationJobId))!.report!.contractUsage).toMatchObject({ prepaid: { remaining: '340', scheduled: 0 }, buckets: { used: '0' } });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect(id.contractBlock).not.toBe(block.block_id);
  });
});

describe('contract templates and presets', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  it('restores them beside a template and a preset of the same name, and lists those', async () => {
    const source = await createWorkspace('community', 'Clinic MSP');
    await seedContractTemplates(db, { tenant: source.tenant, user: source.admin });
    const { record, bytes } = await exportPackage(source);
    expect(exportRestoreVerdict(record).reasons.filter(reason => reason.category === 'money')).toEqual([]);

    const target = await createWorkspace('community', 'Clinic MSP, new'), here = { template: randomUUID(), preset: randomUUID() };
    await insert('contract_templates', target.tenant, { template_id: here.template, template_name: 'complete care', template_status: 'draft', currency_code: 'USD' });
    await insert('contract_line_presets', target.tenant, { preset_id: here.preset, preset_name: 'Support hours', contract_line_type: 'Hourly', hourly_rate: 1 });

    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    expect(review!.duplicates).toEqual(expect.arrayContaining([{ area: 'contract_templates', count: 1, names: ['Complete care'] }, { area: 'contract_line_presets', count: 1, names: ['Support hours'] }]));
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');

    const { report } = (await getTenantImport(migrationJobId))!;
    expect(report!.contractTemplates).toEqual({ templates: { published: 1, draft: 1, archived: 1 }, presets: 2, contracts: 1, incompleteCurrencies: 0, brokenDiscounts: 0 });
    expect(report!.kept).toEqual(expect.arrayContaining([{ area: 'contract_templates', count: 1, names: ['complete care'] }, { area: 'contract_line_presets', count: 1, names: ['Support hours'] }]));
    // Two of that name, neither changed by the other, and the contract is made from the source's.
    const named = await rows('contract_templates', target.tenant).whereRaw("lower(template_name) = 'complete care'").orderBy('template_status');
    expect(named.map(row => [row.template_id === here.template, row.template_status])).toEqual([[true, 'draft'], [false, 'published']]);
    expect(await rows('contract_template_lines', target.tenant, { template_id: here.template })).toEqual([]);
    expect(await only('client_contracts', target.tenant)).toMatchObject({ template_contract_id: named[1].template_id });
    expect((await rows('contract_line_presets', target.tenant, { preset_name: 'Support hours' })).map(row => row.hourly_rate).sort()).toEqual(['1.00', '9000.00']);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  });
});

describe('marketplace pricing', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  it('imports everything else where the edition has no marketplace, and names those records', async () => {
    const source = await createWorkspace('enterprise', 'Reseller MSP');
    await insert('clients', source.tenant, { client_id: randomUUID(), client_name: 'Harbor Dental', default_currency_code: 'USD' });
    const policy = randomUUID();
    const bytes = await rewritten((await exportPackage(source)).bytes, records => {
      const now = '2026-12-01T00:00:00.000Z', row = (id: string) => ({ ...identity(id), created_at: now, updated_at: now });
      records.marketplace_pricing_policies = [{ ...row(policy), key: 'standard-margin', name: 'Standard margin', state: 'active', metadata: '{}' }];
      records.marketplace_pricing_policy_versions = [{ ...row(randomUUID()), policy_package_record_id: policy, version_number: 1, pricing_mode: 'markup', rate: '0.500000', repricing_timing: 'renewal_only', auto_apply: 0, effective_start: now, metadata: '{}' }];
    });
    const target = await createWorkspace('community', 'Reseller MSP, new');
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
    // The lane may run on the Enterprise schema as well, and there they arrive.
    const provisioned = await db.schema.hasTable('marketplace_pricing_policies');
    expect(review!.gaps.filter(gap => gap.code === 'DOMAIN_NOT_PROVISIONED').map(gap => [gap.entity, gap.count])).toEqual(provisioned ? [] : [['marketplace_pricing_policies', 1], ['marketplace_pricing_policy_versions', 1]]);
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect(await failedOutcomes(target)).toEqual([]);
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error).toBe('completed');
    expect(await rows('clients', target.tenant, { client_name: 'Harbor Dental' })).toHaveLength(1);
    const { report } = (await getTenantImport(migrationJobId))!;
    expect(report!.gaps).toEqual(review!.gaps);
    if (provisioned) expect(report!.marketplacePricing).toMatchObject({ policies: { active: 1 } });
    else expect(report).not.toHaveProperty('marketplacePricing');
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });
});

async function prepareOnly(): Promise<void> {
  const { data } = scheduled.shift()!;
  await handleMigrationPrepareJob(randomUUID(), data as any);
  expect(scheduled.map(job => job.name)).toEqual(['migration_apply']);
}

/** Makes the database refuse the next rows of a table while `run` is under way. */
async function breakAfter(tenant: string, table: string, allowed: number, run: () => Promise<void>): Promise<void> {
  const name = `break_${tenant.slice(0, 8)}`;
  await db.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.tenant = '${tenant}' AND (SELECT count(*) FROM ${table} WHERE tenant = '${tenant}') >= ${allowed} THEN RAISE EXCEPTION 'worker lost'; END IF;
    RETURN NEW; END $$`);
  await db.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try { await run(); } finally {
    await db.raw(`DROP TRIGGER ${name} ON ${table}`);
    await db.raw(`DROP FUNCTION ${name}()`);
  }
}

/** The same package, changed by hand after the export and sealed again: valid as a container, hostile inside. */
async function rewritten(bytes: Buffer, change: (records: Record<string, Array<Record<string, any>>>, manifest: Record<string, any>) => void): Promise<Buffer> {
  const from = join(directory, `${randomUUID()}.amp`), to = join(directory, `${randomUUID()}.amp`);
  await writeFile(from, bytes);
  const reader = new AmpSqliteReader(from);
  try {
    const records = Object.fromEntries(reader.tableNames().filter(table => table !== 'amp_manifest').map(table => [table, reader.allRows(table as AmpTable).map(row => ({ ...row }))]));
    const manifest = { ...reader.manifestRows()[0], package_id: randomUUID() } as Record<string, any>;
    change(records, manifest);
    new AmpPackageBuilder(to).write(manifest as any, records as any,
      reader.attachmentDigests().map(sha256 => ({ sha256, size: reader.attachmentSize(sha256)!, filePath: reader.attachmentPath(sha256)! })));
  } finally { reader.close(); }
  return readFile(to);
}
const identity = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:elsewhere' });

describe('files of named ticket conversations', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  const FILE_NAME = 'vendor-quote.txt', SECRET = Buffer.from('bytes only the conversation may see\u0000');
  const sha256 = createHash('sha256').update(SECRET).digest('hex');

  /** A named conversation on the source's ticket, holding one published file. */
  async function publishedFile(source: Workspace) {
    const ticket = await only('tickets', source.tenant, { title: 'Transferred request' });
    const [conversationId, fileId, operationId, threadId, commentId] = Array.from({ length: 5 }, () => randomUUID());
    const path = `conversations/${source.tenant}/${fileId}`, now = new Date();
    const put = (table: string, row: Record<string, unknown>) => insert(table, source.tenant, row);
    const owner = { owner_type: 'conversation', owner_id: conversationId, actor_user_id: source.admin };
    await put('conversations', { conversation_id: conversationId, owner_type: 'ticket', owner_id: ticket.ticket_id, name: 'Vendor',
      kind: 'internal', audience: 'organization_private', created_by: source.admin, creation_operation_id: randomUUID() });
    await put('comment_threads', { thread_id: threadId, root_comment_id: commentId, ticket_id: ticket.ticket_id, conversation_id: conversationId,
      is_internal: true, created_by: source.admin });
    await put('comments', { comment_id: commentId, ticket_id: ticket.ticket_id, thread_id: threadId, user_id: source.admin,
      note: 'Named message', is_internal: true, is_resolution: false });
    await put('conversation_message_publications', { operation_id: operationId, conversation_id: conversationId, owner_type: 'ticket',
      owner_id: ticket.ticket_id, author_id: source.admin, comment_id: commentId, thread_id: threadId, request_hash: 'a'.repeat(64), created_at: now });
    await put('conversation_file_publications', { operation_id: operationId, ...owner, request_hash: 'b'.repeat(64), status: 'published',
      prepared_at: now, published_at: now, last_activity_at: now, manifest: JSON.stringify([{ fileId }]) });
    await storage.upload(Readable.from([SECRET]) as any, path, { mime_type: 'text/plain' } as any);
    await put('conversation_files', { file_id: fileId, ...owner, file_name: FILE_NAME, mime_type: 'text/plain', file_size: SECRET.length,
      content_hash: sha256, request_hash: 'c'.repeat(64), storage_path: path, status: 'ready', ready_at: now, publication_operation_id: operationId });
    return { fileId, conversationId };
  }

  it('travel in the export and are held back by the import, which restores everything else', async () => {
    const source = await createWorkspace('enterprise', 'Conversation MSP');
    await fillSource(source, `kim-${randomUUID()}@example.test`, { gaps: false });
    const { fileId } = await publishedFile(source);
    const { record, bytes } = await exportPackage(source);

    const exported = join(directory, `${randomUUID()}.amp`);
    await writeFile(exported, bytes);
    const reader = new AmpSqliteReader(exported);
    try {
      expect(reader.manifestRows()[0].format_version).toBe('2.14.0');
      expect(reader.allRows('protected_files')).toEqual([expect.objectContaining({ file_id: fileId, file_name: FILE_NAME, sha256, size: SECRET.length })]);
      expect(await readFile(reader.attachmentPath(sha256)!)).toEqual(SECRET);
    } finally { reader.close(); }
    expect(exportRestoreVerdict(record).reasons).toContainEqual(expect.objectContaining({ code: 'PROTECTED_FILES_HELD_BACK', category: 'files', count: 1 }));

    const target = await createWorkspace('enterprise', 'Arriving MSP');
    await finishTicketing(target, 'Support');
    const migrationJobId = await uploadPackage(target, bytes);
    const held = expect.objectContaining({ code: 'PROTECTED_FILES_HELD_BACK', count: 1, names: [FILE_NAME] });
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify(review!.blockers)).toBe('ready');
    expect(review!.gaps).toContainEqual(held);
    // Held back, so not also listed as something that arrives.
    expect(review!.counts).toHaveProperty('tickets');
    expect(review!.counts).not.toHaveProperty('protected_files');
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, job.error ?? String(lastApplyError)).toBe('completed');
    const { report } = (await getTenantImport(migrationJobId))!;
    expect(report!.gaps).toContainEqual(held);
    expect(report!.counts).not.toHaveProperty('protected_files');
    expect(await failedOutcomes(target)).toEqual([]);

    // Nothing here names, stores or can serve the file.
    for (const table of ['conversations', 'conversation_files', 'conversation_file_publications', 'conversation_message_publications', 'ticket_comment_attachments']) {
      expect(await rows(table, target.tenant), table).toEqual([]);
    }
    expect(await rows('external_files', target.tenant, { original_name: FILE_NAME })).toEqual([]);
    expect(await rows('external_files', target.tenant, { file_size: SECRET.length })).toEqual([]);
    expect(await rows('documents', target.tenant, { document_name: FILE_NAME })).toEqual([]);
    expect(await rows('migration_staged_attachments', target.tenant, { sha256 })).toEqual([]);
    expect(await rows('comments', target.tenant, { note: 'Named message' })).toEqual([]);
    // The ordinary files of the same package arrived, each with its document.
    const ordinary = await rows('external_files', source.tenant).whereIn('file_id', (await rows('documents', source.tenant).whereNotNull('file_id')).map(row => row.file_id));
    expect(ordinary.length).toBeGreaterThan(0);
    const restored = (await rows('documents', target.tenant).whereNotNull('file_id')).map(row => row.document_name);
    expect(restored).toEqual(expect.arrayContaining((await rows('documents', source.tenant).whereNotNull('file_id')
      .whereIn('file_id', ordinary.map(row => row.file_id))).map(row => row.document_name)));
  });
});

describe('what a tenant admin cannot import, and who cannot', { timeout: WHOLE_IMPORT_TIMEOUT_MS }, () => {
  let source: Workspace, bytes: Buffer;
  beforeAll(async () => {
    source = await createWorkspace('community', 'Source MSP');
    await fillSource(source, `kim-${randomUUID()}@example.test`, { gaps: false });
    bytes = (await exportPackage(source)).bytes;
  });
  const freshTarget = async () => {
    const target = await createWorkspace('community', `Target ${randomUUID().slice(0, 8)}`);
    await finishTicketing(target, 'Support');
    return target;
  };
  const ownTicket = async (target: Workspace, title: string) => {
    const board = await only('boards', target.tenant);
    await insert('tickets', target.tenant, { ticket_id: randomUUID(), ticket_number: `T-${title}`, title, board_id: board.board_id, client_id: (await only('clients', target.tenant)).client_id,
      status_id: (await only('statuses', target.tenant, { board_id: board.board_id })).status_id, entered_by: target.admin });
  };

  it('names the work a tenant already holds, and imports once it is gone', async () => {
    const target = await freshTarget();
    await ownTicket(target, 'My first ticket');
    const migrationJobId = await uploadPackage(target, bytes);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review).toMatchObject({ state: 'not_fresh', blockers: [], found: [{ area: 'tickets', count: 1, names: ['My first ticket'] }] });
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'transfer_review' });
    expect(await start(migrationJobId)).toEqual({ ok: false, code: 'CHANGED' });

    await rows('tickets', target.tenant).delete();
    // Two tables of one kind are one line on the screen.
    const vendor = randomUUID();
    await insert('vendors', target.tenant, { vendor_id: vendor, vendor_name: 'Supplier' });
    await insert('purchase_orders', target.tenant, { po_id: randomUUID(), po_number: 'PO-1', vendor_id: vendor, status: 'draft' });
    await insert('vendor_bills', target.tenant, { bill_id: randomUUID(), bill_number: 'BILL-1', vendor_id: vendor });
    expect(await recheckTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await getTenantImport(migrationJobId))!.review!.found).toEqual([{ area: 'purchase_orders', count: 1, names: ['PO-1'] }, { area: 'supplier_bills', count: 1, names: ['BILL-1'] }]);
    for (const table of ['vendor_bills', 'purchase_orders', 'vendors']) await rows(table, target.tenant).delete();
    expect(await recheckTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await getTenantImport(migrationJobId))!.review!.state).toBe('ready');

    // Work that appears after the review is found when the import is started, and again before its first write.
    await ownTicket(target, 'Made in between');
    expect(await start(migrationJobId)).toEqual({ ok: false, code: 'NOT_FRESH' });
    expect((await getTenantImport(migrationJobId))!.review!.found).toEqual([{ area: 'tickets', count: 1, names: ['Made in between'] }]);
    await rows('tickets', target.tenant).delete();
    await recheckTenantImport(migrationJobId);
    await work();
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await ownTicket(target, 'Made while staging');
    await work();
    expect((await getTenantImport(migrationJobId))!).toMatchObject({ started: null, held: false, review: { state: 'not_fresh', found: [{ names: ['Made while staging'] }] } });
    expect(await only('tenants', target.tenant)).toMatchObject({ suspended_at: null });
    expect(await rows('invoices', target.tenant)).toHaveLength(0);
  });

  it('says that the tenant is on hold when a second reviewed package is started, and lets it be checked again', async () => {
    const target = await freshTarget();
    const first = await uploadPackage(target, bytes), second = await uploadPackage(target, bytes), queued = await uploadPackage(target, bytes);
    const unread = await uploadPackage(target, bytes);
    const stageOf = async (id: string) => (await tenantImportStages(db, target.tenant, [await jobOf(target, id)])).get(id);
    const onHold = { started: null, held: false, review: { state: 'blocked', blockers: [{ code: 'TENANT_SUSPENDED' }], found: [] } };
    expect([await stageOf(first), await stageOf(second), await stageOf(queued)]).toEqual(['review', 'review', 'review']);

    // The hold begins between the start and the last check before the first write.
    expect(await start(second)).toEqual({ ok: true });
    const planned = vi.spyOn(MigrationPlanner.prototype, 'preflight').mockImplementationOnce(async () => {
      await rows('tenants', target.tenant).update({ suspended_at: new Date(), suspended_reason: 'amp_tenant_import' });
      return { state: 'ready', plan: [], preflightedAt: '', issues: [] };
    });
    try { await work(); } finally { planned.mockRestore(); }
    expect([await stageOf(second), await getTenantImport(second)]).toEqual(['blocked', expect.objectContaining({ started: null, review: expect.objectContaining(onHold.review) })]);
    expect(await recheckTenantImport(second)).toEqual({ ok: false, code: 'ON_HOLD' });
    expect(await stageOf(second)).toBe('blocked');
    await rows('tenants', target.tenant).update({ suspended_at: null, suspended_reason: null });
    expect(await recheckTenantImport(second)).toEqual({ ok: true });
    await work();
    expect(await stageOf(second)).toBe('review');

    // One is started and one is not even read when the hold begins; the other is started during it.
    await rows('migration_jobs', target.tenant, { migration_job_id: unread }).update({ state: 'uploaded', entity_type: null });
    expect(await start(first)).toEqual({ ok: true });
    expect(await start(queued)).toEqual({ ok: true });
    await work();
    expect(await jobOf(target, unread)).toMatchObject({ state: 'failed', failure_code: 'preparation_abandoned' });
    expect((await jobOf(target, first)).state).toBe('completed');
    expect(await start(second)).toEqual({ ok: false, code: 'ON_HOLD' });
    for (const id of [second, queued]) {
      expect(await stageOf(id)).toBe('blocked');
      expect(await getTenantImport(id)).toMatchObject(onHold);
      expect(await rows('migration_identity_mappings', target.tenant, { migration_job_id: id })).toHaveLength(0);
    }

    // Once the first import is confirmed, the tenant holds this source already.
    expect(await recheckTenantImport(second)).toEqual({ ok: false, code: 'ON_HOLD' });
    expect(await confirmTenantImport(first)).toEqual({ ok: true });
    expect(await recheckTenantImport(second)).toEqual({ ok: true });
    await work();
    expect(await stageOf(second)).toBe('blocked');
    expect((await getTenantImport(second))!.review).toMatchObject({ blockers: [{ code: 'SOURCE_ALREADY_IMPORTED' }], found: [] });
  });

  it('refuses a second export of a source before the tenant is held, even when nothing of the first is left', async () => {
    const small = await createWorkspace('community', 'Small source'), target = await freshTarget();
    await finishTicketing(small, 'Support');
    await insert('clients', small.tenant, { client_id: randomUUID(), client_name: 'First client', default_currency_code: 'USD' });
    const first = await uploadPackage(target, (await exportPackage(small)).bytes);
    expect(await start(first)).toEqual({ ok: true });
    await work();
    expect(await confirmTenantImport(first)).toEqual({ ok: true });

    await insert('clients', small.tenant, { client_id: randomUUID(), client_name: 'Added later', default_currency_code: 'USD' });
    const again = (await exportPackage(small)).bytes;
    const second = await uploadPackage(target, again);
    const refused = { started: null, held: false, review: { state: 'blocked', blockers: [{ code: 'SOURCE_ALREADY_IMPORTED' }], found: [] } };
    const expectRefused = async (id: string) => {
      expect((await getTenantImport(id))!).toMatchObject(refused);
      expect(await jobOf(target, id)).toMatchObject({ state: 'blocked', target_policies: {} });
      expect(await only('tenants', target.tenant)).toMatchObject({ suspended_at: null, suspended_reason: null });
    };
    await expectRefused(second);
    expect(await start(second)).toEqual({ ok: false, code: 'CHANGED' });
    // Deleting what arrived does not make the ledger forget it.
    await rows('clients', target.tenant, { client_name: 'First client' }).delete();
    expect(await recheckTenantImport(second)).toEqual({ ok: true });
    await work();
    await expectRefused(second);
    // Another new tenant takes the same package.
    const other = await uploadPackage(await freshTarget(), again);
    expect((await getTenantImport(other))!.review!.state).toBe('ready');
  });

  it('finds records of the same source that arrive between the start and the hold, and frees another import that was queued', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, bytes);
    const namespace = `alga:${source.tenant}`;
    const partial = { migration_job_id: randomUUID(), owner_user_id: target.admin, source_file_name: 'partial.amp', state: 'applying' };
    const expectRefused = async (during: () => Promise<unknown>) => {
      expect(await start(migrationJobId)).toEqual({ ok: true });
      const planned = vi.spyOn(MigrationPlanner.prototype, 'preflight').mockImplementationOnce(async () => {
        await during();
        return { state: 'ready', plan: [], preflightedAt: '', issues: [] };
      });
      try { await work(); } finally { planned.mockRestore(); }
      expect((await getTenantImport(migrationJobId))!).toMatchObject({ started: null, held: false, review: { state: 'blocked', blockers: [{ code: 'SOURCE_ALREADY_IMPORTED' }] } });
      expect(await only('tenants', target.tenant)).toMatchObject({ suspended_at: null });
    };
    const recheck = async () => {
      expect(await recheckTenantImport(migrationJobId)).toEqual({ ok: true });
      await work();
      expect((await getTenantImport(migrationJobId))!.review!.state).toBe('ready');
    };
    // A partial import of the source is writing, and has nothing in the ledger yet.
    await expectRefused(async () => {
      await insert('migration_jobs', target.tenant, partial);
      await insert('migration_staged_records', target.tenant, { migration_job_id: partial.migration_job_id, entity_type: 'organizations', namespace, package_record_id: 'one', source_record_id: 'one', payload: '{}' });
    });
    await rows('migration_staged_records', target.tenant, { migration_job_id: partial.migration_job_id }).delete();
    await recheck();
    await expectRefused(() => insert('migration_identity_mappings', target.tenant, { namespace, entity_type: 'organizations', source_record_id: 'one', target_entity_type: 'clients', target_entity_id: randomUUID(), migration_job_id: partial.migration_job_id }));
    await rows('migration_identity_mappings', target.tenant).delete();
    await recheck();

    // Another source does not stand in the way. Its turn would be skipped during the hold, so it waits to be run again.
    const cancelled = { ...partial, migration_job_id: randomUUID() };
    for (const [job, more] of [[partial, { cancel_requested_at: null }], [cancelled, { cancel_requested_at: new Date() }]] as const) {
      if (job === cancelled) await insert('migration_jobs', target.tenant, cancelled);
      await rows('migration_jobs', target.tenant, { migration_job_id: job.migration_job_id }).update({ state: 'queued', job_id: randomUUID(), queued_at: new Date(), ...more });
    }
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
    expect(await jobOf(target, partial.migration_job_id)).toMatchObject({ state: 'ready', job_id: null, queued_at: null });
    expect(await jobOf(target, cancelled.migration_job_id)).toMatchObject({ state: 'cancelled' });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('runs no other prepared import or price book until the full import is confirmed, and both afterwards', async () => {
    const target = await freshTarget();
    const flags = vi.spyOn(featureFlags, 'isEnabled').mockResolvedValue(true);
    try {
      const partial = { migration_job_id: randomUUID(), owner_user_id: target.admin, source_file_name: 'partial.amp', state: 'ready' };
      await insert('migration_jobs', target.tenant, partial);
      const migrationJobId = await uploadPackage(target, bytes);
      expect(await start(migrationJobId)).toEqual({ ok: true });
      await work();
      expect((await jobOf(target, migrationJobId)).state).toBe('completed');

      // A price book makes a tenant not fresh and is refused in a held one, so only one uploaded while the hold is being saved gets here.
      const holdTenant = (held: boolean) => rows('tenants', target.tenant).update({ suspended_at: held ? new Date() : null, suspended_reason: held ? 'amp_tenant_import' : null });
      await holdTenant(false);
      const csv = 'Type,SKU,Name,Price\nproduct,BESIDE,Beside the import,5.00\n';
      const uploaded = await (await priceBookUpload(new Request('http://localhost/api/migrations/price-books', { method: 'POST', body: csv, headers: {
        'x-amp-file-name': 'prices.csv', 'x-amp-file-size': String(Buffer.byteLength(csv)), 'x-amp-import-profile': 'price_book',
        'x-amp-price-book-name': 'Beside', 'x-amp-price-book-effective-date': '2099-01-01', 'x-amp-job-currency': 'USD' } }))).json();
      const book = uploaded.migrationJobId;
      expect(book, JSON.stringify(uploaded)).toEqual(expect.any(String));
      const [type] = await db('service_types').insert({ tenant: target.tenant, name: 'Hardware', is_active: true }).returning('id');
      await db('default_billing_settings').insert({ tenant: target.tenant, default_currency_code: 'USD' }).onConflict('tenant').merge(['default_currency_code']);
      expect(await updatePriceBookJobConfiguration(book, { products: { serviceTypeId: type.id } })).toEqual({ success: true });
      const reviewed = async () => {
        const preview = await previewPriceBookImport(book);
        if ('error' in preview) throw new Error(preview.error);
        expect(preview.state, JSON.stringify(preview.issues)).toBe('ready');
        return preview.previewFingerprint;
      };
      await reviewed();
      await holdTenant(true);

      const refused = { error: 'TENANT_IMPORT_ACTIVE' };
      const waiting = async () => {
        expect(scheduled).toEqual([]);
        for (const id of [partial.migration_job_id, book]) expect(await jobOf(target, id)).toMatchObject({ state: 'ready', job_id: null, queued_at: null });
      };
      expect(await executeMigrationJob(partial.migration_job_id)).toEqual(refused);
      expect(await applyPriceBookImport(book, await reviewed())).toEqual(refused);
      await waiting();
      // A failed import keeps its result: a refused retry is no retry.
      await rows('migration_jobs', target.tenant, { migration_job_id: partial.migration_job_id }).update({ state: 'failed', error: 'earlier' });
      expect(await executeMigrationJob(partial.migration_job_id)).toEqual(refused);
      expect(await jobOf(target, partial.migration_job_id)).toMatchObject({ state: 'failed', error: 'earlier' });
      await rows('migration_jobs', target.tenant, { migration_job_id: partial.migration_job_id }).update({ state: 'ready', error: null });
      expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });

      // A hold that is being written when the run is asked for: the run waits for it, and is refused.
      const hold = await db.transaction();
      try {
        await hold('tenants').where({ tenant: target.tenant }).update({ suspended_at: new Date(), suspended_reason: 'amp_tenant_import' });
        const run = executeMigrationJob(partial.migration_job_id);
        expect(await Promise.race([run, new Promise(done => { setTimeout(() => done('waiting'), 1000); })])).toBe('waiting');
        await hold.commit();
        expect(await run).toEqual(refused);
      } finally { if (!hold.isCompleted()) await hold.rollback(); }
      await waiting();
      await holdTenant(false);

      expect(await executeMigrationJob(partial.migration_job_id)).toEqual({ jobId: expect.any(String) });
      expect(await applyPriceBookImport(book, await reviewed())).toEqual({ jobId: expect.any(String) });
      await work();
      expect((await jobOf(target, book)).state).toBe('completed');
      expect((await jobOf(target, partial.migration_job_id)).state).not.toBe('queued');
    } finally { flags.mockRestore(); }
  });

  it('starts no pull, Snipe-IT import or export during the hold, ends the ones that waited, and starts them afterwards', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, bytes);
    const feeds = requirePuller('mspmanager-odata').feeds.map(({ feed, fileName }) => ({ feed, fileName, state: 'waiting', selected: 1 }));
    const pull = async (state: string) => {
      const id = randomUUID();
      await insert('migration_jobs', target.tenant, { migration_job_id: id, owner_user_id: target.admin, source_file_name: 'MSP Manager', source_type: 'mspmanager-odata', source_origin: 'pull',
        source_connection_id: randomUUID(), state, pull_options: JSON.stringify({ since: null, excludeBoards: [], excludeRecordTypes: [] }), pull_progress: JSON.stringify({ phase: state, feeds }) });
      return id;
    };
    const connecting = await pull('connecting'), pulling = await pull('pulling'), handingOver = await pull('pulling'), reviewed = await pull('pull_review');
    const waitingExport = await startTenantExport({ formats: ['csv'], includeFiles: false });
    if (!('exportJobId' in waitingExport)) throw new Error(waitingExport.error);
    scheduled.length = 0;

    // One pull hands its files over to preparation at the moment the hold is saved.
    const handOver = await db.transaction();
    try {
      await handOver('migration_jobs').where({ tenant: target.tenant, migration_job_id: handingOver }).update({ state: 'uploaded' });
      expect(await start(migrationJobId)).toEqual({ ok: true });
      const imported = work();
      expect(await Promise.race([imported, new Promise(done => { setTimeout(() => done('waiting'), 5000); })])).toBe('waiting');
      await handOver.commit();
      await imported;
    } finally { if (!handOver.isCompleted()) await handOver.rollback(); }
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
    for (const id of [connecting, pulling]) expect(await jobOf(target, id)).toMatchObject({ state: 'failed', failure_code: 'source_pull_failed' });
    expect(await jobOf(target, handingOver)).toMatchObject({ state: 'failed', failure_code: 'preparation_abandoned' });
    expect(await only('tenant_export_jobs', target.tenant)).toMatchObject({ state: 'failed', error_code: 'TENANT_IMPORT_ACTIVE' });

    const before = await rows('migration_jobs', target.tenant).orderBy('migration_job_id');
    const active = { code: 'TENANT_IMPORT_ACTIVE' };
    await expect(retryPull(db, target.tenant, target.admin, pulling)).rejects.toMatchObject(active);
    await expect(startPull(db, target.tenant, target.admin, reviewed, undefined)).rejects.toMatchObject(active);
    await expect(recountPull(db, target.tenant, target.admin, reviewed, { since: '2026-01-01' })).rejects.toMatchObject(active);
    const read = vi.fn();
    await expect(createSnipeItApiMigrationJob(db, target.tenant, target.admin, { baseUrl: 'https://assets.example.test', apiToken: 'token', fetchImpl: read as any })).rejects.toMatchObject(active);
    expect(read).not.toHaveBeenCalled();
    expect(await startTenantExport({ formats: ['csv'], includeFiles: false })).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    expect(await rows('migration_jobs', target.tenant).orderBy('migration_job_id')).toEqual(before);
    expect(await rows('tenant_export_jobs', target.tenant)).toHaveLength(1);
    expect(scheduled).toEqual([]);

    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect((await retryPull(db, target.tenant, target.admin, pulling)).state).toBe('connecting');
    expect((await startPull(db, target.tenant, target.admin, reviewed, undefined)).state).toBe('pulling');
    expect(await startTenantExport({ formats: ['csv'], includeFiles: false })).toEqual({ exportJobId: expect.any(String) });
    expect(scheduled.map(job => job.name)).toEqual(['migration_pull', 'migration_pull', 'tenant_export']);
  });

  it('gives a restored ticket a free number when its own is taken, and keeps the folders of a record opened meanwhile', async () => {
    const target = await freshTarget();
    // One more ticket in the package holds the number that would be next.
    const migrationJobId = await uploadPackage(target, await rewritten(bytes, records => {
      const { extension_json: _extension, ...second } = records.tickets.find(ticket => ticket.source_ticket_number === 'TIC0078')!;
      records.tickets.push({ ...second, ...identity('third'), title: 'Third request', source_ticket_number: 'TIC0079' });
    }));
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await prepareOnly();
    // Somebody makes a ticket with a packaged number, and the import stops after the tickets.
    await ownTicket(target, 'Made meanwhile');
    await rows('tickets', target.tenant).update({ ticket_number: 'TIC0078' });
    await breakAfter(target.tenant, 'assets', 0, () => work());
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'failed' });
    const restored = await only('tickets', target.tenant, { title: 'Transferred request' });
    // Opening the restored ticket gives it the default folders of its kind.
    const opened = randomUUID();
    const folder = { entity_type: 'ticket', entity_id: restored.ticket_id, is_client_visible: false };
    await insert('document_folders', target.tenant, { ...folder, folder_id: opened, folder_path: '/Attachments', folder_name: 'Attachments' });
    await insert('document_folders', target.tenant, { ...folder, folder_id: randomUUID(), parent_folder_id: opened, folder_path: '/Attachments/Scans', folder_name: 'Scans' });

    expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    expect((await getTenantImport(migrationJobId))!.report!.adjustments.TICKET_RENUMBERED).toEqual(['TIC0078 → TIC0080']);
    expect((await rows('tickets', target.tenant).orderBy('ticket_number')).map(ticket => [ticket.ticket_number, ticket.title])).toEqual([
      ['TIC0077', 'Transferred request'], ['TIC0078', 'Made meanwhile'], ['TIC0079', 'Third request'], ['TIC0080', 'Second request']]);
    expect(await foldersOf(target.tenant)).toEqual([...await foldersOf(source.tenant), '/Attachments/Scans|ticket|Transferred request|false|/Attachments of the same'].sort());
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('keeps settings whose names differ only by case apart, whichever of them comes first', async () => {
    const origin = await createWorkspace('community', 'Two spellings MSP');
    await finishTicketing(origin, 'Support');
    // Records are applied in the order of their ids: the first variant precedes the setting it resembles, the second follows it.
    const early = () => `00000000${randomUUID().slice(8)}`, late = () => `ffffffff${randomUUID().slice(8)}`;
    const variant = async (table: string, key: string, id: string, column: string, spelled: string, other: string, more: Record<string, unknown> = {}) => {
      const { created_at: _created, updated_at: _updated, ...twin } = await only(table, origin.tenant, { [column]: spelled, ...more });
      await insert(table, origin.tenant, { ...twin, [key]: id, [column]: other, ...('order_number' in twin ? { order_number: Number(twin.order_number ?? 0) + 40 } : {}), ...('is_default' in twin ? { is_default: false } : {}) });
      return id;
    };
    const client = await only('clients', origin.tenant), board = await only('boards', origin.tenant);
    const priorities = { high: await variant('priorities', 'priority_id', early(), 'priority_name', 'High', 'high'), LOW: await variant('priorities', 'priority_id', late(), 'priority_name', 'Low', 'LOW') };
    const statuses = { open: await variant('statuses', 'status_id', early(), 'name', 'Open', 'open'), CLOSED: await variant('statuses', 'status_id', late(), 'name', 'Closed', 'CLOSED') };
    await variant('statuses', 'status_id', early(), 'name', 'To Do', 'TO DO', { status_type: 'project_task' });
    await insert('service_types', origin.tenant, { id: randomUUID(), name: 'Support', is_active: true });
    await variant('service_types', 'id', early(), 'name', 'Support', 'SUPPORT');
    await variant('roles', 'role_id', early(), 'role_name', 'Technician', 'technician', { msp: true });
    const spelledSo = async (table: string, key: string, column: string, spelled: string) => (await only(table, origin.tenant, { [column]: spelled }))[key];
    for (const [title, priority_id, status_id] of [['variants', priorities.high, statuses.open], ['more variants', priorities.LOW, statuses.CLOSED],
      ['originals', await spelledSo('priorities', 'priority_id', 'priority_name', 'High'), await spelledSo('statuses', 'status_id', 'name', 'Open')]]) {
      await insert('tickets', origin.tenant, { ticket_id: randomUUID(), ticket_number: `S-${title}`, title, client_id: client.client_id, board_id: board.board_id, priority_id, status_id, entered_by: origin.admin });
    }

    const target = await freshTarget();
    await insert('service_types', target.tenant, { id: randomUUID(), name: 'Support', is_active: true });
    const wizardHigh = await only('priorities', target.tenant, { priority_name: 'High' }), technician = await only('roles', target.tenant, { role_name: 'Technician', msp: true });
    const migrationJobId = await uploadPackage(target, (await exportPackage(origin)).bytes);
    // Neither spelling of the role changes what the one that is here may do.
    expect((await getTenantImport(migrationJobId))!.review).toMatchObject({ state: 'ready', blockers: [], rolesChanging: [] });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    const names = async (table: string, column: string, tenant: string, where = {}) => (await rows(table, tenant, where)).map(row => row[column]).sort();
    for (const [table, column, where] of [['priorities', 'priority_name'], ['statuses', 'name', { status_type: 'ticket' }], ['statuses', 'name', { status_type: 'project_task' }], ['service_types', 'name'], ['roles', 'role_name']] as Array<[string, string, object?]>) {
      expect(await names(table, column, target.tenant, where), table).toEqual(await names(table, column, origin.tenant, where));
    }
    const spelling = async (title: string) => {
      const ticket = await only('tickets', target.tenant, { title });
      return [(await only('priorities', target.tenant, { priority_id: ticket.priority_id })).priority_name, (await only('statuses', target.tenant, { status_id: ticket.status_id })).name];
    };
    expect([await spelling('variants'), await spelling('more variants'), await spelling('originals')]).toEqual([['high', 'open'], ['LOW', 'CLOSED'], ['High', 'Open']]);
    // The row that was here is the one spelled the same.
    expect(await only('tickets', target.tenant, { title: 'originals' })).toMatchObject({ priority_id: wizardHigh.priority_id });
    expect(await only('roles', target.tenant, { role_name: 'Technician', msp: true })).toMatchObject({ role_id: technician.role_id });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('leaves out a folder whose record is not in the package, and says so', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, await rewritten(bytes, records => {
      const photos = records.document_folders.find(folder => folder.path === '/Attachments/Photos')!;
      records.document_folders.find(folder => folder.package_record_id === photos.parent_package_record_id)!.target_id = 'tickets:gone';
    }));
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    expect((await getTenantImport(migrationJobId))!.report!.adjustments.FOLDER_LEFT_OUT).toEqual(['/Attachments']);
    expect(await foldersOf(target.tenant)).toEqual((await foldersOf(source.tenant)).filter(folder => folder !== '/Attachments|ticket|Transferred request|true|')
      .map(folder => folder.startsWith('/Attachments/Photos') ? '/Attachments/Photos|ticket|Transferred request|true|' : folder));
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('makes one folder of equal paths in a package that does not say whose they are', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, await rewritten(bytes, records => {
      for (const folder of records.document_folders) { delete folder.target_type; delete folder.target_id; }
    }));
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    // One of them was hidden from clients, so the one folder is.
    expect(await foldersOf(target.tenant)).toEqual(['/Attachments/Photos|||true|/Attachments of the same', '/Attachments|||false|']);
    expect((await getTenantImport(migrationJobId))!.report!.adjustments).not.toHaveProperty('FOLDER_LEFT_OUT');
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('holds the past final periods of an older package when the admin confirms it', async () => {
    const source = await createWorkspace('enterprise', 'Ended MSP');
    const seeded = await fillSource(source, `kim-${randomUUID()}@example.test`, { gaps: false });
    await rows('client_contracts', source.tenant).update({ end_date: '2026-06-15' });
    await insert('recurring_service_periods', source.tenant, { record_id: randomUUID(), obligation_id: seeded.line, period_key: 'period:2026-06-01:2026-07-01',
      schedule_key: recurringSchedule(source.tenant, { obligation_id: seeded.line, cadence_owner: 'client', due_position: 'arrears' }),
      revision: 1, charge_family: 'hourly', cadence_owner: 'client', due_position: 'arrears', lifecycle_state: 'generated', provenance_kind: 'generated',
      source_rule_version: 'test', service_period_start: '2026-06-01', service_period_end: '2026-07-01', invoice_window_start: '2026-07-01', invoice_window_end: '2026-08-01' });
    const { bytes } = await exportPackage(source);
    // As a producer from before the cutoff would have sealed it.
    const older = await rewritten(bytes, (records, manifest) => {
      manifest.format_version = '2.18.0';
      for (const row of records.client_contracts) delete row.arrears_hold_through;
    });
    const target = await createWorkspace('enterprise', 'Arriving MSP');
    await finishTicketing(target, 'Support');
    const migrationJobId = await uploadPackage(target, older);
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const applied = await jobOf(target, migrationJobId);
    expect(applied.state, applied.error).toBe('completed');
    // Nothing is held while nothing is active: the rows still match the package.
    expect(await only('recurring_service_periods', target.tenant)).toMatchObject({ lifecycle_state: 'generated' });

    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect(await only('recurring_service_periods', target.tenant)).toMatchObject({ lifecycle_state: 'skipped', reason_code: 'ended_contract_period_held' });
    expect((await rows('client_contracts', target.tenant).select(db.raw('arrears_hold_through::text as cutoff'), 'is_active'))[0])
      .toEqual({ cutoff: new Date().toISOString().slice(0, 10), is_active: true });
  });

  it('is for an internal user who may manage imports, people and roles', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, bytes);
    const { fingerprint } = (await getTenantImport(migrationJobId))!.review!;
    const technician = randomUUID(), portal = randomUUID(), importer = randomUUID(), role = randomUUID();
    const person = (user_id: string, user_type: string) => insert('users', target.tenant, { user_id, username: user_id, email: `${user_id}@example.test`, hashed_password: 'x', user_type, is_inactive: false });
    await person(technician, 'internal'); await person(portal, 'client'); await person(importer, 'internal');
    await insert('user_roles', target.tenant, { user_id: technician, role_id: (await only('roles', target.tenant, { role_name: 'Technician', msp: true })).role_id });
    // Holds the import permission, on either side, but not the ones the package would use.
    await insert('roles', target.tenant, { role_id: role, role_name: 'Importer', msp: true, client: true });
    for (const permission of await rows('permissions', target.tenant, { resource: 'import_export' })) await insert('role_permissions', target.tenant, { role_id: role, permission_id: permission.permission_id });
    for (const user_id of [portal, importer]) await insert('user_roles', target.tenant, { user_id, role_id: role });
    for (const user of [technician, portal, importer]) {
      signIn({ tenant: target.tenant, admin: user });
      expect(await startTenantImport(migrationJobId, { fingerprint, acceptGaps: true, acceptReplacements: false }), user).toEqual({ ok: false, code: 'PERMISSION_DENIED' });
    }
    signIn({ tenant: target.tenant, admin: portal });
    await expect(getTenantImport(migrationJobId)).rejects.toThrow();
    // Another tenant's admin does not find the job at all.
    signIn(source);
    expect(await getTenantImport(migrationJobId)).toBeNull();
    expect(await startTenantImport(migrationJobId, { fingerprint, acceptGaps: true, acceptReplacements: false })).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'transfer_review' });
  });

  it('refuses a package that names a role of the platform or that does not add up, and says which', async () => {
    const target = await freshTarget();
    for (const [code, change] of [
      ['TRANSFER_ROLE_RESERVED', (records: any) => { records.roles.push({ ...identity('seat'), name: 'Seat Technician', internal: 1, external: 0 }); }],
      ['TRANSFER_CREDIT_HISTORY', (records: any) => { records.financial_transactions[0] = { ...records.financial_transactions[0], kind: 'credit_application' }; }],
      ['TRANSFER_PRINCIPAL_UNSUPPORTED', (records: any) => { records.people[0].principal_type = 'service'; }],
      // As an export wrote it that kept the layout of a deleted client.
      ['TRANSFER_OWNER_MISSING', (records: any) => { records.invoice_layout_assignments.push({ ...identity('orphan'), scope: 'company', source: 'standard', standard_layout_code: 'standard-default' }); }],
      ['TRANSFER_SOURCE_EQUALS_TARGET', (_records: any, manifest: any) => { manifest.source_instance_id = target.tenant; }],
    ] as const) {
      const migrationJobId = await uploadPackage(target, await rewritten(bytes, change));
      const job = await jobOf(target, migrationJobId);
      expect(job.state, job.error).toBe('blocked');
      expect((await getTenantImport(migrationJobId))!.review!.blockers.map(blocker => blocker.code)).toContain(code);
      expect(await startTenantImport(migrationJobId, { fingerprint: (await getTenantImport(migrationJobId))!.review!.fingerprint, acceptGaps: true, acceptReplacements: false })).toMatchObject({ ok: false });
    }
    // Same package, a product that has no screens for most of it.
    await rows('tenants', target.tenant).update({ product_code: 'algadesk' });
    const desk = await uploadPackage(target, bytes);
    expect((await getTenantImport(desk))!.review).toMatchObject({ state: 'blocked', blockers: [{ code: 'TENANT_PRODUCT_UNSUPPORTED' }] });
  });

  it('gives a hand-made package no more than the admin could do by hand', async () => {
    const target = await freshTarget(), bystander = await freshTarget();
    signIn(target);
    const portalUser = await only('roles', target.tenant, { role_name: 'User', client: true });
    const inBystander = async () => ({ settings: await rows('default_billing_settings', bystander.tenant), users: await rows('users', bystander.tenant), roles: await rows('user_roles', bystander.tenant) });
    const untouched = await inBystander();
    const hostile = await rewritten(bytes, records => {
      const portalRole = records.roles.find(role => role.name === 'User' && role.external === 1)!;
      const staffPermission = records.permissions.find(permission => permission.resource === 'user' && permission.action === 'create' && permission.internal === 1 && permission.external !== 1)!;
      const adminRole = records.roles.find(role => role.name === 'Admin' && role.internal === 1)!;
      // A permission this installation does not know, staff rights for the portal, and a portal user made an admin.
      records.permissions.push({ ...identity('everything'), resource: 'everything', action: 'manage', internal: 1, external: 1 });
      records.role_grants.push({ ...identity('g1'), role_package_record_id: adminRole.package_record_id, permission_package_record_id: 'everything' },
        { ...identity('g2'), role_package_record_id: portalRole.package_record_id, permission_package_record_id: staffPermission.package_record_id });
      const portalPerson = records.people.find(person => person.principal_type === 'client')!;
      records.person_roles.push({ ...identity('p1'), person_package_record_id: portalPerson.package_record_id, role_package_record_id: adminRole.package_record_id });
      // The importing admin's own account, with another name and as somebody who is active.
      records.people.push({ ...identity('me'), principal_type: 'internal', inactive: 0, username: 'taken-over', first_name: 'Taken', last_name: 'Over', email: target.email.toUpperCase() });
      const extension = JSON.parse(records.workspaces[0].extension_json);
      extension.defaults.tenant = bystander.tenant;
      extension.suspended_reason = null; extension.plan = 'enterprise'; extension.licensed_user_count = 999;
      records.workspaces[0].extension_json = JSON.stringify(extension);
      // Grants of the main Admin role taken away.
      records.role_grants = records.role_grants.filter(grant => grant.role_package_record_id !== adminRole.package_record_id || grant.package_record_id === 'g1');
    });
    const admin = await accountOf(target.tenant, target.admin), plan = await only('tenants', target.tenant);
    const adminGrants = (await rows('role_permissions', target.tenant, { role_id: admin.roles[0] })).length;
    const migrationJobId = await uploadPackage(target, hostile);
    const { review } = (await getTenantImport(migrationJobId))!;
    expect(review!.state, JSON.stringify(review!.blockers)).toBe('ready');
    // A configuration cannot claim an admission.
    await rows('migration_jobs', target.tenant, { migration_job_id: migrationJobId }).update({ configuration: JSON.stringify({ existingTarget: true, target_policies: { createTargetTenant: true } }) });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });

    expect(await inBystander()).toEqual(untouched);
    expect(await accountOf(target.tenant, target.admin)).toEqual(admin);
    expect(await rows('role_permissions', target.tenant, { role_id: admin.roles[0] })).toHaveLength(adminGrants);
    expect(await rows('permissions', target.tenant, { resource: 'everything' })).toHaveLength(0);
    const portalGrants = await db('role_permissions as g').join('permissions as p', join => { join.on('p.tenant', 'g.tenant').andOn('p.permission_id', 'g.permission_id'); })
      .where({ 'g.tenant': target.tenant, 'g.role_id': portalUser.role_id, 'p.client': false });
    expect(portalGrants).toEqual([]);
    const portalAccounts = (await rows('users', target.tenant, { user_type: 'client' })).map(user => user.user_id);
    expect(portalAccounts).toHaveLength(1);
    expect(await rows('user_roles', target.tenant, { role_id: admin.roles[0] }).whereIn('user_id', portalAccounts)).toEqual([]);
    expect(await rows('users', target.tenant, { is_inactive: false })).toHaveLength(1);
    const after = await only('tenants', target.tenant);
    expect([after.plan, after.licensed_user_count, after.product_code, after.client_name]).toEqual([plan.plan, plan.licensed_user_count, plan.product_code, plan.client_name]);
  });

  it('holds the tenant only with everything the apply needs, so a stop before that is resumed', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, bytes);
    const stage = async () => (await tenantImportStages(db, target.tenant, [await jobOf(target, migrationJobId)])).get(migrationJobId);
    expect(await start(migrationJobId)).toEqual({ ok: true });
    // The worker is lost while it stores where tickets without a packaged board or status go.
    const name = `refuse_${target.tenant.slice(0, 8)}`;
    await db.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.tenant = '${target.tenant}' AND NEW.configuration::jsonb -> 'tickets' IS NOT NULL THEN RAISE EXCEPTION 'worker lost'; END IF;
      RETURN NEW; END $$`);
    await db.raw(`CREATE TRIGGER ${name} BEFORE UPDATE ON migration_jobs FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try { await expect(work()).rejects.toThrow('worker lost'); } finally {
      await db.raw(`DROP TRIGGER ${name} ON migration_jobs`);
      await db.raw(`DROP FUNCTION ${name}()`);
    }
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'failed' });
    expect((await getTenantImport(migrationJobId))!.stop).toMatchObject({ code: 'OTHER', detail: 'worker lost', failed: {} });
    expect(await only('tenants', target.tenant)).toMatchObject({ suspended_at: null, suspended_reason: null });

    // The same stop when the process dies and records nothing: in progress at first, then lost.
    for (const state of ['needs_configuration', 'ready']) {
      await rows('migration_jobs', target.tenant, { migration_job_id: migrationJobId }).update({ state, updated_at: new Date() });
      expect(await stage()).toBe('running');
      expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: false, code: 'NOT_READY' });
      await rows('migration_jobs', target.tenant, { migration_job_id: migrationJobId }).update({ updated_at: new Date(Date.now() - 5 * 60_000) });
      expect(await stage()).toBe('stopped');
      expect((await getTenantImport(migrationJobId))!.stop!.code).toBe('INTERRUPTED');
    }
    expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    const job = await jobOf(target, migrationJobId);
    expect(job.state, `${job.error} ${JSON.stringify(await failedOutcomes(target))}`).toBe('completed');
    expect(await rows('tickets', target.tenant)).toHaveLength(2);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
  });

  it('can be checked again after the last look at the staged records refused it', async () => {
    const target = await freshTarget();
    const migrationJobId = await uploadPackage(target, bytes);
    expect(await start(migrationJobId)).toEqual({ ok: true });
    const refused = vi.spyOn(MigrationPlanner.prototype, 'preflight').mockImplementationOnce(async () => {
      await rows('migration_jobs', target.tenant, { migration_job_id: migrationJobId }).update({ state: 'blocked' });
      return { state: 'blocked', plan: [], preflightedAt: '', issues: [{ severity: 'blocking', code: 'TRANSFER_OWNER_MISSING', entityType: 'tickets', message: '' }] };
    });
    try { await work(); } finally { refused.mockRestore(); }
    expect((await getTenantImport(migrationJobId))!).toMatchObject({ started: null, held: false,
      review: { state: 'blocked', blockers: [{ code: 'TRANSFER_OWNER_MISSING', entity: 'tickets' }] } });
    expect((await tenantImportStages(db, target.tenant, [await jobOf(target, migrationJobId)])).get(migrationJobId)).toBe('blocked');
    expect(await recheckTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await getTenantImport(migrationJobId))!.review!.state).toBe('ready');
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
  });

  it('can be paused and taken up again, and is not confirmed when a carried amount changed', async () => {
    const target = await freshTarget();
    const { record, bytes: withoutFiles } = await exportPackage(source, false);
    expect(exportRestoreVerdict(record).reasons.some(reason => reason.code === 'FILES_NOT_REQUESTED')).toBe(true);
    const migrationJobId = await uploadPackage(target, withoutFiles);
    // An export without files is one more thing to accept, not a refusal.
    expect((await getTenantImport(migrationJobId))!.review).toMatchObject({ state: 'ready', gaps: expect.arrayContaining([expect.objectContaining({ code: 'FILES_NOT_REQUESTED', category: 'files' })]) });
    expect(await start(migrationJobId)).toEqual({ ok: true });
    await prepareOnly();
    await cancelMigrationJob(migrationJobId);
    await work();
    expect(await jobOf(target, migrationJobId)).toMatchObject({ state: 'cancelled' });
    expect((await getTenantImport(migrationJobId))!.stop).toMatchObject({ code: null, failed: {}, records: [] });
    // The tenant stays held for it, so nothing else can be imported beside it.
    await expect(uploadPackage(target, withoutFiles)).rejects.toMatchObject({ code: 'TENANT_IMPORT_ACTIVE' });
    await expect(createRecordsImport(db, target.tenant, (await signedIn())!, { recordType: 'contacts', existing: 'skip', fileId: randomUUID(), fileName: 'contacts.csv' }))
      .rejects.toMatchObject({ code: 'tenant_import_active' });
    const flags = vi.spyOn(featureFlags, 'isEnabled').mockResolvedValue(true);
    try {
      const csv = 'Type,SKU,Name,Price\nproduct,BESIDE,Beside the import,5.00\n';
      const refused = await priceBookUpload(new Request('http://localhost/api/migrations/price-books', { method: 'POST', body: csv, headers: {
        'x-amp-file-name': 'prices.csv', 'x-amp-file-size': String(Buffer.byteLength(csv)), 'x-amp-import-profile': 'price_book',
        'x-amp-price-book-name': 'Beside', 'x-amp-price-book-effective-date': '2099-01-01', 'x-amp-job-currency': 'USD' } }));
      expect(await refused.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
      expect(await rows('catalog_price_books', target.tenant)).toEqual([]);
    } finally { flags.mockRestore(); }
    expect(await resumeTenantImport(migrationJobId)).toEqual({ ok: true });
    await work();
    expect((await jobOf(target, migrationJobId)).state).toBe('completed');
    // A sheet without an entry arrives with its period and status.
    expect(await rows('time_periods', target.tenant)).toHaveLength(2);
    expect(await rows('time_sheets', target.tenant)).toEqual([expect.objectContaining({ approval_status: 'APPROVED' })]);

    await rows('invoices', target.tenant).update({ total_amount: 1 });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: false, code: 'NOT_RECONCILED', difference: { entity: 'invoices', name: 'INV-000412' } });
    expect(await only('tenants', target.tenant)).toMatchObject({ suspended_reason: 'amp_tenant_import' });
    await rows('invoices', target.tenant).update({ total_amount: 10500 });
    // One-time workflow starts: the hold skipped the first, the second is still to come.
    const starts = await db.schema.hasTable('tenant_workflow_schedule');
    const schedule = (name: string, minutes: number) => ({ tenant: target.tenant, workflow_id: randomUUID(), workflow_version: 1, name, trigger_type: 'schedule', run_at: new Date(Date.now() + minutes * 60_000) });
    if (starts) await db('tenant_workflow_schedule').insert([schedule('due', -1), schedule('later', 60)]);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    if (starts) {
      expect(await only('tenant_workflow_schedule', target.tenant, { name: 'due' })).toMatchObject({ enabled: false, status: 'failed', last_run_status: 'skipped', last_error: expect.stringContaining('full import') });
      expect(await only('tenant_workflow_schedule', target.tenant, { name: 'later' })).toMatchObject({ enabled: true, status: 'scheduled' });
    }
  });
});
