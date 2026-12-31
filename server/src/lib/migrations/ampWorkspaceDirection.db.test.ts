import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AmpPackageBuilder, AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import { AMP_210_COLUMNS, AMP_211_COLUMNS, AMP_212_COLUMNS, AMP_28_COLUMNS, AMP_29_COLUMNS, AMP_BILLING_TABLES, AMP_ENTITY_REFERENCES, type AmpEntityType, type AmpTable } from '@alga-psa/migration-spec';

/**
 * Both transfer directions, each proved on its own installation.
 *
 * Direction is a deployment fact, not a code branch: the same reader, schema,
 * storage and worker run on either side. What differs is who operates the
 * destination and how the package reaches it — a hosted receiving account that
 * stops at its admin's review, or a secure file the receiving installation's
 * own administrator imports. Both are driven here end to end from the real
 * Settings export through the audited download, preflight, fresh provisioning,
 * the apply worker, reconciliation and activation, and the restored tenant is
 * compared against the source it came from.
 *
 * With `AMP_TRANSFER_PEER_DATABASE` the destination is a second installation —
 * a separate database with its own storage root — which is how a real transfer
 * runs. Without it both directions still run end to end, with the destination
 * tenant on the same installation as the source.
 */

/** Which installation the running step acts on, and which installation holds each role. */
const installations = vi.hoisted(() => ({
  current: 'source' as 'source' | 'destination',
  roles: { source: 'first', destination: 'second' } as Record<'source' | 'destination', Installation>,
}));
const here = () => installations.roles[installations.current];
const session = vi.hoisted(() => ({ allowed: false, user: { user_id: '', user_type: 'internal', tenant: '' } }));
let providers: Record<Installation, LocalStorageProvider>;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => providers[here()] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => connections[here()],
  createTenantKnex: async (tenant = session.user.tenant) => ({ knex: connections[here()], tenant }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => session.allowed }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => session.user }));

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { handleTenantExportJob } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { GET } from '@/app/api/migrations/exports/[exportJobId]/download/route';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

/** Two installations: each direction makes one of them the source and the other the destination. */
type Installation = 'first' | 'second';
const connections = {} as Record<Installation, Knex>;
let directory: string;

