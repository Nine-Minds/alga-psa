/** Isolated PostgreSQL only. Set TASK_DESCRIPTION_TEST_DATABASE_URL to a database named with mc15. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const auth = vi.hoisted(() => ({
  user: { user_id: '', tenant: '', user_type: 'internal' },
  tenant: '', denied: '', projectAllowed: true, governed: false, documentAllowed: true,
  db: null as any, deleteFile: vi.fn(), failChecklist: false, lookupPhase: false,
  visibility: null as any, readableProject: null as string | null,
}));
vi.mock('@shared/workflow/runtime/actions/businessOperations/shared', async original => ({
  ...await original<any>(),
  withTenantTransaction: async (_ctx: unknown, fn: any) => withTransaction(auth.db, trx => fn({ tenantId: auth.tenant, actorUserId: auth.user.user_id, trx })),
  requirePermission: async () => {}, writeRunAudit: async () => {},
  rethrowAsStandardError: (_ctx: unknown, error: unknown) => { throw error; },
}));
vi.mock('@alga-psa/authorization/kernel', async original => ({
  ...await original<any>(),
  createAuthorizationKernel: () => ({ authorizeResource: async () => ({ allowed: auth.projectAllowed }) }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn(auth.user, { tenant: auth.tenant }, ...args), localizeActionError: (error: unknown) => error, withOptionalAuth: (fn: any) => fn }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async () => async () => auth.projectAllowed,
  createProjectReadDecider: async () => async (project: any) => ({ allowed: auth.projectAllowed && (!auth.readableProject || auth.readableProject === project.project_id), redactedFields: [] }),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied }));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({ getClientContactVisibilityContext: async () => auth.visibility }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  isResolverGovernedUser: async () => auth.governed,
  isDocumentAssociationCreateAllowed: async () => auth.denied !== 'document:associate',
}));
vi.mock('@shared/lib/documentAccess', () => ({ loadAuthorizedDocumentById: async () => auth.documentAllowed ? {} : null }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { deleteFile: auth.deleteFile } }));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({ uploadDocument: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: auth.db }) }));

// Exercise the real action transaction boundaries with a minimal task model:
// its SQL uses the action's transaction, without unrelated scheduling fixtures.
vi.mock('../models/projectTask', () => ({ default: {
  addTask: async (trx: any, tenant: string, phaseId: string, data: any) => (await trx('project_tasks').insert({
    tenant, task_id: randomUUID(), phase_id: phaseId, ...data,
  }).returning('*'))[0],
  updateTask: async (trx: any, tenant: string, taskId: string, data: any) => (await trx('project_tasks').where({ tenant, task_id: taskId }).update(data).returning('*'))[0],
  getTaskById: (trx: any, tenant: string, taskId: string) => trx('project_tasks').where({ tenant, task_id: taskId }).first(),
  deleteChecklistItems: async () => undefined,
  addChecklistItem: async () => { if (auth.failChecklist) throw new Error('checklist write failed'); },
} }));
vi.mock('../models/project', () => ({ default: {
  getById: (trx: any, tenant: string, projectId: string) => trx('projects').where({ tenant, project_id: projectId }).first(),
  getPhases: (trx: any, tenant: string, projectId: string) => trx('project_phases').where({ tenant, project_id: projectId }),
  getProjectStatusMappings: (trx: any, tenant: string) => trx('project_status_mappings').where({ tenant }),
  getPhaseById: async (trx: any, tenant: string, phaseId: string) => auth.lookupPhase ? trx('project_phases').where({ tenant, phase_id: phaseId }).first() : null,
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  assertProjectReadAllowed: async () => { if (!auth.projectAllowed) throw new Error('Permission denied'); },
  assertProjectMutationAllowed: async () => { if (!auth.projectAllowed) throw new Error('Permission denied: Cannot edit this project'); },
  createProjectReadDecider: async () => async () => ({ allowed: auth.projectAllowed, redactedFields: [], governed: false }),
}));
import { importPhasesAndTasks } from './phaseTaskImportActions';
import { registerProjectActions } from '@shared/workflow/runtime/actions/businessOperations/projects';
import { getActionRegistryV2 } from '@shared/workflow/runtime/registries/actionRegistry';
import { deniedTaskDescriptionDrafts } from '@shared/lib/taskDescriptionDraftAuthorization';
import { addTaskToPhase, updateTaskWithChecklist, duplicateTaskToPhase } from './projectTaskActions';

import { associateCopiedTaskDescriptionImages, lockTaskDescriptionSession, commitTaskDescriptionImages, validateTaskDescriptionImageReferences, DESCRIPTION_SESSIONS } from '@shared/lib/taskDescriptionUploadSession';
import { discardTaskDescriptionImages, getTaskDescriptionUploadStatus } from '@alga-psa/documents/actions/taskDescriptionUploadActions';
import { serializeTaskDescriptions, parseTaskRichTextContent } from '../lib/taskRichText';
import { deniedTaskDocuments } from '@shared/lib/taskDocumentAuthorization';

const url = process.env.TASK_DESCRIPTION_TEST_DATABASE_URL;
if (url && !new URL(url).pathname.includes('mc15')) throw new Error('Description test database name must contain mc15');
const suite = url ? describe : describe.skip;
suite('description upload transactions (isolated PostgreSQL)', () => {
  let db: Knex;
  const schema = `description_mc15_${randomUUID().replaceAll('-', '')}`;
  const phaseId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const documentId = randomUUID();
  const fileId = randomUUID();
  let scope: { sessionId: string; phaseId: string; taskId?: string };
  const blocks: any[] = [
    { type: 'paragraph', content: [{ type: 'text', text: 'before', styles: { bold: true } }] },
    { type: 'image', props: { url: `/api/documents/view/${fileId}`, caption: 'Screenshot', previewWidth: 420 } },
    { type: 'bulletListItem', content: [{ type: 'text', text: 'after', styles: {} }], children: [
      { type: 'image', props: { url: `/api/documents/view/${fileId}`, caption: 'nested' } },
    ] },
  ];

  beforeAll(async () => {
    db = knexFactory({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 4 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    auth.db = db;
    auth.tenant = randomUUID();
    auth.user = { user_id: randomUUID(), tenant: auth.tenant, user_type: 'internal' };
    const migration = createRequire(import.meta.url)('../../../../server/migrations/20261211120000_task_description_upload_sessions.cjs');
    await migration.up(db);
    await db.schema.createTable('users', t => { t.uuid('tenant'); t.uuid('user_id'); t.text('user_type'); });
    await db('users').insert(auth.user);
    await db.schema.createTable('user_roles', t => { t.uuid('tenant'); t.uuid('user_id'); t.uuid('role_id'); });
    await db.schema.createTable('team_members', t => { t.uuid('tenant'); t.uuid('user_id'); t.uuid('team_id'); });
    registerProjectActions();
    await db.schema.createTable('projects', t => {
      t.uuid('tenant'); t.uuid('project_id'); t.uuid('client_id'); t.uuid('assigned_to');
      t.uuid('contact_name_id'); t.boolean('is_inactive').defaultTo(false); t.jsonb('client_portal_config');
    });
    await db.schema.createTable('project_phases', t => { t.uuid('tenant'); t.uuid('phase_id'); t.uuid('project_id'); t.text('phase_name').defaultTo('Phase'); });
    await db.schema.createTable('project_tasks', t => { t.uuid('tenant'); t.uuid('task_id'); t.uuid('phase_id'); t.text('description'); t.text('description_rich_text'); t.text('task_name'); t.text('order_key'); t.uuid('project_status_mapping_id'); t.uuid('assigned_to'); t.text('task_type_key'); t.integer('estimated_hours'); t.date('start_date'); t.date('due_date'); t.timestamp('created_at'); t.timestamp('updated_at'); t.uuid('priority_id'); t.uuid('service_id'); });
    await db.schema.createTable('project_status_mappings', t => { t.uuid('tenant'); t.uuid('project_status_mapping_id'); t.uuid('status_id'); t.uuid('standard_status_id'); t.text('custom_name'); t.boolean('is_visible').defaultTo(true); });
    for (const table of ['statuses', 'standard_statuses']) await db.schema.createTable(table, t => { t.uuid('tenant'); t.uuid(table === 'statuses' ? 'status_id' : 'standard_status_id'); t.text('name'); t.boolean('is_closed'); });
    await db.schema.createTable('documents', t => {
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('file_id'); t.uuid('created_by'); t.text('mime_type');
      t.boolean('is_client_visible').defaultTo(false);
      t.uuid('preview_file_id'); t.uuid('thumbnail_file_id'); t.primary(['tenant', 'document_id']);
    });
    await db.schema.createTable('external_files', t => { t.uuid('tenant'); t.uuid('file_id'); t.primary(['tenant', 'file_id']); });
    await db.schema.createTable('document_associations', t => {
      t.uuid('association_id').defaultTo(db.raw('gen_random_uuid()')).primary();
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('entity_id'); t.text('entity_type');
      t.unique(['tenant', 'document_id', 'entity_id', 'entity_type']);
      t.foreign(['tenant', 'document_id']).references(['tenant', 'document_id']).inTable('documents');
    });
    for (const table of ['project_task_comments', 'comments']) await db.schema.createTable(table, t => { t.uuid('tenant'); t.text('note'); });
    await db.schema.createTable('comment_attachment_drafts', t => { t.uuid('tenant'); t.uuid('document_id'); });
  });
  afterAll(async () => {
    if (db) { await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]); await db.destroy(); }
  });
  beforeEach(async () => {
    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    auth.readableProject = null; auth.failChecklist = false; auth.lookupPhase = false; auth.denied = ''; auth.projectAllowed = true; auth.governed = false; auth.documentAllowed = true;
    auth.deleteFile.mockReset().mockResolvedValue(undefined);
    for (const table of ['project_status_mappings', 'document_associations', DESCRIPTION_SESSIONS, 'documents', 'external_files', 'project_tasks', 'project_phases', 'projects', 'comments', 'project_task_comments', 'comment_attachment_drafts']) await db(table).delete();
    scope = { sessionId: randomUUID(), phaseId };
    await db('projects').insert({ tenant: auth.tenant, project_id: projectId });
    await db('project_phases').insert({ tenant: auth.tenant, phase_id: phaseId, project_id: projectId });
  });
  async function upload() {
    await db.transaction(async trx => {
      await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await trx('external_files').insert({ tenant: auth.tenant, file_id: fileId });
      await trx('documents').insert({ tenant: auth.tenant, document_id: documentId, file_id: fileId, created_by: auth.user.user_id, mime_type: 'image/png' });
      await trx(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId }).update({ document_ids: JSON.stringify([documentId]) });
    });
  }
  async function save(content = blocks) {
    await withTransaction(db, async trx => {
      const session = await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await validateTaskDescriptionImageReferences(trx, auth.tenant, auth.user as any, JSON.stringify(content), scope.sessionId);
      await trx('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, ...serializeTaskDescriptions(content) });
      await commitTaskDescriptionImages(trx, auth.tenant, auth.user as any, session, taskId, JSON.stringify(content));
    });
  }

  it('real create/update actions roll back image commits and save later retry edits', async () => {
    await upload();
    auth.failChecklist = true;
    await expect(addTaskToPhase(phaseId, { task_name: 'Draft', ...serializeTaskDescriptions(blocks) }, [{}] as any, scope)).rejects.toThrow('checklist write failed');
    expect(await db('project_tasks')).toHaveLength(0);
    expect(await db('document_associations')).toHaveLength(0);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    auth.failChecklist = false;
    const created = await addTaskToPhase(phaseId, { task_name: 'Draft', ...serializeTaskDescriptions(blocks) }, [], scope) as any;
    expect(created.task_id).toBeTruthy();
    const laterBlocks = [...blocks, { type: 'paragraph', content: [{ type: 'text', text: 'After response lost', styles: {} }] }];
    const updated = await updateTaskWithChecklist(created.task_id, { task_name: 'Retry edit', ...serializeTaskDescriptions(laterBlocks) }, scope) as any;
    expect(updated.task_name).toBe('Retry edit');
    expect(parseTaskRichTextContent(updated.description_rich_text)).toEqual(laterBlocks);
    expect(await db('project_tasks')).toHaveLength(1);
    expect(await db('document_associations')).toHaveLength(1);
    expect(vi.mocked(publishWorkflowEvent).mock.calls.filter(([event]) => event.eventType === 'DOCUMENT_ASSOCIATED')).toHaveLength(1);
    expect(vi.mocked(publishEvent).mock.calls.filter(([event]) => event.eventType === 'DOCUMENT_UPDATED')).toHaveLength(1);
    await discardTaskDescriptionImages(scope);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it('real actions return localized permission errors without consuming pending uploads', async () => {
    await upload(); auth.denied = 'document:create';
    const result = await addTaskToPhase(phaseId, { task_name: 'Denied', ...serializeTaskDescriptions(blocks) }, [], scope);
    expect(result).toMatchObject({ messageKey: 'projects:errors.permissions.descriptionImages' });
    expect(await db('project_tasks')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
  });
  it('atomically saves and reloads ordered, nested images and their properties', async () => {
    await upload(); await save();
    const saved = await db('project_tasks').first();
    expect(parseTaskRichTextContent(saved.description_rich_text)).toEqual(blocks);
    expect(await db('document_associations')).toHaveLength(1);
    expect((await db(DESCRIPTION_SESSIONS).first()).committed_task_id).toBe(taskId);
    await discardTaskDescriptionImages(scope);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it('saves image-only descriptions', async () => {
    await upload(); await save([blocks[1]]);
    expect(JSON.parse((await db('project_tasks').first()).description_rich_text)).toEqual([blocks[1]]);
  });
  it('rolls back failed association and allows retry with the same upload', async () => {
    await upload(); auth.denied = 'document:associate';
    await expect(save()).rejects.toThrow('associate');
    expect(await db('project_tasks')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).state).toBe('open');
    auth.denied = ''; await save();
    expect(await db('documents')).toHaveLength(1);
  });
  it.each(['document:update', 'document:read'])('rolls back saves denied %s and reuses pending images on retry', async permission => {
    await upload(); auth.denied = permission;
    const result = await addTaskToPhase(phaseId, { task_name: 'Denied', ...serializeTaskDescriptions(blocks) }, [], scope);
    expect(result).toMatchObject({ messageKey: 'projects:errors.permissions.descriptionImages' });
    expect(await db('project_tasks')).toHaveLength(0);
    expect(await db('document_associations')).toHaveLength(0);
    expect((await db('documents').first()).is_client_visible).toBe(false);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
    auth.denied = '';
    await save();
    expect((await db('documents').first()).is_client_visible).toBe(true);
    const association = await db('document_associations').first();
    expect(publishWorkflowEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'DOCUMENT_ASSOCIATED', idempotencyKey: `document_associated:${association.association_id}`,
      payload: expect.objectContaining({ documentId, entityId: taskId, entityType: 'project_task' }),
    }));
    expect(publishEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'DOCUMENT_UPDATED', payload: expect.objectContaining({ documentId, changedFields: ['document_associations', 'is_client_visible'] }),
    }));
  });
  it('removes discarded uploads and keeps cleanup failures retryable', async () => {
    await upload(); auth.deleteFile.mockRejectedValueOnce(new Error('storage down'));
    expect((await discardTaskDescriptionImages(scope)).failures).toHaveLength(1);
    expect(await db('documents')).toHaveLength(1);
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(0);
  });
  it('requires document delete permission independently of ownership and upload permission', async () => {
    await upload(); auth.denied = 'document:delete';
    expect((await discardTaskDescriptionImages(scope)).failures).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
    expect(await db('documents')).toHaveLength(1);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    auth.denied = '';
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(0);
  });
  it('keeps only unused images private after save and failed cleanup', async () => {
    await upload();
    const unusedId = randomUUID(); const unusedFile = randomUUID();
    await db('documents').insert({ tenant: auth.tenant, document_id: unusedId, file_id: unusedFile, created_by: auth.user.user_id, mime_type: 'image/png' });
    await db(DESCRIPTION_SESSIONS).update({ document_ids: JSON.stringify([documentId, unusedId]) });
    await save();
    expect((await db('documents').where({ document_id: documentId }).first()).is_client_visible).toBe(true);
    expect((await db('documents').where({ document_id: unusedId }).first()).is_client_visible).toBe(false);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([unusedId]);
    auth.deleteFile.mockRejectedValueOnce(new Error('storage unavailable'));
    expect((await discardTaskDescriptionImages(scope)).failures).toHaveLength(1);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([unusedId]);
    const unusedContent = JSON.stringify([{ type: 'image', props: { url: `/api/documents/view/${unusedFile}` } }]);
    await expect(db.transaction(trx => validateTaskDescriptionImageReferences(trx, auth.tenant, auth.user as any, unusedContent))).rejects.toThrow('another description session');
    await discardTaskDescriptionImages(scope);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([]);
    expect((await db('documents')).map(d => d.document_id)).toEqual([documentId]);
  });
  it('keeps discard durable if SQL fails after storage has removed bytes', async () => {
    await upload();
    await db.raw(`CREATE FUNCTION reject_cleanup_mc15() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cleanup commit failed'; END $$`);
    await db.raw(`CREATE TRIGGER reject_cleanup_mc15 BEFORE UPDATE OF document_ids ON ${DESCRIPTION_SESSIONS} FOR EACH ROW EXECUTE FUNCTION reject_cleanup_mc15()`);
    try {
      await expect(discardTaskDescriptionImages(scope)).rejects.toThrow('cleanup commit failed');
      expect(auth.deleteFile).toHaveBeenCalledOnce();
      expect(await db('documents')).toHaveLength(1); // SQL deletion rolled back.
      expect((await db(DESCRIPTION_SESSIONS).first()).state).toBe('discarded');
      await expect(save()).rejects.toThrow(); // Deleted bytes cannot become a saved image.
      expect(await db('project_tasks')).toHaveLength(0);
    } finally {
      await db.raw(`DROP TRIGGER reject_cleanup_mc15 ON ${DESCRIPTION_SESSIONS}`);
      await db.raw('DROP FUNCTION reject_cleanup_mc15()');
    }
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
  });
  it('recovers a committed task after durable discard and accepts later text edits', async () => {
    await upload();
    const created = await addTaskToPhase(phaseId, { task_name: 'Saved', ...serializeTaskDescriptions(blocks) }, [], scope) as any;
    await discardTaskDescriptionImages(scope);
    expect(await getTaskDescriptionUploadStatus(scope)).toEqual({ state: 'saved', taskId: created.task_id });
    const updated = await updateTaskWithChecklist(created.task_id, { task_name: 'Later', ...serializeTaskDescriptions(blocks) }, scope) as any;
    expect(updated.task_name).toBe('Later');
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it('cleans an image removed before save without deleting a shared file', async () => {
    await upload();
    await db('documents').insert({ tenant: auth.tenant, document_id: randomUUID(), file_id: fileId });
    await save([]); await discardTaskDescriptionImages(scope);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it.each(['description', 'description_rich_text', 'comment', 'association'])('preserves existing %s references on cancel', async kind => {
    await upload();
    if (kind === 'comment') await db('project_task_comments').insert({ tenant: auth.tenant, note: JSON.stringify(blocks) });
    else if (kind === 'association') await db('document_associations').insert({ tenant: auth.tenant, document_id: documentId, entity_id: taskId, entity_type: 'project_task' });
    else await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, [kind]: JSON.stringify(blocks) });
    await discardTaskDescriptionImages(scope);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it.each(['project:update', 'project_task:create', 'document:create'])('denies missing %s permission', async permission => {
    auth.denied = permission;
    await expect(upload()).rejects.toThrow('Permission denied');
    expect(await db('documents')).toHaveLength(0);
  });
  it('denies foreign users, tenants, restricted subjects and projects', async () => {
    await upload();
    await expect(db.transaction(trx => lockTaskDescriptionSession(trx, auth.tenant, { ...auth.user, user_id: randomUUID() } as any, scope))).rejects.toThrow('another editor');
    await expect(db.transaction(trx => lockTaskDescriptionSession(trx, randomUUID(), auth.user as any, scope))).rejects.toThrow('Permission denied');
    auth.governed = true; await expect(save()).rejects.toThrow('Permission denied');
    auth.governed = false; auth.projectAllowed = false; await expect(save()).rejects.toThrow('Permission denied');
  });
  it('edits a legacy task and keeps its saved images when their blocks are removed', async () => {
    const oldDocumentId = randomUUID();
    const oldFileId = randomUUID();
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description: 'Legacy description' });
    await db('documents').insert({ tenant: auth.tenant, document_id: oldDocumentId, file_id: oldFileId, created_by: auth.user.user_id, mime_type: 'image/png' });
    await db('document_associations').insert({ tenant: auth.tenant, document_id: oldDocumentId, entity_id: taskId, entity_type: 'project_task' });
    scope.taskId = taskId;
    await upload();
    await db.transaction(async trx => {
      const session = await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await trx('project_tasks').where({ task_id: taskId }).update(serializeTaskDescriptions(blocks));
      await commitTaskDescriptionImages(trx, auth.tenant, auth.user as any, session, taskId, JSON.stringify(blocks));
    });
    await discardTaskDescriptionImages(scope);
    expect(await db('documents')).toHaveLength(2);
    expect(parseTaskRichTextContent((await db('project_tasks').first()).description_rich_text)).toEqual(blocks);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it('rejects foreign-tenant image IDs and denied document access', async () => {
    await db('documents').insert({ tenant: randomUUID(), document_id: documentId, file_id: fileId, mime_type: 'image/png' });
    await expect(save()).rejects.toThrow('no longer available');
    await db('documents').delete();
    await upload(); auth.documentAllowed = false;
    await expect(save()).rejects.toThrow('Cannot read');
    expect((await discardTaskDescriptionImages(scope)).failures).toHaveLength(1);
    expect(await db('documents')).toHaveLength(1);
  });
  it('associates multiple distinct images in nested block order', async () => {
    await upload();
    const secondId = randomUUID(); const secondFile = randomUUID();
    await db('documents').insert({ tenant: auth.tenant, document_id: secondId, file_id: secondFile, created_by: auth.user.user_id, mime_type: 'image/png' });
    await db(DESCRIPTION_SESSIONS).update({ document_ids: JSON.stringify([documentId, secondId]) });
    const content = structuredClone(blocks);
    content[2].children[0].props.url = `/api/documents/view/${secondFile}`;
    await save(content);
    expect(await db('document_associations')).toHaveLength(2);
    expect(JSON.parse((await db('project_tasks').first()).description_rich_text)).toEqual(content);
  });
  it('refuses another session image even when no session argument is supplied', async () => {
    await upload();
    await expect(db.transaction(trx => validateTaskDescriptionImageReferences(trx, auth.tenant, auth.user as any, JSON.stringify(blocks)))).rejects.toThrow('another description session');
  });
  it('serializes concurrent save and discard, preserving the winning save', async () => {
    await upload();
    const trx = await db.transaction();
    const session = await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
    const discard = discardTaskDescriptionImages(scope);
    await trx('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, ...serializeTaskDescriptions(blocks) });
    await commitTaskDescriptionImages(trx, auth.tenant, auth.user as any, session, taskId, JSON.stringify(blocks));
    await trx.commit(); await discard;
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it('refuses a save after discard wins', async () => {
    await upload(); await discardTaskDescriptionImages(scope);
    await expect(save()).rejects.toThrow();
    expect(await db('project_tasks')).toHaveLength(0);
  });
  it('allows unrelated writes across tenants while storage deletion is pending', async () => {
    await upload();
    let release!: () => void;
    let started!: () => void;
    const storageStarted = new Promise<void>(resolve => { started = resolve; });
    const storageReleased = new Promise<void>(resolve => { release = resolve; });
    auth.deleteFile.mockImplementationOnce(async () => { started(); await storageReleased; });
    const cleanup = discardTaskDescriptionImages(scope);
    try {
      await Promise.race([storageStarted, cleanup.then(() => { throw new Error('Cleanup did not reach storage'); })]);
      await db.transaction(async trx => {
        await trx.raw("SET LOCAL lock_timeout = '500ms'");
        for (const tenant of [auth.tenant, randomUUID()]) {
          await trx('project_tasks').insert({ tenant, task_id: randomUUID(), description: 'Unrelated' });
          await trx('project_task_comments').insert({ tenant, note: 'Unrelated' });
          await trx('comments').insert({ tenant, note: 'Unrelated' });
          const otherId = randomUUID();
          await trx('documents').insert({ tenant, document_id: otherId });
          await trx('document_associations').insert({ tenant, document_id: otherId, entity_id: randomUUID(), entity_type: 'project_task' });
        }
      });
    } finally {
      release();
      await cleanup;
    }
    expect(await db('documents').where({ document_id: documentId })).toHaveLength(0);
  });
  it('checks the committed image parent using tenant-scoped project and task joins', async () => {
    await upload(); await save();
    const clientId = randomUUID(); const contactId = randomUUID(); const mappingId = randomUUID();
    await db('projects').update({ client_id: clientId, contact_name_id: contactId,
      client_portal_config: { show_tasks: true, visible_task_fields: ['description'] } });
    await db('project_status_mappings').insert({ tenant: auth.tenant, project_status_mapping_id: mappingId });
    await db('project_tasks').update({ project_status_mapping_id: mappingId });
    const reader = { ...auth.user, user_type: 'client', contact_id: contactId } as any;
    auth.visibility = { clientId, contactId, effectiveProjectScope: 'contact' };
    const docs = await db('documents');
    const denied = () => db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, reader, docs));
    expect(await denied()).toEqual(new Set());
    auth.visibility.contactId = randomUUID();
    expect(await denied()).toEqual(new Set([documentId]));
    auth.visibility.contactId = contactId;
    await db('projects').update({ is_inactive: true });
    expect(await denied()).toEqual(new Set([documentId]));
    await db('projects').update({ is_inactive: false, client_portal_config: { show_tasks: true, visible_task_fields: ['task_name'] } });
    expect(await denied()).toEqual(new Set([documentId]));
    await db('projects').update({ tenant: randomUUID() });
    expect(await denied()).toEqual(new Set([documentId]));
  });
  it.each(['rich', 'markdown', 'legacy JSON'])('associates copied %s images with the destination without rewriting blocks', async format => {
    await upload(); await save();
    const destinationId = randomUUID();
    const description = format === 'rich' ? serializeTaskDescriptions(blocks) : { description: format === 'legacy JSON' ? JSON.stringify(blocks) : serializeTaskDescriptions(blocks).description };
    await withTransaction(db, async trx => {
      await trx('project_tasks').insert({ tenant: auth.tenant, task_id: destinationId, phase_id: phaseId, ...description });
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, destinationId, description);
      // A retried association is idempotent.
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, destinationId, description);
    });
    expect(await db('document_associations').where({ entity_id: destinationId })).toHaveLength(1);
    expect(await db('document_associations').where({ entity_id: taskId })).toHaveLength(1);
    expect((await db('project_tasks').where({ task_id: destinationId }).first()).description).toBe(description.description);
    await discardTaskDescriptionImages(scope);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it.each(['document:read', 'document:update', 'document:associate', 'record', 'tenant', 'missing actor'])('rolls back a copied task when image sharing is denied: %s', async denial => {
    await upload(); await save();
    auth.denied = denial;
    if (denial === 'record') auth.documentAllowed = false;
    const destinationId = randomUUID();
    const user = denial === 'missing actor' ? undefined : { ...auth.user, tenant: denial === 'tenant' ? randomUUID() : auth.tenant };
    await expect(withTransaction(db, async trx => {
      await trx('project_tasks').insert({ tenant: auth.tenant, task_id: destinationId, phase_id: phaseId });
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, user as any, destinationId, serializeTaskDescriptions(blocks));
    })).rejects.toThrow('Permission denied');
    expect(await db('project_tasks').where({ task_id: destinationId })).toHaveLength(0);
    expect(await db('document_associations')).toHaveLength(1);
  });
  it('does not copy pending images or foreign tenant URLs', async () => {
    await upload();
    await expect(db.transaction(trx => associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, taskId, serializeTaskDescriptions(blocks)))).rejects.toThrow('Cannot share');
    await db('documents').update({ tenant: randomUUID() });
    await expect(db.transaction(trx => associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, taskId, serializeTaskDescriptions(blocks)))).rejects.toThrow('no longer available');
    expect(await db('document_associations')).toHaveLength(0);
  });
  it('saves another pasted image using a fresh session after a committed save', async () => {
    await upload(); await save();
    const originalScope = scope;
    const nextId = randomUUID(); const nextFile = randomUUID();
    scope = { sessionId: randomUUID(), phaseId, taskId };
    await db.transaction(async trx => {
      await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await trx('documents').insert({ tenant: auth.tenant, document_id: nextId, file_id: nextFile, created_by: auth.user.user_id, mime_type: 'image/png' });
      await trx(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId }).update({ document_ids: JSON.stringify([nextId]) });
    });
    const latest = [...blocks, { type: 'image', props: { url: `/api/documents/view/${nextFile}` } }];
    const updated = await updateTaskWithChecklist(taskId, serializeTaskDescriptions(latest), scope) as any;
    expect(JSON.parse(updated.description_rich_text)).toEqual(latest);
    await discardTaskDescriptionImages(originalScope); await discardTaskDescriptionImages(scope);
    expect(await db('document_associations')).toHaveLength(2);
    expect(await db('documents')).toHaveLength(2);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it.each([false, true])('duplicates through the real action transaction with image sharing (denied=%s)', async denied => {
    await upload(); await save();
    const destinationPhase = randomUUID();
    const destinationProject = randomUUID();
    const statusId = randomUUID();
    await db('projects').insert({ tenant: auth.tenant, project_id: destinationProject });
    await db('project_phases').insert({ tenant: auth.tenant, phase_id: destinationPhase, project_id: destinationProject });
    await db('project_tasks').where({ task_id: taskId }).update({ task_name: 'Source', project_status_mapping_id: statusId });
    auth.lookupPhase = true;
    if (denied) auth.denied = 'document:update';
    const copied = await duplicateTaskToPhase(taskId, destinationPhase, { newStatusMappingId: statusId }) as any;
    if (denied) {
      expect(copied.permissionError).toBeTruthy();
      expect(await db('project_tasks').where({ phase_id: destinationPhase })).toHaveLength(0);
      expect(await db('document_associations')).toHaveLength(1);
    } else {
      expect(copied.phase_id).toBe(destinationPhase);
      expect(JSON.parse(copied.description_rich_text)).toEqual(blocks);
      expect(await db('document_associations').where({ entity_id: copied.task_id })).toHaveLength(1);
    }
  });

  it('enforces pending ownership in the shared search/document guard using tenant-scoped SQL', async () => {
    await upload();
    const other = randomUUID();
    expect(await deniedTaskDescriptionDrafts(db, auth.tenant, other, [documentId])).toEqual(new Set([documentId]));
    expect(await deniedTaskDescriptionDrafts(db, auth.tenant, auth.user.user_id, [documentId])).toEqual(new Set());
    expect(await deniedTaskDescriptionDrafts(db, randomUUID(), other, [documentId])).toEqual(new Set());
    await db(DESCRIPTION_SESSIONS).update({ state: 'discarded' });
    expect(await deniedTaskDescriptionDrafts(db, auth.tenant, auth.user.user_id, [documentId])).toEqual(new Set([documentId]));
    expect(await deniedTaskDescriptionDrafts(db, auth.tenant, auth.user.user_id, [documentId], 'delete')).toEqual(new Set());
  });

  describe.each(['workflow', 'CSV'] as const)('%s description image writer', writer => {
    it.each(['allowed', 'document:read', 'document:update', 'document:associate', 'record', 'pending', 'foreign'])(
      'commits only authorized images and rolls back failures (%s)', async scenario => {
        await upload();
        if (scenario !== 'pending') await save();
        else await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, ...serializeTaskDescriptions(blocks) });
        const destinationProject = randomUUID(); const destinationPhase = randomUUID(); const statusId = randomUUID();
        await db('projects').insert({ tenant: auth.tenant, project_id: destinationProject });
        await db('project_phases').insert({ tenant: auth.tenant, phase_id: destinationPhase, project_id: destinationProject });
        await db('project_status_mappings').insert({ tenant: auth.tenant, project_status_mapping_id: statusId, custom_name: 'Open' });
        await db('project_tasks').where({ task_id: taskId }).update({ task_name: 'Source' });
        if (scenario.startsWith('document:')) auth.denied = scenario;
        if (scenario === 'record') auth.documentAllowed = false;
        if (scenario === 'foreign') {
          // A foreign document URL must not be adopted even when the actor can edit the destination.
          await db('document_associations').delete();
          await db('documents').update({ tenant: randomUUID() });
        }
        vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
        const run = async () => {
          if (writer === 'workflow') {
            const action = getActionRegistryV2().get('projects.duplicate_task', 1)!;
            await action.handler({ source_task_id: taskId, target_phase_id: destinationPhase } as any, {} as any);
          } else {
            const result = await importPhasesAndTasks(destinationProject, [{ phase_name: 'Phase', tasks: [{
              task_name: 'Imported', description: serializeTaskDescriptions(blocks).description,
              assigned_to: null, tags: [], additional_agent_ids: [], task_type_key: 'task',
              status_mapping_id: statusId,
            }] }] as any);
            if (!result.success) throw new Error(result.errors.join('; '));
            expect(result.tasksCreated).toBe(1);
          }
        };
        if (scenario !== 'allowed') {
          await expect(run()).rejects.toThrow(/Permission denied|no longer available/);
          expect(await db('project_tasks').where({ phase_id: destinationPhase })).toHaveLength(0);
          expect(publishEvent).not.toHaveBeenCalled();
          expect(publishWorkflowEvent).not.toHaveBeenCalled();
        } else {
          await run();
          const [copied] = await db('project_tasks').where({ phase_id: destinationPhase });
          expect(copied.description).toBe(serializeTaskDescriptions(blocks).description);
          if (writer === 'workflow') expect(JSON.parse(copied.description_rich_text)).toEqual(blocks);
          expect(await db('document_associations').where({ entity_id: copied.task_id, document_id: documentId })).toHaveLength(1);
          // This reader has no source project access. The destination must independently grant access.
          auth.readableProject = destinationProject;
          expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [{ document_id: documentId, file_id: fileId }] as any))).toEqual(new Set());
          await db('document_associations').where({ entity_id: copied.task_id }).delete();
          expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [{ document_id: documentId, file_id: fileId }] as any))).toEqual(new Set([documentId]));
          expect(await db('documents').where({ document_id: documentId })).toHaveLength(1);
        }
      });
  });

});
