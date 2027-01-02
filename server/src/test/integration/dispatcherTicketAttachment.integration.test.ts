/**
 * Default PSA Dispatcher ticket attachment behavior against real Postgres, real catalog roles
 * and permissions, real RBAC, real authorization bundles, and real local storage.
 *
 * Covers cases 4–12 of DESIGN.md:
 *   4: Web uploadDocument to an accessible ticket creates and links the document.
 *   5: Resumable upload (create + chunk + complete) to an accessible ticket succeeds.
 *   6: Web and resumable upload to a ticket denied by record policy is refused with no document,
 *      file, or session row created.
 *   7: Upload with no target, to a client/asset/project task, or to a ticket + client is refused.
 *   8: createFolder, createArticle, createBlockDocument, and addDocument are refused with row
 *      counts unchanged.
 *   9: Discarding own comment attachment draft succeeds (Fix A).
 *  10: Discarding another user's draft changes nothing.
 *  11: Ticket upload with folder_path set to a tenant folder and to /Knowledge Base/Attachments
 *      files under the ticket and creates no tenant folder (Fix B).
 *  12: Control: Technician upload with folder_path respects the specified folder.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db/tenant')),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async () => {
  const rbac = await import('@alga-psa/auth/rbac');
  const { runWithTenant } = await import('@alga-psa/db');
  const withAuth = (action: any) => (...args: any[]) =>
    runWithTenant(ref.tenant, () => action(ref.user, { tenant: ref.tenant }, ...args));
  return {
    ...rbac,
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => null,
    getApiKeyUserOverride: () => null,
  };
});
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/core/jobRunnerAccessor', () => ({
  getJobRunner: async () => ({ scheduleJob: vi.fn(async () => ({ jobId: 'job-1' })) }),
}));

import { tenantDb } from '@alga-psa/db';
import { DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { clearCachedStorageConfig } from '@alga-psa/storage/config/storage';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  addDocument,
  createFolder,
  uploadDocument,
} from '../../../../packages/documents/src/actions/documentActions';
import { createBlockDocument } from '../../../../packages/documents/src/actions/documentBlockContentActions';
import { createArticle } from '../../../../packages/documents/src/actions/kbArticleActions';
import { discardCommentAttachmentDrafts } from '../../../../packages/tickets/src/actions/comment-actions/commentAttachmentDraftActions';
import { completeUploadHandler, createUploadHandler, putChunkHandler } from '@/lib/api/documentUploads/handlers';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { contentRange, request } from './support/documentUploadHarness';

const require = createRequire(import.meta.url);
const permissionsDir = path.resolve(__dirname, '../../../migrations/utils/permissions');
const { DEFAULT_ROLES } = require(path.join(permissionsDir, 'roleGrants.cjs'));
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));

const describeDb = await describeWithDb();
const HOOK_TIMEOUT = 600_000;

describeDb('default PSA Dispatcher ticket attachment behavior', () => {
  let db: Knex;
  let tenant: string;
  let localStorageDir: string;

  let adminId: string;
  let dispatcherId: string;
  let technicianId: string;

  let allowedClientId: string;
  let deniedClientId: string;
  let accessibleTicketId: string;
  let deniedTicketId: string;
  let assetId: string;
  let projectTaskId: string;
  const existingTenantFolder = '/Shared Reports';

  const priorStorageProvider = process.env.STORAGE_DEFAULT_PROVIDER;
  const priorStorageBasePath = process.env.STORAGE_LOCAL_BASE_PATH;

  const t = (name: string) => tenantDb(db, tenant).table(name);

  const asUser = (userId: string) => {
    ref.user = { user_id: userId, user_type: 'internal', tenant, is_inactive: false, roles: [] };
  };

  function makeFormData(name = 'note.txt', content = 'hello ticket', extra: Record<string, string> = {}): FormData {
    const form = new FormData();
    form.append('file', new File([content], name, { type: 'text/plain' }));
    for (const [key, value] of Object.entries(extra)) form.append(key, value);
    return form;
  }

  async function countTable(tableName: string): Promise<number> {
    const row = await t(tableName).count('* as n').first<{ n: string | number }>();
    return Number(row?.n ?? 0);
  }

  beforeAll(async () => {
    localStorageDir = mkdtempSync(path.join(tmpdir(), 'alga-dispatcher-attach-'));
    process.env.STORAGE_DEFAULT_PROVIDER = 'local';
    process.env.STORAGE_LOCAL_BASE_PATH = localStorageDir;
    clearCachedStorageConfig();
    StorageProviderFactory.clearProvider();

    db = await createTestDbConnection();
    ref.knex = db;

    // Fresh PSA tenant provisioned strictly from the real catalog (roles + permissions + default grants).
    tenant = await createTenant(db, `Dispatcher Attach ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    ref.tenant = tenant;

    const insertedRoles = await t('roles')
      .insert(
        DEFAULT_ROLES.psa
          .filter((role: any) => !role.legacy)
          .map((role: any) => ({
            tenant,
            role_name: role.roleName,
            description: `${role.roleName} (${role.msp ? 'msp' : 'client'})`,
            msp: role.msp,
            client: role.client,
          })),
      )
      .returning(['role_id', 'role_name', 'msp']);

    await syncPermissionCatalog(db, tenant, 'psa', { onDrift: 'throw' });

    const roleIdFor = (roleName: string) =>
      insertedRoles.find((r: any) => r.role_name === roleName && r.msp === true)!.role_id as string;

    adminId = await createUser(db, tenant, { user_type: 'internal' });
    dispatcherId = await createUser(db, tenant, { user_type: 'internal' });
    technicianId = await createUser(db, tenant, { user_type: 'internal' });

    await t('user_roles').insert([
      { tenant, user_id: adminId, role_id: roleIdFor('Admin') },
      { tenant, user_id: dispatcherId, role_id: roleIdFor('Dispatcher') },
      { tenant, user_id: technicianId, role_id: roleIdFor('Technician') },
    ]);

    // Seed the standard default ticket folder so ticket auto-filing resolves `/Tickets/Attachments`.
    await t('document_default_folders').insert({
      tenant,
      default_folder_id: randomUUID(),
      entity_type: 'ticket',
      folder_name: 'Attachments',
      folder_path: '/Tickets/Attachments',
      is_client_visible: false,
      sort_order: 1,
    });

    // Seed an existing tenant-level folder so case 11 can target a real tenant folder.
    await t('document_folders').insert({
      tenant,
      folder_id: randomUUID(),
      folder_path: existingTenantFolder,
      folder_name: 'Shared Reports',
      entity_id: null,
      entity_type: null,
      is_client_visible: false,
      created_by: adminId,
    });

    allowedClientId = await createClient(db, tenant, 'Allowed Client');
    deniedClientId = await createClient(db, tenant, 'Restricted Client');

    accessibleTicketId = randomUUID();
    deniedTicketId = randomUUID();
    await t('tickets').insert([
      {
        tenant,
        ticket_id: accessibleTicketId,
        ticket_number: 'DISP-1',
        client_id: allowedClientId,
        title: 'Accessible ticket',
        entered_by: adminId,
      },
      {
        tenant,
        ticket_id: deniedTicketId,
        ticket_number: 'DISP-2',
        client_id: deniedClientId,
        title: 'Restricted ticket',
        entered_by: adminId,
      },
    ]);

    assetId = randomUUID();
    await insertTestAssets(db, {
      tenant,
      asset_id: assetId,
      client_id: allowedClientId,
      asset_type: 'workstation',
      asset_tag: `DISP-${assetId.slice(0, 6)}`,
      name: 'Dispatcher Test Asset',
      status: 'active',
    });

    const projectStatusId = randomUUID();
    await t('statuses').insert({
      tenant,
      status_id: projectStatusId,
      name: `ProjOpen-${projectStatusId.slice(0, 6)}`,
      status_type: 'project',
      item_type: 'project',
      is_closed: false,
      order_number: 1,
      created_by: adminId,
    });
    const projectId = randomUUID();
    await t('projects').insert({
      tenant,
      project_id: projectId,
      client_id: allowedClientId,
      project_name: 'Dispatcher Test Project',
      wbs_code: `wbs-${projectId.slice(0, 8)}`,
      project_number: `P-${projectId.slice(0, 8)}`,
      status: projectStatusId,
      is_inactive: false,
      client_portal_config: { ...DEFAULT_CLIENT_PORTAL_CONFIG },
    });
    const mappingId = randomUUID();
    await t('project_status_mappings').insert({
      tenant,
      project_status_mapping_id: mappingId,
      project_id: projectId,
      status_id: projectStatusId,
      is_standard: false,
      display_order: 1,
      is_visible: true,
    });
    const phaseId = randomUUID();
    await t('project_phases').insert({
      tenant,
      phase_id: phaseId,
      project_id: projectId,
      phase_name: 'Phase 1',
      wbs_code: '1',
      status: 'active',
      order_number: 1,
    });
    projectTaskId = randomUUID();
    await t('project_tasks').insert({
      tenant,
      task_id: projectTaskId,
      phase_id: phaseId,
      project_status_mapping_id: mappingId,
      task_name: 'Task 1',
      wbs_code: '1.1',
    });

    // Real published authorization bundle restricting Dispatcher to allowedClientId's tickets.
    const bundle = await createAuthorizationBundle(db, {
      tenant,
      name: 'Dispatcher client ticket restriction',
      actorUserId: adminId,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [allowedClientId] },
      actorUserId: adminId,
    });
    await publishBundleRevision(db as any, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: adminId,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: dispatcherId,
      actorUserId: adminId,
    });
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    asUser(dispatcherId);
  });

  afterAll(async () => {
    if (priorStorageProvider === undefined) delete process.env.STORAGE_DEFAULT_PROVIDER;
    else process.env.STORAGE_DEFAULT_PROVIDER = priorStorageProvider;
    if (priorStorageBasePath === undefined) delete process.env.STORAGE_LOCAL_BASE_PATH;
    else process.env.STORAGE_LOCAL_BASE_PATH = priorStorageBasePath;
    clearCachedStorageConfig();
    StorageProviderFactory.clearProvider();
    if (localStorageDir) rmSync(localStorageDir, { recursive: true, force: true });
    await db?.destroy().catch(() => undefined);
  });

  it('4: web uploadDocument to an accessible ticket creates and links the document', async () => {
    const result = await uploadDocument(makeFormData('dispatcher-upload.txt'), {
      userId: dispatcherId,
      ticketId: accessibleTicketId,
    });

    expect(result).toMatchObject({ success: true });
    if (!('success' in result) || !result.success) throw new Error('expected uploadDocument to succeed');

    const doc = await t('documents').where({ document_id: result.document.document_id }).first();
    expect(doc).toBeDefined();
    expect(doc.document_name).toBe('dispatcher-upload.txt');
    expect(doc.folder_path).toBe('/Tickets/Attachments');

    const assoc = await t('document_associations')
      .where({ document_id: result.document.document_id, entity_type: 'ticket', entity_id: accessibleTicketId })
      .first();
    expect(assoc).toBeDefined();
  });

  it('5: resumable upload (create + chunk + complete) to an accessible ticket succeeds', async () => {
    const payload = Buffer.from('resumable dispatcher payload');
    const createRes = await createUploadHandler(
      request('POST', '/api/documents/uploads', {
        json: {
          fileName: 'resumable.txt',
          mimeType: 'text/plain',
          size: payload.length,
          entityType: 'ticket',
          entityId: accessibleTicketId,
        },
      }),
    );
    expect(createRes.status).toBe(201);
    const createdSession = await createRes.json();
    expect(createdSession.sessionId).toBeTruthy();

    const putRes = await putChunkHandler(
      request('PUT', `/api/documents/uploads/${createdSession.sessionId}`, {
        headers: contentRange(0, payload.length, payload.length),
        body: payload,
      }),
      createdSession.sessionId,
    );
    expect(putRes.status).toBe(200);

    const completeRes = await completeUploadHandler(
      request('POST', `/api/documents/uploads/${createdSession.sessionId}/complete`),
      createdSession.sessionId,
    );
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json();
    expect(completed.document?.document_id).toBeTruthy();

    const assoc = await t('document_associations')
      .where({ document_id: completed.document.document_id, entity_type: 'ticket', entity_id: accessibleTicketId })
      .first();
    expect(assoc).toBeDefined();
  });

  it('6: web and resumable upload to a ticket denied by record policy is refused with no document, file, or session row', async () => {
    const beforeDocs = await countTable('documents');
    const beforeFiles = await countTable('external_files');
    const beforeSessions = await countTable('document_upload_sessions');

    const webResult = await uploadDocument(makeFormData('denied.txt'), {
      userId: dispatcherId,
      ticketId: deniedTicketId,
    });
    expect(isActionPermissionError(webResult)).toBe(true);

    const resumableRes = await createUploadHandler(
      request('POST', '/api/documents/uploads', {
        json: {
          fileName: 'denied-resumable.txt',
          mimeType: 'text/plain',
          size: 16,
          entityType: 'ticket',
          entityId: deniedTicketId,
        },
      }),
    );
    expect(resumableRes.status).toBe(403);

    expect(await countTable('documents')).toBe(beforeDocs);
    expect(await countTable('external_files')).toBe(beforeFiles);
    expect(await countTable('document_upload_sessions')).toBe(beforeSessions);
  });

  it('7: upload with no target, to client/asset/project_task, or to ticket + client is refused', async () => {
    const beforeDocs = await countTable('documents');
    const beforeFiles = await countTable('external_files');

    const targets = [
      { userId: dispatcherId },
      { userId: dispatcherId, clientId: allowedClientId },
      { userId: dispatcherId, assetId },
      { userId: dispatcherId, projectTaskId },
      { userId: dispatcherId, ticketId: accessibleTicketId, clientId: allowedClientId },
    ];

    for (const options of targets) {
      const result = await uploadDocument(makeFormData('forbidden-target.txt'), options);
      expect(isActionPermissionError(result), JSON.stringify(options)).toBe(true);
    }

    expect(await countTable('documents')).toBe(beforeDocs);
    expect(await countTable('external_files')).toBe(beforeFiles);
  });

  it('8: createFolder, createArticle, createBlockDocument, and addDocument are refused with row counts unchanged', async () => {
    const beforeFolders = await countTable('document_folders');
    const beforeArticles = await countTable('kb_articles');
    const beforeDocs = await countTable('documents');

    expect(isActionPermissionError(await createFolder('/Dispatcher Folder'))).toBe(true);
    expect(isActionPermissionError(await createArticle({ title: 'No KB', articleType: 'how_to', audience: 'internal' }))).toBe(true);
    expect(isActionPermissionError(await createBlockDocument({ document_name: 'No Block', block_data: { type: 'doc', content: [] } }))).toBe(true);
    expect(isActionPermissionError(await addDocument({ document_name: 'No Doc', order_number: 0 }))).toBe(true);

    expect(await countTable('document_folders')).toBe(beforeFolders);
    expect(await countTable('kb_articles')).toBe(beforeArticles);
    expect(await countTable('documents')).toBe(beforeDocs);
  });

  it('9: discarding own comment attachment draft succeeds (Fix A)', async () => {
    const uploaded = await uploadDocument(makeFormData('draft-own.txt'), {
      userId: dispatcherId,
      ticketId: accessibleTicketId,
      commentAttachmentDraft: true,
    });
    expect(uploaded).toMatchObject({ success: true });
    if (!('success' in uploaded) || !uploaded.success) throw new Error('expected draft upload to succeed');

    const draftDocId = uploaded.document.document_id;
    const draftBefore = await t('ticket_comment_attachments')
      .where({ ticket_id: accessibleTicketId, document_id: draftDocId })
      .first();
    expect(draftBefore?.state).toBe('draft');

    const discarded = await discardCommentAttachmentDrafts({
      ticketId: accessibleTicketId,
      documentIds: [draftDocId],
    });
    expect(discarded.deletedDocumentIds).toEqual([draftDocId]);

    const draftAfter = await t('ticket_comment_attachments')
      .where({ ticket_id: accessibleTicketId, document_id: draftDocId })
      .first();
    expect(draftAfter?.state).toBe('removed');
  });

  it('10: discarding another user\'s comment attachment draft changes nothing', async () => {
    asUser(technicianId);
    const uploaded = await uploadDocument(makeFormData('draft-tech.txt'), {
      userId: technicianId,
      ticketId: accessibleTicketId,
      commentAttachmentDraft: true,
    });
    expect(uploaded).toMatchObject({ success: true });
    if (!('success' in uploaded) || !uploaded.success) throw new Error('expected technician draft upload to succeed');
    const techDraftDocId = uploaded.document.document_id;

    asUser(dispatcherId);
    const result = await discardCommentAttachmentDrafts({
      ticketId: accessibleTicketId,
      documentIds: [techDraftDocId],
    });
    expect(result.deletedDocumentIds).toEqual([]);

    const draftRow = await t('ticket_comment_attachments')
      .where({ ticket_id: accessibleTicketId, document_id: techDraftDocId })
      .first();
    expect(draftRow?.state).toBe('draft');
  });

  it('11: ticket upload with folder_path set to a tenant folder or /Knowledge Base/Attachments files under the ticket and creates no tenant folder (Fix B)', async () => {
    const beforeTenantFolders = await t('document_folders').whereNull('entity_id').select('folder_path');

    const toTenantFolder = await uploadDocument(makeFormData('sneak-tenant-folder.txt'), {
      userId: dispatcherId,
      ticketId: accessibleTicketId,
      folder_path: existingTenantFolder,
    });
    expect(toTenantFolder).toMatchObject({ success: true });
    if (!('success' in toTenantFolder) || !toTenantFolder.success) throw new Error('expected upload to succeed');
    expect(toTenantFolder.document.folder_path).toBe('/Tickets/Attachments');

    const toKbAttachments = await uploadDocument(makeFormData('sneak-kb-folder.txt'), {
      userId: dispatcherId,
      ticketId: accessibleTicketId,
      folder_path: '/Knowledge Base/Attachments',
    });
    expect(toKbAttachments).toMatchObject({ success: true });
    if (!('success' in toKbAttachments) || !toKbAttachments.success) throw new Error('expected upload to succeed');
    expect(toKbAttachments.document.folder_path).toBe('/Tickets/Attachments');

    // Resumable upload with folder_path also ignores it without document:create.
    const payload = Buffer.from('resumable folder_path check');
    const createRes = await createUploadHandler(
      request('POST', '/api/documents/uploads', {
        json: {
          fileName: 'resumable-kb-folder.txt',
          mimeType: 'text/plain',
          size: payload.length,
          entityType: 'ticket',
          entityId: accessibleTicketId,
          folderPath: '/Knowledge Base/Attachments',
        },
      }),
    );
    expect(createRes.status).toBe(201);
    const { sessionId } = await createRes.json();
    const putRes = await putChunkHandler(
      request('PUT', `/api/documents/uploads/${sessionId}`, {
        headers: contentRange(0, payload.length, payload.length),
        body: payload,
      }),
      sessionId,
    );
    expect(putRes.status).toBe(200);
    const completeRes = await completeUploadHandler(
      request('POST', `/api/documents/uploads/${sessionId}/complete`),
      sessionId,
    );
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json();
    const resumableDoc = await t('documents').where({ document_id: completed.document.document_id }).first();
    expect(resumableDoc?.folder_path).toBe('/Tickets/Attachments');

    const afterTenantFolders = await t('document_folders').whereNull('entity_id').select('folder_path');
    expect(afterTenantFolders.map((r: any) => r.folder_path).sort())
      .toEqual(beforeTenantFolders.map((r: any) => r.folder_path).sort());
    expect(afterTenantFolders.some((r: any) => r.folder_path === '/Knowledge Base/Attachments')).toBe(false);
  });

  it('12: control — Technician upload with folder_path respects the specified folder', async () => {
    asUser(technicianId);
    const uploaded = await uploadDocument(makeFormData('tech-folder.txt'), {
      userId: technicianId,
      ticketId: accessibleTicketId,
      folder_path: existingTenantFolder,
    });
    expect(uploaded).toMatchObject({ success: true });
    if (!('success' in uploaded) || !uploaded.success) throw new Error('expected technician upload to succeed');
    expect(uploaded.document.folder_path).toBe(existingTenantFolder);
  });
});
