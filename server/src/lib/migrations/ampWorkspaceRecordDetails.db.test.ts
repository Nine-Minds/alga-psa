import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_BILLING_TABLES, workspaceFields, type AmpEntityType, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';

/**
 * Everything AMP 2.10 carries, from the export screen of one tenant to the confirmed import into another that was
 * signed up the way each edition does it: compared field by field, and with the background jobs run over the result.
 */
const session = vi.hoisted(() => ({ tenant: '', userId: '' }));
const scheduled = vi.hoisted(() => [] as Array<{ name: string; data: Record<string, any> }>);
let db: Knex, directory: string, storage: LocalStorageProvider;

const runner = vi.hoisted(() => {
  const scheduleJob = async (name: string, data: Record<string, any>) => { scheduled.push({ name, data }); return { jobId: data.runnerId ?? globalThis.crypto.randomUUID() }; };
  return { scheduleJob, scheduleJobAt: scheduleJob };
});
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(), StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', async original => ({
  ...await original<typeof import('@alga-psa/event-bus/publishers')>(), publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(), publishNonCatalogWorkflowEvent: vi.fn(),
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

import { getUserWithRoles, runWithTenant } from '@alga-psa/db';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { completeUploadSession, createUploadSession, receiveChunk } from '@alga-psa/documents/lib/documentUploadSessions';
import { publishEvent, publishNonCatalogWorkflowEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { ticketDueDateSource } from '@alga-psa/jobs/lib/dateTriggers/sources/ticketDueDate';
import { autoCloseTicketsHandler } from '@alga-psa/jobs/handlers/autoCloseTicketsHandler';
import { createDateTriggerScanHandler } from '@alga-psa/jobs/handlers/dateTriggerScanHandler';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { MigrationDomainApplier } from '@alga-psa/jobs/lib/migrations/apply/MigrationDomainApplier';
import { handleTenantExportJob } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { CORE_DETAIL_MAPPING, WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import { UNCARRIED_DETAILS } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import * as wizard from '@alga-psa/onboarding/actions/onboarding-actions/onboardingActions';
import { generateRecurringTicketsForTenant } from '@alga-psa/tickets/lib/recurring/generateRecurringTicketsForTenant';
import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { rowsAsAtSource } from '../../../test-utils/commerceFixture';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { DUE, seedRecordDetails, type RecordDetailIds } from '../../../test-utils/recordDetailsFixture';
import { signUp, type Edition, type Workspace } from '../../../test-utils/signedUpWorkspace';
import { launchDateTriggeredWorkflows } from '@alga-psa/workflows/lib/dateTriggerLauncher';
import { slaTimerHandler } from '../jobs/handlers/slaTimerHandler';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';
import { createMigrationJob } from './migrationJobCreation';
import { confirmTenantImport, getTenantImport, startTenantImport } from './tenantImportActions';

const signedIn = () => getUserWithRoles(session.userId, session.tenant);
const signIn = (who: Workspace) => { session.tenant = who.tenant; session.userId = who.admin; };
const rows = (table: string, tenant: string, where: Record<string, unknown> = {}) => db(table).where({ tenant, ...where });
const store = (path: string, bytes: Buffer) => storage.upload(Readable.from([bytes]), path, { size: bytes.length, mime_type: 'image/png' });

beforeAll(async () => {
  // The Citus lane has no database of its own for a suite; every suite there builds one.
  db = process.env.TEST_DB_BACKEND === 'citus' ? await createTestDbConnection({ runSeeds: false }) : openAmpTestDatabase(ampTestDatabaseName(), 16);
  directory = await mkdtemp(join(tmpdir(), 'amp-record-details-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 100_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
  vi.stubEnv('NEXTAUTH_SECRET', 'record-details-test-secret-record-details');
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
}, DB_SETUP_HOOK_TIMEOUT_MS);
afterAll(async () => {
  vi.unstubAllEnvs();
  await db?.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});
beforeEach(() => { scheduled.length = 0; vi.clearAllMocks(); });

/** The wizard step that gives a tenant its first board, which is its default one. */
async function finishTicketing(workspace: Workspace): Promise<void> {
  signIn(workspace);
  const result = await runWithTenant(workspace.tenant, () => wizard.configureTicketing({
    boardName: 'Support', supportEmail: '', isDefaultBoard: true, ticketPrefix: 'TIC', ticketStartNumber: 1, ticketPaddingLength: 4, categories: [], priorities: ['High'],
    statuses: [{ status_id: 'manual-1', name: 'Open', is_closed: false, is_default: true, order_number: 1 }, { status_id: 'manual-2', name: 'Closed', is_closed: true, is_default: false, order_number: 2 }],
  } as any));
  expect(result.success, JSON.stringify(result)).toBe(true);
}

/** Settings > Import/Export > Exports, run by its worker. */
async function exportPackage(source: Workspace) {
  signIn(source);
  const repository = new TenantExportJobRepository(db, source.tenant);
  const { exportJobId } = await repository.create({ requestedBy: source.admin, formats: ['amp'], includeFiles: true });
  await handleTenantExportJob({ id: randomUUID(), data: { tenantId: source.tenant, userId: source.admin, exportJobId } } as any);
  const record = (await repository.get(exportJobId))!;
  expect(record.state, record.error ?? undefined).toBe('completed');
  const file = await rows('external_files', source.tenant, { file_id: record.artifacts[0].fileId }).first(), chunks: Buffer[] = [];
  for await (const chunk of await storage.getReadStream(file.storage_path)) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks), path = join(directory, `${exportJobId}.amp`);
  await writeFile(path, bytes);
  return { record, bytes, path };
}

async function work(beforeApply?: (migrationJobId: string) => Promise<unknown>): Promise<void> {
  while (scheduled.length) {
    const { name, data } = scheduled.shift()!;
    const id = (await db('migration_jobs').where({ migration_job_id: data.migrationJobId }).first('job_id')).job_id ?? randomUUID();
    if (name === 'migration_prepare') await handleMigrationPrepareJob(id, data as any);
    else { await beforeApply?.(data.migrationJobId); await handleMigrationApplyJob({ id, data } as any, {}); }
  }
}

/** The co-managed customer admin's download. Its admission is the handler's; this is the package it serves. */
async function exportCoManagedPackage(source: Workspace) {
  signIn(source);
  const result = await new AmpExportService(db, source.tenant).exportWorkspace(), path = join(directory, `${randomUUID()}.amp`);
  try { await copyFile(result.path, path); } finally { await result.dispose(); }
  return { record: undefined, bytes: await readFile(path), path };
}

/** The installation operator's workspace import, which is how a co-managed download is restored. */
async function restoreCoManagedPackage({ path }: { path: string }, name: string, change?: (migrationJobId: string) => Promise<unknown>) {
  const targetTenant = randomUUID(), apply = MigrationDomainApplier.prototype.applyJob;
  if (change) vi.spyOn(MigrationDomainApplier.prototype, 'applyJob').mockImplementationOnce(async function (this: MigrationDomainApplier, ...args) {
    await change(args[0]);
    return apply.apply(this, args);
  });
  const result = await new AmpWorkspaceImportService(db).importPackage({ packagePath: path, targetTenant, name, email: 'owner@example.invalid' });
  expect(result.state).toBe('completed');
  return targetTenant;
}

/** A tenant's own export, restored into a tenant signed up for it. */
async function restoreOwnPackage({ bytes }: { bytes: Buffer }, name: string, change?: (migrationJobId: string) => Promise<unknown>) {
  const target = await signUp(db, 'community', name);
  const { migrationJobId, review } = await uploadPackage(target, bytes);
  expect(review.state, JSON.stringify([review.blockers, review.found])).toBe('ready');
  expect(await startTenantImport(migrationJobId, { fingerprint: review.fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: true });
  await work(change);
  return target.tenant;
}

/** Settings > Import/Export > Imports, up to the review. */
async function uploadPackage(target: Workspace, bytes: Buffer) {
  signIn(target);
  const uploader = { knex: db, tenant: target.tenant, user: await rows('users', target.tenant, { user_id: target.admin }).first() };
  const { sessionId } = await createUploadSession({ ...uploader, purpose: 'migration-source', fileName: 'export.amp', mimeType: null, size: bytes.length, entityType: null, entityId: null } as any);
  await receiveChunk({ knex: db, tenant: target.tenant, userId: target.admin, sessionId, contentLength: String(bytes.length),
    contentRange: `bytes 0-${bytes.length - 1}/${bytes.length}`, body: new Response(bytes as any).body } as any);
  const { file } = await runWithTenant(target.tenant, () => completeUploadSession({ ...uploader, sessionId } as any));
  const { migrationJobId } = await createMigrationJob(db, target.tenant, target.admin, { fileIds: [file!.file_id], sourceType: 'amp', sourceAccountKey: null, entityType: null } as any);
  await work();
  return { migrationJobId, review: (await getTenantImport(migrationJobId))!.review! };
}

/** The native columns 2.10 brought, by table. The tenant's own settings are compared by themselves. */
const CARRIED = [...Object.entries(AMP_210_COLUMNS).filter(([entity]) => entity !== 'workspaces'), ...AMP_210_TABLES.map(entity => [entity, Object.keys(workspaceFields(entity))] as const)]
  .map(([entity, fields]) => {
    const { table, key, columns } = ({ ...WORKSPACE_MAPPING, ...CORE_DETAIL_MAPPING } as Record<string, { table: string; key: string; columns: Record<string, string> }>)[entity];
    return { entity, table, key, columns: (fields as readonly string[]).map(field => columns[field] ?? 'standard_category_id') };
  });

/** The fixture's own rows, with every identity spelled as at the source. */
async function details(tenant: string, restored: boolean, id: RecordDetailIds) {
  const seeded = new Set(Object.values(id)), found: Record<string, unknown[]> = {};
  const all = await rowsAsAtSource(db, tenant, restored, [...new Set(CARRIED.map(({ table }) => table))]);
  for (const { entity, table, key, columns } of CARRIED) {
    found[entity] = all[table].filter(row => seeded.has(row[key]) || row[key] === 'clinic_wing')
      .map(row => Object.fromEntries([key, ...columns].map(column => [column, row[column]])))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return found as Record<string, any[]>;
}

/** Older fields of the core records: `AmpExportService` and `workspaceBillingSupport` read them by hand, and their own suites compare them. */
const CARRIED_BEFORE: Readonly<Record<string, string>> = {
  organizations: `billing_contact_id billing_cycle billing_email billing_type client_name credit_limit default_currency_code invoice_delivery_method invoice_template_id is_inactive
    is_tax_exempt payment_terms preferred_payment_method properties region_code tax_exemption_certificate tax_id_number url`,
  locations: `address_line1 address_line2 city client_id country_code country_name default_billing_profile_id email is_active is_billing_address is_default location_name phone postal_code
    region_code state_province`,
  contacts: 'client_id email full_name is_inactive role',
  tickets: 'assigned_to attributes billing_profile_id board_id category_id client_id closed_at contact_name_id entered_at is_closed location_id priority_id status_id ticket_number title',
  ticket_comments: 'author_type contact_id is_internal note parent_comment_id published_at thread_id ticket_id user_id',
  assets: `asset_tag asset_type attributes billing_profile_id client_id contact_name_id location_id manufacturer model name notes_document_id purchase_date serial_number service_id status
    stock_unit_id vendor_id warranty_end_date`,
  work_messages: 'contact_id author_kind author_type',
  work_activity: 'entity_id entity_type',
};
/** What stays at the source on purpose. */
const LEFT_BEHIND: ReadonlyArray<readonly [reason: string, columns: Readonly<Record<string, string>>]> = [
  ['computed from a column that travels, or given here', { organizations: 'asset_prefix_normalized', contact_email_labels: 'normalized_label', contact_emails: 'normalized_email_address', contact_phone_labels: 'normalized_label',
    contact_phones: 'normalized_phone_number', software: 'normalized_name', project_phases: 'wbs_code', projects: 'completion_timestamps wbs_code', work_items: 'status_id wbs_code', ticket_comments: 'markdown_content',
    assets: 'asset_tag_claim_key asset_tag_legacy_exempt asset_tag_legacy_key asset_tag_managed asset_tag_normalized asset_tag_unmanaged_policy', workspaces: 'asset_tag_claims_required',
    software_installations: 'install_key' }],
  ['initialized by the destination database for its installation writer guard', { software_installations: 'installation_write_toggle' }],
  ['a global row of the product, which has another identity in another installation; its name travels', { project_states: 'standard_status_id', service_types: 'standard_service_type_id', interaction_kinds: 'system_type_id',
    work_categories: 'standard_category_id', documents: 'shared_type_id' }],
  ['sign-in, sessions and licenses', { people: `auth_method client_portal_entra_metadata hashed_password icon is_google_user last_login_at last_login_method needs_contact_association seat_reader two_factor_enabled
    two_factor_required_new_device two_factor_secret`, roles: 'managed_by system_role_key', workspaces: `auth_service_id billing_source last_license_update licensed_user_count payment_method_id payment_platform_id plan product_code
    stripe_event_id suspended_at suspended_reason tax_id_number` }],
  ['state of an email, meeting or monitoring provider, which is connected again', { appointments: 'is_authenticated online_meeting_id online_meeting_provider online_meeting_url', conversation_threads: 'email_message_id email_provider_thread_id email_references',
    tickets: 'email_metadata', ticket_comments: 'metadata', meeting_artifacts: 'content_url created_date_time provider_artifact_id', meetings: `co_managed_sync_action co_managed_sync_attempted_at co_managed_sync_attempts co_managed_sync_last_error
      co_managed_sync_operation_id co_managed_sync_requested_at error_code join_url last_fetch_at organizer_upn organizer_user_id provider_event_id provider_meeting_id recording_fetch_attempts`,
    assets: 'agent_status last_rmm_sync_at last_seen_at rmm_device_id rmm_organization_id rmm_provider software_inventory_observed_at', software_installations: 'inventory_source',
    asset_facts: 'integration_id is_available last_synced_at provider source_updated_at', asset_mobile_devices: 'last_check_in',
    asset_servers: `agent_version antivirus_product antivirus_status cpu_usage_percent current_user disk_usage failed_patches installed_services lan_ip last_patch_scan_at last_reboot_at memory_usage_percent memory_used_gb pending_os_patches
      pending_patches pending_software_patches primary_ip uptime_seconds wan_ip`,
    asset_workstations: `agent_version antivirus_product antivirus_status cpu_utilization_percent current_user disk_usage failed_patches lan_ip last_login last_patch_scan_at last_reboot_at memory_usage_percent memory_used_gb pending_os_patches
      pending_patches pending_software_patches uptime_seconds wan_ip` }],
  ['where a file is stored, and pictures made from it', { documents: 'edited_by entered_at file_size order_number preview_file_id preview_generated_at storage_bucket_id storage_path thumbnail_file_id user_id',
    files: 'content_sha256 deleted_at deleted_by_id file_name is_deleted metadata storage_path', document_text: 'updated_by_id', conversation_files: 'cleanup_completed_at cleanup_file_ids expires_at' }],
  ['what a job or the workflow engine keeps for itself; workflows arrive paused, and their tasks as history', { calendar_entries: 'original_entry_id recurrence_delivery_ranges recurrence_occurrence_start recurrence_series_id',
    ticket_comments: `comment_publication_payload schedule_job_id scheduled_previous_response_state scheduled_publish_at scheduled_publish_dispatched_at scheduled_publish_event_id scheduled_publish_tz scheduled_response_dispatched_at
      scheduled_response_event_id`,
    workflow_definitions: `auto_pause_details auto_pause_eval_from auto_paused_at is_paused is_system is_visible key payload_schema_mode payload_schema_provenance pinned_payload_schema_ref validated_at validation_context_json validation_errors
      validation_payload_schema_hash validation_status validation_warnings`, workflow_versions: 'legacy_tag_bindings published_by validated_at validation_errors validation_status validation_warnings', workflow_forms: 'is_temporary', workflow_task_types: 'form_type',
    workflow_tasks: 'assigned_roles assigned_users claimed_at claimed_by completed_by context_data event_id execution_id hidden_at hidden_by is_hidden system_task_definition_task_type task_definition_type' }],
  ['who wrote it in another tenant; the name shown travels', { historical_people: 'actor_tenant actor_user_id', work_activity: 'actor_contact_id actor_reference_id actor_type actor_user_id source',
    ticket_comments: 'actor_display_name actor_organization_name actor_reference_id deleted_at', work_messages: 'actor_display_name actor_organization_name actor_reference_id collaboration_revision deleted_at edited_at request_hash' }],
  ['part of an area that is declared as a whole', { tickets: 'created_from_template_id', assets: 'holder_kind', conversation_threads: 'conversation_id' }],
  ['dead, nothing reads or writes it', { work_boards: 'display_itil_impact display_itil_urgency', contacts: 'portal_visibility_group_id' }],
];
/**
 * Left behind for the same reasons, in the Enterprise schema only: directory sync, search indexes, the limit of a license, which service account wrote a record,
 * and the board option for email conversations, which are declared as a whole and stay at the source.
 */
const LEFT_BEHIND_ENTERPRISE: Readonly<Record<string, string>> = {
  organizations: 'entra_tenant_id entra_primary_domain', contacts: `entra_object_id entra_sync_source last_entra_sync_at entra_user_principal_name entra_account_enabled entra_sync_status
    entra_sync_status_reason`,
  tickets: 'title_index entered_via_principal_id', ticket_comments: 'note_index created_via_principal_id', documents: 'content_index', workspaces: 'service_principal_limit',
  work_boards: 'inbound_reply_reopen_email_conversations_enabled',
  work_items: 'created_via_principal_id', time_sheets: 'approved_via_principal_id', calendar_entries: 'created_via_principal_id', interactions: 'created_via_principal_id', work_activity: 'via_principal_user_id',
};

describe('the details, tags and custom fields of a full transfer', { timeout: 180_000 }, () => {
  it.each<Edition>(['community', 'enterprise'])('arrive in a tenant created by the %s edition as they were, and nothing is sent because of them', async edition => {
    const source = await signUp(db, edition, 'Orchard IT');
    await finishTicketing(source);
    const id = await seedRecordDetails(db, { tenant: source.tenant, user: source.admin, file: store });
    const hasAudience = await db.schema.hasColumn('documents', 'audience');
    if (hasAudience) {
      await rows('documents', source.tenant, { document_id: id.guide }).update({
        is_client_visible: true, audience: 'requester',
      });
      await db('document_folders').insert([
        { tenant: source.tenant, folder_id: randomUUID(), folder_name: 'Shared guides', folder_path: '/Shared guides', is_client_visible: true, audience: 'requester' },
        { tenant: source.tenant, folder_id: randomUUID(), folder_name: 'Internal guides', folder_path: '/Internal guides', is_client_visible: false, audience: 'organization_private' },
      ]);
    }
    const { record, bytes, path } = await exportPackage(source);

    // The fixture is complete: a value in every field, and a row in every table, that 2.10 brought.
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.manifestRows()[0].format_version).toBe('2.13.0');
      for (const table of AMP_210_TABLES) expect(record.rowCounts[table], table).toBeGreaterThan(0);
      const empty = Object.entries({ ...AMP_210_COLUMNS, ...Object.fromEntries(AMP_210_TABLES.map(table => [table, Object.keys(workspaceFields(table))])) })
        .flatMap(([entity, fields]) => fields.filter(field => !reader.allRows(entity as AmpTable).some(row => row[field] != null)).map(field => `${entity}.${field}`));
      expect(empty).toEqual([]);
    } finally { reader.close(); }
    expect(record.exclusions.filter(({ code }) => code === 'DETAILS_NOT_CARRIED')).toEqual([]);

    // One of the two has a default board of its own by now, and a workflow that starts from a due date.
    const target = await signUp(db, edition, 'Orchard IT, moved');
    if (edition === 'enterprise') {
      await finishTicketing(target);
      const [{ workflow_id }] = await db('workflow_definitions').insert({ tenant: target.tenant, name: 'Remind the team', status: 'published', payload_schema_ref: 'payload.TicketDueDate.v1', draft_definition: {} }).returning('workflow_id');
      await db('workflow_definition_versions').insert({ tenant: target.tenant, workflow_id, version: 1, definition_json: { trigger: { type: 'date', source: 'ticket.due_date', offsetDays: 0 } } });
    }
    vi.clearAllMocks();
    const { migrationJobId, review } = await uploadPackage(target, bytes);
    expect(review.state, JSON.stringify([review.blockers, review.found])).toBe('ready');
    expect(review.gaps).toContainEqual(expect.objectContaining({ code: 'ARRIVES_PAUSED', entity: 'tickets', count: 2 }));
    expect(review.reminders).toEqual(edition === 'enterprise' ? ['Remind the team'] : undefined);
    await db('workflow_definitions').where({ tenant: target.tenant, name: 'Remind the team' }).update({ is_paused: true });

    const startedAt = Date.now();
    expect(await startTenantImport(migrationJobId, { fingerprint: review.fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: true });
    await work();
    expect((await rows('migration_record_outcomes', target.tenant, { action: 'failed' })).map(row => row.errors)).toEqual([]);
    const { held, report } = (await getTenantImport(migrationJobId))!;
    expect(held).toBe(true);
    expect(report!.adjustments).toEqual({});
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    if (hasAudience) {
      expect(await rows('documents', target.tenant, { document_name: 'Cleaning a screen' }).first())
        .toMatchObject({ is_client_visible: true, audience: 'requester' });
      expect(await rows('documents', target.tenant, { document_name: 'Client notes' }).first())
        .toMatchObject({ is_client_visible: false, audience: 'organization_private' });
      expect(await rows('document_folders', target.tenant, { folder_path: '/Shared guides' }).first())
        .toMatchObject({ is_client_visible: true, audience: 'requester' });
      expect(await rows('document_folders', target.tenant, { folder_path: '/Internal guides' }).first())
        .toMatchObject({ is_client_visible: false, audience: 'organization_private' });
    }

    // Field by field. Two things differ on purpose: a running clock is paused, and a default that is here stays the default.
    const before = await details(source.tenant, false, id), after = await details(target.tenant, true, id);
    const late = after.tickets.find(row => row.ticket_id === id.late);
    expect(Date.parse(late.sla_paused_at)).toBeGreaterThanOrEqual(startedAt);
    late.sla_paused_at = null;
    const board = after.work_boards.find(row => row.board_id === id.board);
    expect(board.is_default).toBe(edition === 'community');
    board.is_default = true;
    for (const { entity } of CARRIED) {
      expect(before[entity].length, entity).toBeGreaterThan(0);
      expect(after[entity], entity).toEqual(before[entity]);
    }
    expect(await rows('boards', target.tenant, { is_default: true })).toHaveLength(1);

    // Custom field values keep their names and their types, beside what the format has a field for.
    const values = async (tenant: string) => ({
      tickets: (await rows('tickets', tenant).orderBy('ticket_number')).map(({ ticket_number, attributes }) => {
        const { description: _description, source_category: _category, ...named } = attributes ?? {}; // fields of the format, not names of the tenant's own
        return [ticket_number, named];
      }),
      client: (await rows('clients', tenant, { client_name: 'Orchard Clinic' }).first()).properties,
    });
    const named = await values(target.tenant);
    expect(named).toEqual(await values(source.tenant));
    expect(named.client).toMatchObject({ Region: 'North', seats: 12 });

    const settings = await rows('tenant_settings', target.tenant).first();
    expect(settings.settings).toMatchObject({ timezone: 'Europe/Oslo', supportPhone: '555-0100' });
    expect(settings.ticket_display_settings).toMatchObject({ dateTimeFormat: 'yyyy-MM-dd', responseStateTrackingEnabled: true });

    // The background jobs of the first day find records that are due and late, and send nothing.
    const now = new Date(DUE), on = DUE.slice(0, 10), context = { today: on, timezone: 'Europe/Oslo', now };
    expect(await ticketDueDateSource.findOccurrences(db, target.tenant, on, on, context)).toHaveLength(1);
    const tickets = await rows('tickets', target.tenant).orderBy('ticket_id');
    expect(tickets.filter(row => row.sla_policy_id && !row.sla_resolution_at).map(row => [row.ticket_number, row.sla_paused_at !== null]).sort()).toEqual([['TIC0502', true], ['TIC0503', true]]);
    await slaTimerHandler({ tenantId: target.tenant });
    await autoCloseTicketsHandler({ tenantId: target.tenant });
    expect(await generateRecurringTicketsForTenant(db, target.tenant, { timeZone: 'Europe/Oslo', now })).toMatchObject({ created: 0 });
    const launched = vi.fn(launchDateTriggeredWorkflows);
    await createDateTriggerScanHandler(launched)({ tenantId: target.tenant, now: DUE });
    expect(launched).toHaveBeenCalledOnce();
    expect(await rows('tickets', target.tenant).orderBy('ticket_id')).toEqual(tickets);
    for (const publish of [publishEvent, publishNonCatalogWorkflowEvent]) expect(publish).not.toHaveBeenCalled();
    // The scan announces the anniversary of a client since 2019-03-20. Only a workflow listens to it, and none runs.
    expect(vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event.eventType)).toEqual(['CLIENT_ANNIVERSARY_UPCOMING']);
    for (const table of ['workflow_runs', 'internal_notifications', 'notification_logs', 'email_sending_logs']) expect(await rows(table, target.tenant), table).toEqual([]);
    expect(scheduled).toEqual([]);
  });

  it.each(['current', 'earlier 2.10'] as const)('restores distinct software installations from a %s package', async format => {
    const source = await signUp(db, 'community', 'Source inventory');
    const target = await signUp(db, 'community', 'Restored inventory');
    const sourceClient = await rows('clients', source.tenant).first('client_id');
    const [{ asset_id: assetId }] = await insertTestAssets(db, {
      tenant: source.tenant, client_id: sourceClient.client_id, asset_type: 'workstation',
      name: 'Portable workstation', asset_tag: 'PORTABLE-1', status: 'active',
      rmm_provider: 'ninjaone', rmm_device_id: 'source-device',
    });
    const title = { name: 'Portable Runtime', publisher: 'Example Org' };
    const identity = { ...title, version: '1.0', installPath: '/opt/runtime' };
    const observations = ['amd64', 'arm64'].map(architecture => ({ ...identity, architecture }));
    const sourceCutoff = new Date('2030-01-01T00:00:00Z');
    await syncAssetSoftwareList(db, source.tenant, assetId, observations, sourceCutoff, { source: 'ninjaone' });
    const sourceInstalls = () => rows('asset_software', source.tenant, { asset_id: assetId }).orderBy('install_id');
    const [{ software_id: softwareId }] = await sourceInstalls();
    const installed = [new Date('2025-01-01T01:00:00Z'), new Date('2025-02-01T02:00:00Z')];
    for (const [index, { architecture }] of observations.entries()) {
      await rows('asset_software', source.tenant, { asset_id: assetId, software_id: softwareId, architecture })
        .update({ last_installed_at: installed[index], size_bytes: 100 + index, installation_write_toggle: db.raw('NOT installation_write_toggle') });
    }
    await rows('asset_software', source.tenant).insert({
      tenant: source.tenant, asset_id: assetId, software_id: softwareId,
      install_key: 'legacy', is_current: false, uninstalled_at: new Date('2025-03-01T00:00:00Z'),
    });
    const before = await sourceInstalls();
    const { bytes, path } = await exportPackage(source);
    const olderPath = join(directory, 'earlier-software.amp');
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.manifestRows()[0].format_version).toBe('2.20.0');
      const portable = reader.allRows('software_installations');
      expect(new Set(portable.map(row => row.source_record_id))).toHaveProperty('size', 3);
      expect(portable).toEqual(expect.arrayContaining(observations.map(({ architecture }, index) =>
        expect.objectContaining({ architecture, last_installed_at: installed[index].toISOString() }))));
      for (const row of portable) {
        expect(row).not.toHaveProperty('inventory_source');
        expect(row).not.toHaveProperty('install_key');
      }
      expect(reader.allRows('assets')[0]).not.toHaveProperty('software_inventory_observed_at');
      if (format === 'earlier 2.10') {
        const builder = new AmpPackageBuilder(olderPath).begin({ ...reader.manifestRows()[0], format_version: '2.10.0' });
        try {
          for (const table of reader.tableNames()) {
            if (table === 'amp_manifest') continue;
            const records = reader.allRows(table as AmpTable);
            // Model a 2.10 producer that never collected these fields. The SDK owns the physical schema.
            builder.appendRows(table as AmpTable, table === 'software_installations'
              ? records.map(({ architecture: _architecture, last_installed_at: _lastInstalled, ...record }) => record)
              : records);
          }
          builder.finalize();
        } finally { builder.abort(); }
        const olderReader = new AmpSqliteReader(olderPath);
        try {
          expect(olderReader.manifestRows()[0].format_version).toBe('2.10.0');
          expect(olderReader.columnNames('software_installations')).toEqual(
            reader.columnNames('software_installations').filter(column => column !== 'architecture' && column !== 'last_installed_at')
          );
        } finally { olderReader.close(); }
      }
    } finally { reader.close(); }

    const { migrationJobId, review } = await uploadPackage(target, format === 'current' ? bytes : await readFile(olderPath));
    expect(review.state, JSON.stringify(review.blockers)).toBe('ready');
    expect(await startTenantImport(migrationJobId, { fingerprint: review.fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: true });
    await work();
    expect((await rows('migration_record_outcomes', target.tenant, { action: 'failed' })).map(row => row.errors)).toEqual([]);
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });

    const device = await rows('assets', target.tenant, { name: 'Portable workstation' }).first();
    expect(device).toMatchObject({ software_inventory_observed_at: null, rmm_provider: null, rmm_device_id: null });
    expect(device.asset_id).not.toBe(assetId);
    const catalog = await rows('software_catalog', target.tenant, { name: title.name, publisher: title.publisher }).first();
    expect(catalog.software_id).not.toBe(softwareId);
    const targetInstalls = () => rows('asset_software', target.tenant, { asset_id: device.asset_id }).orderBy('size_bytes');
    const restored = await targetInstalls();
    expect(restored).toHaveLength(3);
    expect(new Set(restored.map(row => row.install_key))).toHaveProperty('size', 3);
    expect(new Set(restored.map(row => row.install_id))).toHaveProperty('size', 3);
    for (const row of restored) {
      expect(row).toMatchObject({ tenant: target.tenant, software_id: catalog.software_id, inventory_source: null });
      expect(before.map(sourceRow => sourceRow.install_id)).not.toContain(row.install_id);
      expect(row.install_key).toMatch(/^(v1:[0-9a-f]{64}|legacy:[0-9a-f-]{36})$/);
    }
    expect(restored.slice(0, 2)).toMatchObject(observations.map(({ architecture }, index) => ({
      architecture: format === 'current' ? architecture : null,
      last_installed_at: format === 'current' ? installed[index] : null,
      version: '1.0', install_path: '/opt/runtime', size_bytes: String(100 + index), is_current: true,
    })));
    expect(restored[2]).toMatchObject({
      architecture: null, last_installed_at: null, is_current: false,
      install_key: `legacy:${restored[2].install_id}`,
      uninstalled_at: new Date('2025-03-01T00:00:00Z'),
    });
    if (format === 'current') {
      expect(restored.slice(0, 2).every(row => row.install_key.startsWith('v1:'))).toBe(true);
      const observedAt = new Date('2029-01-01T00:00:00Z');
      expect(await syncAssetSoftwareList(db, target.tenant, device.asset_id, observations, observedAt, { source: 'tacticalrmm' }))
        .toMatchObject({ applied: true, installed: 0, uninstalled: 0, total_current: 2 });
      expect((await targetInstalls()).slice(0, 2)).toMatchObject(restored.slice(0, 2).map(row => ({
        install_id: row.install_id, architecture: row.architecture, last_installed_at: row.last_installed_at,
        inventory_source: 'tacticalrmm', last_seen_at: observedAt, size_bytes: row.size_bytes,
      })));
      expect(await rows('assets', target.tenant, { asset_id: device.asset_id }).first('software_inventory_observed_at'))
        .toEqual({ software_inventory_observed_at: observedAt });
    }
    expect(await sourceInstalls()).toEqual(before);
    expect(await rows('assets', source.tenant, { asset_id: assetId }).first('software_inventory_observed_at'))
      .toEqual({ software_inventory_observed_at: sourceCutoff });
  });

  it('says that a board which keeps its tickets from the default contact group arrives sharing them', async () => {
    const source = await signUp(db, 'community', 'Private desk IT');
    await finishTicketing(source);
    const boards = ({ entity }: { entity?: string }) => entity === 'work_boards';
    expect((await exportPackage(source)).record.exclusions.filter(boards)).toEqual([]);

    await rows('boards', source.tenant).update({ use_client_default_contact_group: false });
    const { record, bytes } = await exportPackage(source);
    const said = expect.objectContaining({ code: 'DETAILS_NOT_CARRIED', entity: 'work_boards', fields: 'contact_group_sharing' });
    expect(record.exclusions.filter(boards)).toEqual([said]);
    const { review } = await uploadPackage(await signUp(db, 'community', 'Private desk IT, moved'), bytes);
    expect(review.gaps.filter(boards)).toEqual([said]);
  });

  it.each([
    { from: 'the tenant-owner export', exportFrom: exportPackage, restore: restoreOwnPackage, namesOwners: true },
    { from: 'the co-managed export', exportFrom: exportCoManagedPackage, restore: restoreCoManagedPackage, namesOwners: false },
  ])('restores who may read each document and folder of $from, and never widens it', async ({ exportFrom, restore, namesOwners }) => {
    const source = await signUp(db, 'community', 'Shared desk IT');
    await finishTicketing(source);
    const add = async (name: string, audience: string, is_client_visible = audience === 'requester') => {
      await rows('documents', source.tenant).insert({ tenant: source.tenant, document_id: randomUUID(), document_name: name, user_id: source.admin, created_by: source.admin, audience, is_client_visible });
      await rows('document_folders', source.tenant).insert({ tenant: source.tenant, folder_id: randomUUID(), folder_path: `/${name}`, folder_name: name, audience, is_client_visible });
    };
    const read = async (path: string) => {
      const reader = new AmpSqliteReader(path);
      try {
        return { version: reader.manifestRows()[0].format_version, columns: reader.columnNames('documents'), folderColumns: reader.columnNames('document_folders'),
          ownedFolders: reader.allRows('document_folders').filter(row => row.target_type != null || row.target_id != null) };
      } finally { reader.close(); }
    };
    let arrivedIn = '';
    const arrive = async (exported: { bytes: Buffer; path: string }, name: string, change?: (migrationJobId: string) => Promise<unknown>) => {
      arrivedIn = await restore(exported, name, change);
      expect((await rows('migration_record_outcomes', arrivedIn, { action: 'failed' })).map(row => row.errors)).toEqual([]);
      const found = async (table: string, label: string) => Object.fromEntries((await rows(table, arrivedIn).where(label, 'like', 'Audience %'))
        .map(row => [row[label], [row.audience, row.is_client_visible]]));
      const documents = await found('documents', 'document_name');
      expect(await found('document_folders', 'folder_name')).toEqual(documents);
      return documents;
    };

    await add('Audience clients', 'requester');
    await add('Audience team', 'organization_private');
    // The client flag was changed after the audience was stored. The flag is what clients are held to.
    await add('Audience shown later', 'organization_private', true);
    await add('Audience hidden later', 'requester', false);
    const plain = { 'Audience clients': ['requester', true], 'Audience team': ['organization_private', false],
      'Audience shown later': ['requester', true], 'Audience hidden later': ['organization_private', false] };
    // Nothing here needs the field, so this is the package an older export writes: without it.
    const older = await exportFrom(source), olderFile = await read(older.path);
    expect(olderFile.version).toBe('2.13.0');
    expect([...olderFile.columns, ...olderFile.folderColumns]).not.toContain('audience');
    expect(await arrive(older, 'Shared desk IT, from an older package')).toEqual(plain);

    await add('Audience client IT', 'shared_it');
    // Two folders of one path: the workspace's own, and one that belongs to a client's record.
    const owner = await rows('clients', source.tenant).first();
    const twice = { tenant: source.tenant, folder_path: '/Twice', folder_name: 'Twice' };
    await rows('document_folders', source.tenant).insert([
      { ...twice, folder_id: randomUUID(), audience: 'requester', is_client_visible: true },
      { ...twice, folder_id: randomUUID(), audience: 'shared_it', is_client_visible: false, entity_type: 'client', entity_id: owner.client_id },
    ]);
    const exported = await exportFrom(source), { record } = exported, file = await read(exported.path);
    expect(file.version).toBe('2.15.0');
    expect(record?.exclusions.filter(({ entity }) => entity === 'documents' || entity === 'document_folders') ?? []).toEqual([]);
    // Only the tenant's own export says whose a folder is: no `target_type` or `target_id` otherwise.
    expect(file.ownedFolders.length > 0).toBe(namesOwners);
    expect(await arrive(exported, 'Shared desk IT, moved')).toEqual({ ...plain, 'Audience client IT': ['shared_it', false] });
    // A package that does not name the owners combines the two folders, under the narrower audience.
    expect((await rows('document_folders', arrivedIn, { folder_name: 'Twice' })).map(row => [row.audience, row.is_client_visible]).sort())
      .toEqual(namesOwners ? [['requester', true], ['shared_it', false]] : [['shared_it', false]]);

    // Validation refuses an unknown value. Should one get past it, the record arrives private, whatever its client flag says.
    const unknown = (migrationJobId: string) => db('migration_staged_records').where({ migration_job_id: migrationJobId }).whereIn('entity_type', ['documents', 'document_folders'])
      .update({ payload: db.raw(`payload::jsonb || '{"audience": "everyone"}'::jsonb`) });
    expect(new Set(Object.values(await arrive(exported, 'Shared desk IT, altered', unknown)).map(value => JSON.stringify(value)))).toEqual(new Set([JSON.stringify(['organization_private', false])]));
  });

  it('reports imported software as paused while the operator switch is still pending', async () => {
    const source = await signUp(db, 'community', 'Paused source');
    const target = await signUp(db, 'community', 'Paused target');
    const client = await rows('clients', source.tenant).first('client_id');
    const [{ asset_id: assetId }] = await insertTestAssets(db, {
      tenant: source.tenant, client_id: client.client_id, asset_type: 'workstation',
      name: 'Paused workstation', asset_tag: 'PAUSED-1', status: 'active',
    });
    await syncAssetSoftwareList(db, source.tenant, assetId, [{ name: 'Paused Runtime', version: '1.0' }], new Date(), { source: 'ninjaone' });
    const { bytes } = await exportPackage(source);

    await db.raw(`ALTER TABLE asset_software ADD CONSTRAINT asset_software_legacy_writers_check
      CHECK (install_key = 'legacy' AND NOT installation_write_toggle AND inventory_source IS NULL) NOT VALID`);
    try {
      const { migrationJobId, review } = await uploadPackage(target, bytes);
      expect(await startTenantImport(migrationJobId, { fingerprint: review.fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: true });
      await expect(work()).rejects.toThrow('Transfer incomplete');
      expect((await rows('migration_record_outcomes', target.tenant, { action: 'failed' })).map(row => row.errors))
        .toEqual([['SOFTWARE_CHANGES_PAUSED']]);
    } finally {
      await db.raw('ALTER TABLE asset_software DROP CONSTRAINT asset_software_legacy_writers_check');
    }
  });

  it('keeps the earlier version and columns for an installation carried over from before the upgrade', async () => {
    const source = await signUp(db, 'community', 'Plain inventory');
    const client = await rows('clients', source.tenant).first('client_id');
    const [{ asset_id: assetId }] = await insertTestAssets(db, {
      tenant: source.tenant, client_id: client.client_id, asset_type: 'workstation',
      name: 'Plain workstation', asset_tag: 'PLAIN-1', status: 'active',
    });
    await syncAssetSoftwareList(db, source.tenant, assetId, [{ name: 'Plain Runtime', version: '1.0' }], new Date(), { source: 'ninjaone' });
    // Rows that predate the upgrade have neither value until a program is installed again.
    await rows('asset_software', source.tenant).update({ last_installed_at: null, installation_write_toggle: db.raw('NOT installation_write_toggle') });
    const { path } = await exportPackage(source);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.manifestRows()[0].format_version).toBe('2.13.0');
      expect(reader.allRows('software_installations')).toHaveLength(1);
      expect(reader.columnNames('software_installations')).not.toContain('architecture');
      expect(reader.columnNames('software_installations')).not.toContain('last_installed_at');
    } finally { reader.close(); }
  });

  // A column added to one of these tables shows up here. Carry it, declare it, or say in the list above why it stays.
  it('accounts for every column of the records it restores', async () => {
    const pinned = [CARRIED_BEFORE, ...LEFT_BEHIND.map(([, columns]) => columns)];
    const undecided: string[] = [], gone: string[] = [];
    for (const [entity, mapping] of [...Object.entries(CORE_DETAIL_MAPPING), ...Object.entries(WORKSPACE_MAPPING)] as Array<[AmpEntityType, { table: string; key: string; columns: Record<string, string> }]>) {
      if (AMP_BILLING_TABLES.includes(entity as never) || entity === 'services' || entity === 'time_records') continue;
      const known = new Set([mapping.key, ...Object.values(mapping.columns), ...Object.values(UNCARRIED_DETAILS[entity]?.details ?? {}).flat(), 'tenant', 'created_at', 'updated_at', 'created_by', 'updated_by']);
      const columns = Object.keys(await db(mapping.table).columnInfo()), decided = pinned.flatMap(list => list[entity]?.split(/\s+/) ?? []);
      const enterprise = LEFT_BEHIND_ENTERPRISE[entity]?.split(/\s+/) ?? [];
      undecided.push(...columns.filter(column => !known.has(column) && !decided.includes(column) && !enterprise.includes(column)).map(column => `${entity}: ${mapping.table}.${column}`));
      gone.push(...decided.filter(column => !columns.includes(column) || known.has(column)).map(column => `${entity}: ${mapping.table}.${column}`));
    }
    expect(undecided).toEqual([]);
    expect(gone).toEqual([]);
  });
});