beforeAll(async () => {
  connections.first = openAmpTestDatabase(ampTestDatabaseName());
  const peer = process.env.AMP_TRANSFER_PEER_DATABASE;
  connections.second = peer ? openAmpTestDatabase(ampTestDatabaseName(peer)) : connections.first;
  directory = await mkdtemp(join(tmpdir(), 'amp-direction-test-'));
  providers = {
    first: new LocalStorageProvider({ type: 'local', basePath: join(directory, 'first-storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 }),
    second: new LocalStorageProvider({ type: 'local', basePath: join(directory, 'second-storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 }),
  };
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await connections.first?.destroy();
  if (connections.second !== connections.first) await connections.second?.destroy();
});

/** One ordinary tenant's book of business: the entities a transfer is compared on. */
async function seedSourceTenant(db: Knex, tenant: string, options: { coManagement: boolean }) {
  const id = Object.fromEntries(['user', 'client', 'contact', 'board', 'status', 'ticket', 'thread', 'comment', 'reply',
    'assetKind', 'asset', 'projectStatus', 'project', 'phase', 'task', 'file', 'document', 'profile', 'region', 'rate',
    'serviceType', 'service', 'contract', 'assignment', 'line', 'config', 'invoice', 'charge', 'payment', 'credit',
    'deposit', 'independentContact', 'role', 'managedRole', 'permission', 'workflowTask', 'workflowCreated', 'workflowCompleted', 'sponsor', 'sponsorClient', 'relationship'].map(key => [key, randomUUID()])) as Record<string, string>;
  const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  await db('tenants').insert({ tenant, client_name: 'Transferring workspace', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await insert('users', { user_id: id.user, username: `owner-${id.user}`, email: `${id.user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  // A platform-owned role the destination would refuse, beside an ordinary one that travels.
  await insert('roles', { role_id: id.role, role_name: 'Dispatcher', msp: true, client: false });
  await insert('roles', { role_id: id.managedRole, role_name: 'Seat Technician', msp: true, client: false, managed_by: 'co-managed-seat' });
  await insert('permissions', { permission_id: id.permission, resource: 'ticket', action: 'read', msp: true, client: false });
  for (const role_id of [id.role, id.managedRole]) {
    await insert('role_permissions', { role_id, permission_id: id.permission });
    await insert('user_roles', { user_id: id.user, role_id });
  }
  await insert('clients', { client_id: id.client, client_name: 'Customer organization', default_currency_code: 'USD', created_at: '2018-04-05T06:07:08.000Z' });
  await insert('contacts', { contact_name_id: id.contact, client_id: id.client, full_name: 'Customer Contact', email: 'primary@example.invalid', created_at: '2019-02-03T04:05:06.000Z' });
  // The product allows a contact that belongs to no client.
  await insert('contacts', { contact_name_id: id.independentContact, full_name: 'Independent Contact', email: 'independent@example.invalid' });
  await insert('workflow_tasks', { task_id: id.workflowTask, execution_id: randomUUID(), task_definition_type: 'system', system_task_definition_task_type: 'workflow_error', title: 'Approve the quote', status: 'completed', created_by: id.user });
  await insert('workflow_task_history', { history_id: id.workflowCreated, task_id: id.workflowTask, action: 'create', to_status: 'pending', user_id: id.user, timestamp: '2026-10-01T09:00:00.000Z' });
  await insert('workflow_task_history', { history_id: id.workflowCompleted, task_id: id.workflowTask, action: 'complete', from_status: 'pending', to_status: 'completed', user_id: id.user, timestamp: '2026-10-02T09:00:00.000Z', details: JSON.stringify({ approved: true }) });
  await insert('boards', { board_id: id.board, board_name: 'Service Desk' });
  await insert('statuses', { status_id: id.status, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 0, board_id: id.board });
  await insert('tickets', { ticket_id: id.ticket, ticket_number: 'T-77', title: 'Transferred request', client_id: id.client,
    board_id: id.board, status_id: id.status, entered_by: id.user, entered_at: '2025-02-03T08:30:00.000Z' });
  await insert('comment_threads', { thread_id: id.thread, root_comment_id: id.comment, ticket_id: id.ticket, is_internal: false, collaboration_audience: 'requester', created_by: id.user });
  await insert('comments', { comment_id: id.comment, ticket_id: id.ticket, thread_id: id.thread, user_id: id.user, note: 'Customer message', is_internal: false, is_resolution: false });
  await insert('comments', { comment_id: id.reply, ticket_id: id.ticket, thread_id: id.thread, parent_comment_id: id.comment, user_id: id.user, note: 'Reply message', is_internal: false, is_resolution: false });
  await insert('asset_type_registry', { type_id: id.assetKind, slug: 'workstation', name: 'Workstation', fields_schema: JSON.stringify([]), is_builtin: true });
  await insert('assets', { asset_id: id.asset, asset_tag: `asset-${id.asset}`, name: 'Customer laptop', status: 'active', client_id: id.client, asset_type: 'workstation', contact_name_id: id.contact });
  await insert('statuses', { status_id: id.projectStatus, name: 'Active', status_type: 'project', item_type: 'project', order_number: 0 });
  await insert('projects', { project_id: id.project, project_name: 'Deployment', client_id: id.client, status: id.projectStatus, project_number: 'P-9', wbs_code: '1' });
  await insert('project_phases', { phase_id: id.phase, project_id: id.project, phase_name: 'Build', status: 'pending', order_number: 0, wbs_code: '1.1' });
  await insert('project_tasks', { task_id: id.task, phase_id: id.phase, task_name: 'Configure', wbs_code: '1.1.1' });
  // Each record has its own /Attachments, the workspace has one, and one is left of a deleted ticket.
  for (const [entity_type, entity_id] of [[null, null], ['ticket', id.ticket], ['project_task', id.task], ['ticket', randomUUID()]]) {
    await insert('document_folders', { folder_id: randomUUID(), folder_path: '/Attachments', folder_name: 'Attachments', entity_type, entity_id });
  }
  const policy = randomUUID();
  await insert('sla_policies', { sla_policy_id: policy, policy_name: 'Gold' });
  await insert('sla_notification_thresholds', { threshold_id: randomUUID(), sla_policy_id: policy, threshold_percent: 90, channels: ['in_app', 'email'] });
  const content = Buffer.from(`runbook bytes for ${tenant}`);
  const storagePath = `${tenant}/uploads/${id.file}`;
  await providers[installations.roles.source].upload(Readable.from([content]), storagePath, { size: content.length, mime_type: 'text/plain' });
  await insert('external_files', { file_id: id.file, file_name: id.file, original_name: 'runbook.txt', mime_type: 'text/plain', file_size: content.length, storage_path: storagePath, uploaded_by_id: id.user });
  await insert('documents', { document_id: id.document, document_name: 'Runbook', user_id: id.user, created_by: id.user, file_id: id.file, content: 'Runbook body' });
  // Billing: the contract an invoice was raised under, the catalog behind it,
  // and the payments and credit that decide what the customer still owes.
  await insert('default_billing_settings', { default_currency_code: 'USD' });
  await insert('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Billing partition', is_default: true });
  await insert('tax_regions', { region_code: 'AMP', region_name: 'Local' });
  await insert('tax_rates', { tax_rate_id: id.rate, region_code: 'AMP', tax_percentage: 5, start_date: '2026-01-01', currency_code: 'USD' });
  await insert('service_types', { id: id.serviceType, name: 'Support' });
  await insert('service_catalog', { service_id: id.service, service_name: 'Support hour', custom_service_type_id: id.serviceType, billing_method: 'hourly', tax_rate_id: id.rate });
  await insert('service_prices', { service_id: id.service, rate: 10000, currency_code: 'USD', effective_date: '2026-01-01' });
  await insert('contracts', { contract_id: id.contract, contract_name: 'Support', currency_code: 'USD', owner_client_id: id.client });
  await insert('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, billing_profile_id: id.profile, start_date: '2026-01-01', is_active: true });
  await insert('contract_lines', { contract_line_id: id.line, contract_id: id.contract, contract_line_name: 'Hourly', contract_line_type: 'Hourly', billing_timing: 'arrears' });
  await insert('contract_line_services', { contract_line_id: id.line, service_id: id.service, quantity: 1 });
  await insert('contract_line_service_configuration', { config_id: id.config, contract_line_id: id.line, service_id: id.service, configuration_type: 'Hourly' });
  await insert('invoices', { invoice_id: id.invoice, client_contract_id: id.assignment, invoice_number: 'INV-000412', client_id: id.client,
    billing_profile_id: id.profile, invoice_date: '2026-11-01', due_date: '2026-12-01', subtotal: 10000, tax: 500, total_amount: 10500,
    credit_applied: 1000, status: 'partially_paid', currency_code: 'USD' });
  await insert('invoice_charges', { invoice_id: id.invoice, item_id: id.charge, service_id: id.service, description: 'Support', quantity: 1, unit_price: 10000, net_amount: 10000, tax_amount: 500, total_price: 10500 });
  await insert('invoice_payments', { payment_id: id.payment, invoice_id: id.invoice, amount: 3500, status: 'completed', payment_method: 'check' });
  await insert('transactions', { transaction_id: id.deposit, invoice_id: id.invoice, client_id: id.client, billing_profile_id: id.profile,
    type: 'credit_issuance', amount: 2500, balance_after: 2500, currency_code: 'USD' });
  await insert('credit_tracking', { credit_id: id.credit, client_id: id.client, transaction_id: id.deposit, billing_profile_id: id.profile,
    amount: '2500.00', remaining_amount: '1500.00', currency_code: 'USD', is_expired: false });
  if (options.coManagement) {
    await db('tenants').insert({ tenant: id.sponsor, client_name: 'Sponsoring MSP', email: `sponsor-${id.sponsor}@example.invalid`, product_code: 'psa' });
    await db('clients').insert({ tenant: id.sponsor, client_id: id.sponsorClient, client_name: 'Co-managed customer' });
    await insert('co_management_relationships', { relationship_id: id.relationship, sponsor_tenant: id.sponsor, sponsor_client_id: id.sponsorClient,
      state: 'active', accepted_at: db.fn.now(), accepted_by: id.user });
  }
  return id;
}

/** What the two installations are compared on, read the same way on each side. */
async function census(db: Knex, tenant: string) {
  const own = (table: string) => db(table).where({ tenant });
  const count = async (table: string) => Number((await (table === 'external_files'
    // The package the export itself wrote is product output, declared as withheld
    // and never carried as tenant content, so it is not part of the comparison.
    ? own(table).whereRaw("coalesce(metadata->>'alga_artifact', '') = ''")
    : own(table)).count({ value: '*' }))[0].value);
  const invoice = await own('invoices').first();
  const paid = await own('invoice_payments').sum({ value: 'amount' }).first();
  const credit = await own('credit_tracking').first();
  const ticket = await own('tickets').first();
  const document = await own('documents').first();
  const file = await own('external_files').where({ file_id: document?.file_id }).first();
  return {
    counts: Object.fromEntries(await Promise.all(['clients', 'contacts', 'tickets', 'comments', 'ticket_comment_attachments', 'assets',
      'projects', 'project_phases', 'project_tasks', 'documents', 'external_files', 'contracts', 'client_contracts', 'contract_lines',
      'invoices', 'invoice_charges', 'invoice_payments', 'credit_tracking', 'transactions'].map(async table => [table, await count(table)]))),
    opened: new Date(ticket.entered_at).toISOString(),
    recognised: { number: ticket.ticket_number, client: (await own('clients').first()).created_at, contact: (await own('contacts').where({ email: 'primary@example.invalid' }).first()).created_at },
    channels: await own('sla_notification_thresholds').pluck('channels'),
    folders: [await own('document_folders').whereNull('entity_id').pluck('folder_path'), await own('document_folders').where({ entity_type: 'ticket', entity_id: ticket.ticket_id }).pluck('folder_path'),
      await own('document_folders').where({ entity_type: 'project_task', entity_id: (await own('project_tasks').first()).task_id }).pluck('folder_path')],
    currency: invoice.currency_code,
    totals: { total: Number(invoice.total_amount), tax: Number(invoice.tax), applied: Number(invoice.credit_applied), paid: Number(paid?.value ?? 0) },
    outstanding: Number(invoice.total_amount) - Number(invoice.credit_applied) - Number(paid?.value ?? 0),
    remainingCredit: Number(credit.remaining_amount),
    contactOfAsset: (await own('assets').first()).contact_name_id === (await own('contacts').where({ email: 'primary@example.invalid' }).first()).contact_name_id,
    taskOfProject: (await own('project_tasks').first()).phase_id === (await own('project_phases').first()).phase_id,
    storagePath: file.storage_path,
  };
}

const directions = [
  { name: 'self-hosted source to a hosted destination', handoff: 'receiving-account', coManagement: true },
  { name: 'hosted source to a self-hosted destination', handoff: 'secure-file', coManagement: false },
] as const;

describe('Alga to Alga tenant transfer, both directions', () => {
  for (const direction of directions) {
    it(`transfers a whole tenant ${direction.name}`, async () => {
      // Each direction runs the opposite way across the same two installations.
      installations.roles = direction.handoff === 'receiving-account'
        ? { source: 'first', destination: 'second' }
        : { source: 'second', destination: 'first' };
      const sourceDb = connections[installations.roles.source], destinationDb = connections[installations.roles.destination];
      const sourceTenant = randomUUID(), destinationTenant = randomUUID();
      const seeded = await seedSourceTenant(sourceDb, sourceTenant, { coManagement: direction.coManagement });
      const path = join(directory, `${direction.handoff}.amp`);
      vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
      vi.mocked(publishWorkflowEvent).mockClear();
      try {
        // 1. The source tenant's own Settings export, run by its background worker.
        installations.current = 'source';
        session.user = { user_id: seeded.user, user_type: 'internal', tenant: sourceTenant };
        session.allowed = true;
        const repository = new TenantExportJobRepository(sourceDb, sourceTenant);
        const { exportJobId } = await repository.create({ requestedBy: seeded.user, formats: ['amp'], includeFiles: true });
        await handleTenantExportJob({ id: randomUUID(), data: { tenantId: sourceTenant, userId: seeded.user, exportJobId } } as Parameters<typeof handleTenantExportJob>[0]);
        const record = await repository.get(exportJobId);
        expect(record?.state, record?.error ?? undefined).toBe('completed');
        const artifact = record!.artifacts[0];

        // 2. The audited download the operator actually carries to the destination.
        const response = await GET(new Request(`https://source.invalid/api/migrations/exports/${exportJobId}/download?artifact=amp`,
          { headers: { 'sec-fetch-site': 'same-origin' } }), { params: Promise.resolve({ exportJobId }) });
        expect(response.status).toBe(200);
        const bytes = Buffer.from(await response.arrayBuffer());
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(artifact.sha256);
        expect(bytes).toHaveLength(artifact.size);
        expect(response.headers.get('content-length')).toBe(String(artifact.size));
        expect(response.headers.get('content-disposition')).toContain(artifact.fileName);
        expect(record).toMatchObject({ packageId: expect.any(String), expiresAt: expect.any(String), rowCounts: { tickets: 1, invoices: 1 } });
        expect(record!.exclusions.length).toBeGreaterThan(0);
        await writeFile(path, bytes);
        expect(validateAmpPackage(path)).toMatchObject({ valid: true, manifest: { format_version: '2.13.0' } });
        expect(await sourceDb('tenant_export_downloads').where({ tenant: sourceTenant, export_job_id: exportJobId })).toHaveLength(1);

        installations.current = 'destination';
        if (direction.handoff === 'receiving-account') {
          // A hosted destination has an account: the admin uploads the package there and the
          // import stops at its admin's review without staging a single record.
          const { createUploadSession, receiveChunk, completeUploadSession } = await import('@alga-psa/documents/lib/documentUploadSessions');
          const { handleMigrationPrepareJob } = await import('@alga-psa/jobs/handlers/migrationPrepareHandler');
          const receivingTenant = randomUUID(), receivingUser = randomUUID(), uploadJob = randomUUID();
          await destinationDb('tenants').insert({ tenant: receivingTenant, client_name: 'Receiving account', email: `receiver-${receivingTenant}@example.invalid`, product_code: 'psa' });
          const [user] = await destinationDb('users').insert({ tenant: receivingTenant, user_id: receivingUser, username: receivingUser,
            email: `${receivingUser}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false }).returning('*');
          const receiver = { knex: destinationDb, tenant: receivingTenant, user };
          session.allowed = false;
          await expect(createUploadSession({ ...receiver, purpose: 'migration-source', fileName: 'transfer.amp', mimeType: null,
            size: bytes.length, entityType: null, entityId: null })).rejects.toMatchObject({ code: 'FORBIDDEN' });
          session.allowed = true;
          const { sessionId } = await createUploadSession({ ...receiver, purpose: 'migration-source', fileName: 'transfer.amp',
            mimeType: null, size: bytes.length, entityType: null, entityId: null });
          await receiveChunk({ knex: destinationDb, tenant: receivingTenant, userId: receivingUser, sessionId, contentLength: String(bytes.length),
            contentRange: `bytes 0-${bytes.length - 1}/${bytes.length}`, body: new Response(bytes).body });
          const { runWithTenant } = await import('@alga-psa/db');
          const { file } = await runWithTenant(receivingTenant, () => completeUploadSession({ ...receiver, sessionId }));
          await destinationDb('migration_jobs').insert({ tenant: receivingTenant, migration_job_id: uploadJob, owner_user_id: receivingUser,
            source_type: 'amp', state: 'uploaded', source_file_name: 'transfer.amp', source_file_id: file!.file_id, source_file_ids: JSON.stringify([file!.file_id]) });
          await handleMigrationPrepareJob(randomUUID(), { tenantId: receivingTenant, userId: receivingUser, migrationJobId: uploadJob });
          const handoff = await destinationDb('migration_jobs').where({ tenant: receivingTenant, migration_job_id: uploadJob }).first();
          expect(handoff, handoff.error).toMatchObject({ created_target: false, state: 'transfer_review', entity_type: 'workspaces', failure_code: null, package_sha256: artifact.sha256 });
          expect(await destinationDb('migration_staged_records').where({ tenant: receivingTenant, migration_job_id: uploadJob })).toHaveLength(0);
        }

        // 3. Read-only preflight on the destination installation, before anything exists there.
        const preflight = await preflightWorkspaceTransfer(destinationDb, path, destinationTenant);
        expect(preflight.issues, JSON.stringify(preflight.issues)).toEqual([]);
        expect(preflight.state).toBe('ready');
        expect(await destinationDb('tenants').where({ tenant: destinationTenant }).first()).toBeUndefined();

        // 4. Provision the fresh destination and apply through the ordinary worker.
        const installer = new AmpWorkspaceImportService(destinationDb);
        const input = { packagePath: path, targetTenant: destinationTenant, name: 'Transferred tenant',
          email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: artifact.sha256 };
        const admitted = await installer.importPackage(input);
        expect(admitted.state).toBe('ready');
        vi.stubEnv('DB_HOST_ADMIN', String(destinationDb.client.connectionSettings.host));
        vi.stubEnv('DB_PORT_ADMIN', String(destinationDb.client.connectionSettings.port));
        await installer.dispatch(destinationTenant, admitted.migrationJobId, artifact.sha256, async data => {
          const id = randomUUID();
          await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
          return id;
        });
        const job = await destinationDb('migration_jobs').where({ tenant: destinationTenant, migration_job_id: admitted.migrationJobId }).first();
        expect(await destinationDb('migration_record_outcomes').where({ tenant: destinationTenant, action: 'failed' })).toEqual([]);
        expect(job.state, job.error).toBe('completed');

        // 5. The restored tenant answers for the same book of business.
        installations.current = 'source';
        const before = await census(sourceDb, sourceTenant);
        installations.current = 'destination';
        const after = await census(destinationDb, destinationTenant);
        expect(after.counts).toEqual(before.counts);
        expect(after.opened).toBe(before.opened);
        expect(after.recognised).toEqual(before.recognised);
        expect(after.channels).toEqual([['in_app', 'email']]);
        expect(after.folders).toEqual([['/Attachments'], ['/Attachments'], ['/Attachments']]);
        expect(await destinationDb('document_folders').where({ tenant: destinationTenant })).toHaveLength(3);
        expect(after.currency).toBe(before.currency);
        expect(after.totals).toEqual(before.totals);
        expect(after.outstanding).toBe(6000);
        expect(after.remainingCredit).toBe(before.remainingCredit);
        expect(after.contactOfAsset).toBe(true);
        expect(after.taskOfProject).toBe(true);
        expect(await destinationDb('contacts').where({ tenant: destinationTenant, email: 'independent@example.invalid' }).first())
          .toMatchObject({ full_name: 'Independent Contact', client_id: null });
        expect((await destinationDb('roles').where({ tenant: destinationTenant })).map(row => row.role_name)).toEqual(['Dispatcher']);
        expect(await destinationDb('role_permissions').where({ tenant: destinationTenant })).toHaveLength(1);
        expect(await destinationDb('user_roles').where({ tenant: destinationTenant })).toHaveLength(1);
        // Workflow history is restored as evidence of who did what and when, not as a live task.
        const evidence = (await destinationDb('audit_logs').where({ tenant: destinationTenant, operation: 'amp_workflow_history_imported', table_name: 'workflow_task_history' }))
          .map(row => row.details).sort((left, right) => left.amp_record.occurred_at.localeCompare(right.amp_record.occurred_at));
        const author = await destinationDb('users').where({ tenant: destinationTenant, username: `owner-${seeded.user}` }).first();
        expect(evidence.map(item => [item.amp_record.action, item.amp_record.previous_state, item.amp_record.state, item.amp_record.author_name, item.amp_references.author_package_record_id.id])).toEqual([
          ['create', null, 'pending', 'Robin Operator', author.user_id], ['complete', 'pending', 'completed', 'Robin Operator', author.user_id]]);
        expect(await destinationDb('workflow_tasks').where({ tenant: destinationTenant })).toHaveLength(0);
        // The bytes travelled in the package and were written to the destination's own storage.
        expect(after.storagePath).not.toBe(before.storagePath);
        const restored = await providers[installations.roles.destination].getReadStream(after.storagePath);
        const chunks: Buffer[] = []; for await (const chunk of restored) chunks.push(Buffer.from(chunk));
        expect(createHash('sha256').update(Buffer.concat(chunks)).digest('hex'))
          .toBe(createHash('sha256').update(readFileSync(join(directory, `${installations.roles.source}-storage`, before.storagePath))).digest('hex'));
        const summary = (await destinationDb('migration_reports').where({ tenant: destinationTenant,
          migration_job_id: admitted.migrationJobId, report_type: 'transfer' }).first()).summary;
        expect(summary.currencies.USD).toMatchObject({ total: '10500', tax: '500', paid: '3500', appliedCredit: '1000', outstanding: '6000' });
        // Nothing of the source's own authority or connections travelled, and nothing was dispatched.
        for (const table of ['sessions', 'co_management_relationships']) {
          expect(await destinationDb(table).where({ tenant: destinationTenant }), table).toHaveLength(0);
        }
        expect(publishWorkflowEvent).not.toHaveBeenCalled();

        // 6. Retry is idempotent, and activation is the only thing that lifts the gate.
        expect((await installer.importPackage(input)).state).toBe('completed');
        expect(await destinationDb('invoices').where({ tenant: destinationTenant })).toHaveLength(1);
        expect(await destinationDb('users').where({ tenant: destinationTenant, is_inactive: false })).toHaveLength(0);
        expect(await destinationDb('tenants').where({ tenant: destinationTenant }).first()).toMatchObject({ suspended_reason: 'amp_workspace_review' });
        expect((await installer.activate(destinationTenant, admitted.migrationJobId, artifact.sha256)).state).toBe('activated');
        expect(await destinationDb('client_contracts').where({ tenant: destinationTenant }).first()).toMatchObject({ is_active: true });
        expect(await destinationDb('users').where({ tenant: destinationTenant, is_inactive: false })).toHaveLength(0);

        if (direction.handoff === 'secure-file') {
          // A 2.3 export of the same tenant has no billing domain. It is refused
          // with recovery instructions instead of restoring a partial tenant.
          const older = join(directory, 'older-reader.amp');
          const reader = new AmpSqliteReader(path);
          try {
            const billing = new Set<string>(AMP_BILLING_TABLES);
            const rows = Object.fromEntries(reader.tableNames().filter(table => table !== 'amp_manifest' && !billing.has(table))
              .map(table => {
                const edges = (AMP_ENTITY_REFERENCES[table as AmpEntityType] ?? []).filter(edge => billing.has(edge.targetTable));
                const detached = Object.fromEntries([...edges.map(edge => edge.column), ...AMP_28_COLUMNS[table] ?? [], ...AMP_29_COLUMNS[table] ?? [], ...AMP_210_COLUMNS[table] ?? [], ...AMP_211_COLUMNS[table] ?? [], ...AMP_212_COLUMNS[table] ?? []].map(column => [column, null]));
                // Nor could it say anything about a billing record, such as an invoice without a PDF.
                return [table, reader.allRows(table as AmpTable).filter(row => !billing.has(String(row.entity_type))).map(row => ({ ...row, ...detached }))];
              }));
            new AmpPackageBuilder(older).write({ ...reader.manifestRows()[0], package_id: randomUUID(), format_version: '2.3.0' }, rows,
              reader.attachmentDigests().map(sha256 => ({ sha256, size: reader.attachmentSize(sha256)!, filePath: reader.attachmentPath(sha256)! })));
          } finally { reader.close(); }
          const refused = await preflightWorkspaceTransfer(destinationDb, older, randomUUID());
          expect(refused.state).not.toBe('ready');
          const capability = refused.issues.find(issue => issue.code === 'TRANSFER_CAPABILITY_MISSING');
          expect(capability?.recovery).toBeTruthy();
        }
      } finally {
        session.allowed = false;
        installations.current = 'source';
        vi.unstubAllEnvs();
      }
    }, 180_000);
  }
});
