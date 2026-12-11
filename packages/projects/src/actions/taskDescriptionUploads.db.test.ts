/** Isolated PostgreSQL only. Set TASK_DESCRIPTION_TEST_DATABASE_URL to a database named with mc15. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const auth = vi.hoisted(() => ({
  user: { user_id: '', tenant: '', user_type: 'internal' },
  tenant: '', denied: '', projectAllowed: true, governed: false, documentAllowed: true,
  db: null as any, deleteFile: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn(auth.user, { tenant: auth.tenant }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({ createProjectReadAuthorizer: async () => async () => auth.projectAllowed }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  isResolverGovernedUser: async () => auth.governed,
  isDocumentAssociationCreateAllowed: async () => auth.denied !== 'document:associate',
}));
vi.mock('@shared/lib/documentAccess', () => ({ loadAuthorizedDocumentById: async () => auth.documentAllowed ? {} : null }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { deleteFile: auth.deleteFile } }));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({ uploadDocument: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: auth.db }) }));

import { lockTaskDescriptionSession, commitTaskDescriptionImages, validateTaskDescriptionImageReferences, DESCRIPTION_SESSIONS } from '@shared/lib/taskDescriptionUploadSession';
import { discardTaskDescriptionImages } from '@alga-psa/documents/actions/taskDescriptionUploadActions';
import { serializeTaskDescriptions, parseTaskRichTextContent } from '../lib/taskRichText';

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
    await db.schema.createTable('projects', t => { t.uuid('tenant'); t.uuid('project_id'); });
    await db.schema.createTable('project_phases', t => { t.uuid('tenant'); t.uuid('phase_id'); t.uuid('project_id'); });
    await db.schema.createTable('project_tasks', t => { t.uuid('tenant'); t.uuid('task_id'); t.uuid('phase_id'); t.text('description'); t.text('description_rich_text'); });
    await db.schema.createTable('documents', t => {
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('file_id'); t.uuid('created_by'); t.text('mime_type');
      t.uuid('preview_file_id'); t.uuid('thumbnail_file_id'); t.primary(['tenant', 'document_id']);
    });
    await db.schema.createTable('document_associations', t => {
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
    auth.denied = ''; auth.projectAllowed = true; auth.governed = false; auth.documentAllowed = true;
    auth.deleteFile.mockReset().mockResolvedValue(undefined);
    for (const table of ['document_associations', DESCRIPTION_SESSIONS, 'documents', 'project_tasks', 'project_phases', 'projects', 'comments', 'project_task_comments', 'comment_attachment_drafts']) await db(table).delete();
    scope = { sessionId: randomUUID(), phaseId };
    await db('projects').insert({ tenant: auth.tenant, project_id: projectId });
    await db('project_phases').insert({ tenant: auth.tenant, phase_id: phaseId, project_id: projectId });
  });
  async function upload() {
    await db.transaction(async trx => {
      await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await trx('documents').insert({ tenant: auth.tenant, document_id: documentId, file_id: fileId, created_by: auth.user.user_id, mime_type: 'image/png' });
      await trx(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId }).update({ document_ids: JSON.stringify([documentId]) });
    });
  }
  async function save(content = blocks) {
    await db.transaction(async trx => {
      const session = await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await validateTaskDescriptionImageReferences(trx, auth.tenant, auth.user as any, JSON.stringify(content), scope.sessionId);
      await trx('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, ...serializeTaskDescriptions(content) });
      await commitTaskDescriptionImages(trx, auth.tenant, auth.user as any, session, taskId, JSON.stringify(content));
    });
  }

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
  it('removes discarded uploads and keeps cleanup failures retryable', async () => {
    await upload(); auth.deleteFile.mockRejectedValueOnce(new Error('storage down'));
    expect((await discardTaskDescriptionImages(scope)).failures).toHaveLength(1);
    expect(await db('documents')).toHaveLength(1);
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(0);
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
});
