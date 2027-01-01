/** Use the workspace test database or an explicit, isolated mc15 database. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const auth = vi.hoisted(() => ({
  user: { user_id: '', tenant: '', user_type: 'internal' },
  tenant: '', denied: '', projectAllowed: true, governed: false, documentAllowed: true,
  db: null as any, deleteFile: vi.fn(), failChecklist: false, lookupPhase: false,
  enforceParent: false, visibility: null as any, readableProject: null as string | null,
  deniedUpdateDocument: null as string | null, ticketAllowed: true, enforceComment: false,
}));
vi.mock('@shared/workflow/runtime/actions/businessOperations/shared', async original => ({
  ...await original<any>(),
  withTenantTransaction: async (_ctx: unknown, fn: any) => withTransaction(auth.db, trx => fn({ tenantId: auth.tenant, actorUserId: auth.user.user_id, workflowId: randomUUID(), lineage: [], trx })),
  requirePermission: async () => {}, writeRunAudit: async () => {},
  rethrowAsStandardError: (_ctx: unknown, error: unknown) => { throw error; },
}));
vi.mock('@alga-psa/authorization/portal/ticketAccess.server', () => ({
  canWriteTicket: async () => auth.ticketAllowed, canReadTicket: async () => auth.ticketAllowed,
}));
vi.mock('@alga-psa/authorization/kernel', async original => ({
  ...await original<any>(),
  createAuthorizationKernel: () => ({
    authorizeResource: async () => ({ allowed: auth.projectAllowed }),
    authorizeMutation: async () => ({ allowed: auth.projectAllowed }),
  }),
}));
// This schema exercises document writes and rollback without provisioning the bundle catalog.
vi.mock('@alga-psa/authorization/subject/tenantScope', async original => ({
  ...await original<typeof import('@alga-psa/authorization/subject/tenantScope')>(),
  probeTenantAuthorizationScope: async () => ({ publishedAssignments: false, portfolios: false, resolverSubjects: false }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/auth', async () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(auth.user, { tenant: auth.tenant }, ...args),
  localizeActionError: (await import('@alga-psa/auth/localizeActionError')).localizeActionError,
  withOptionalAuth: (fn: any) => fn,
  hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied,
}));
vi.mock('@alga-psa/client-portal/lib/clientAuth', () => ({ getAuthenticatedPortalVisibility: async () => auth.visibility }));
vi.mock('@shared/lib/ticketCommentAttachments', async original => ({
  ...await original<any>(), applyPublicCommentAttachmentFilter: (query: any) => query,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async () => async () => auth.projectAllowed,
  createProjectReadDecider: async () => async (project: any) => ({ allowed: auth.projectAllowed && (!auth.readableProject || auth.readableProject === project.project_id), redactedFields: [] }),
}));
vi.mock('@alga-psa/authorization/projectRecordAuthorization', () => ({
  createProjectActionDecider: async () => async () => ({ allowed: auth.projectAllowed, redactedFields: [], governed: false }),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: async (_u: unknown, resource: string, action: string) => `${resource}:${action}` !== auth.denied }));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({ getClientContactVisibilityContext: async () => auth.visibility }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  isResolverGovernedUser: async () => auth.governed,
  assertAssigneesInActorProjection: async () => {},
  isDocumentAssociationCreateAllowed: async () => auth.denied !== 'document:associate',
}));
vi.mock('@shared/lib/documentAccess', () => ({ loadAuthorizedDocumentById: async (trx: any, tenant: string, user: any, id: string, action: string) => {
  if (!auth.documentAllowed) return null;
  if (action === 'update' && id === auth.deniedUpdateDocument) return null;
  if (auth.enforceComment && !await canReadCommentAttachment(trx, tenant,
    { ...await trx('users').where({ tenant, user_id: user.user_id }).first(), ...user }, id)) return null;
  if (!auth.enforceParent) return {};
  const document = await trx('documents').where({ tenant, document_id: id }).first();
  const { deniedTaskDocuments } = await import('@shared/lib/taskDocumentAuthorization');
  return document && !(await deniedTaskDocuments(trx, tenant, user, [document])).has(id) ? document : null;
} }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { deleteFile: auth.deleteFile } }));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({ uploadDocument: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: auth.db }), getConnection: async () => auth.db }));

// The same minimal write for the shared task core: its statuses, numbering and events have their own suites.
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', async original => ({
  ...await original<any>(),
  createProjectTask: async (trx: any, tenant: string, _actor: unknown, { phaseId, data }: any, options: any = {}) => {
    const row = { ...data, tenant, task_id: randomUUID(), phase_id: phaseId, assigned_to: data.assigned_to || null,
      service_id: data.service_id || null, task_type_key: data.task_type_key || 'task', actual_hours: 0, created_at: new Date(), updated_at: new Date() };
    await options.beforeInsert?.(row);
    return (await trx('project_tasks').insert(row).returning('*'))[0];
  },
  updateProjectTask: async (trx: any, tenant: string, _actor: unknown, { taskId, patch }: any) => {
    const before = await trx('project_tasks').where({ tenant, task_id: taskId }).first();
    const [task] = await trx('project_tasks').where({ tenant, task_id: taskId }).update(patch).returning('*');
    return { before, task };
  },
  addProjectTaskChecklistItems: async () => { if (auth.failChecklist) throw new Error('checklist write failed'); return []; },
  saveProjectTaskChecklist: async () => { if (auth.failChecklist) throw new Error('checklist write failed'); },
}));
// Exercise the real action transaction boundaries with a minimal task model:
// its SQL uses the action's transaction, without unrelated scheduling fixtures.
vi.mock('@alga-psa/projects/models/projectTask', () => ({ default: {
  addTask: async (trx: any, tenant: string, phaseId: string, data: any) => (await trx('project_tasks').insert({
    tenant, task_id: randomUUID(), phase_id: phaseId, ...data,
  }).returning('*'))[0],
  updateTask: async (trx: any, tenant: string, taskId: string, data: any) => (await trx('project_tasks').where({ tenant, task_id: taskId }).update(data).returning('*'))[0],
  getTaskById: (trx: any, tenant: string, taskId: string) => trx('project_tasks').where({ tenant, task_id: taskId }).first(),
} }));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: (trx: any, tenant: string, projectId: string) => trx('projects').where({ tenant, project_id: projectId }).first(),
  getPhases: (trx: any, tenant: string, projectId: string) => trx('project_phases').where({ tenant, project_id: projectId }),
  getProjectStatusMappings: (trx: any, tenant: string) => trx('project_status_mappings').where({ tenant }),
  getProjectStatusMapping: (trx: any, tenant: string, mappingId: string) => trx('project_status_mappings').where({ tenant, project_status_mapping_id: mappingId }).first(),
  getProjectTaskStatuses: async (...args: unknown[]) => {
    const actual = await vi.importActual<any>('@alga-psa/projects/models/project');
    return actual.default.getProjectTaskStatuses(...args);
  },
  getPhaseById: async (trx: any, tenant: string, phaseId: string) => auth.lookupPhase ? trx('project_phases').where({ tenant, phase_id: phaseId }).first() : null,
} }));
vi.mock('@alga-psa/projects/lib/projectReadAuthorization', () => ({
  assertProjectReadAllowed: async () => { if (!auth.projectAllowed) throw new Error('Permission denied'); },
  assertProjectMutationAllowed: async () => { if (!auth.projectAllowed) throw new Error('Permission denied: Cannot edit this project'); },
  createProjectReadAuthorizer: async () => async (project: any) => ({
    allowed: auth.projectAllowed && (!auth.readableProject || auth.readableProject === project.project_id),
    redactedFields: [],
    governed: auth.governed,
  }),
  createProjectReadDecider: async () => async () => ({ allowed: auth.projectAllowed, redactedFields: [], governed: false }),
  authorizeProjectsByIds: async (trx: any, tenant: string, _user: unknown, projectIds: string[]) => {
    const rows = await trx('projects').where({ tenant }).whereIn('project_id', projectIds);
    return rows.map((project: any) => ({
      project,
      allowed: auth.projectAllowed && (!auth.readableProject || auth.readableProject === project.project_id),
      redactedFields: [],
      governed: auth.governed,
    }));
  },
}));
import { createTemplateFromProject, duplicateTemplate, updateTemplateTask } from '@alga-psa/projects/actions/projectTemplateActions';
import { updateTemplateFromEditor, saveTemplateAsNew, createTemplateFromWizard } from '@alga-psa/projects/actions/projectTemplateWizardActions';
import '@alga-psa/projects/actions/inboundActions';
import { getAction } from '@alga-psa/shared/inboundWebhooks/actions/registry';
import { parseProjectTaskImportOptions } from '@alga-psa/projects/lib/recordsImport/fields';
import { createProjectTaskRowImporter } from '@alga-psa/projects/lib/recordsImport/projectTaskRowImporter';
import { registerProjectActions } from '@shared/workflow/runtime/actions/businessOperations/projects';
import { getActionRegistryV2 } from '@shared/workflow/runtime/registries/actionRegistry';
import { deniedTaskDescriptionDrafts } from '@shared/lib/taskDescriptionDraftAuthorization';
import { addTaskToPhase, updateTaskWithChecklist, duplicateTaskToPhase } from '@alga-psa/projects/actions/projectTaskActions';

import { resolveClientPortalDocument } from '@alga-psa/client-portal/lib/clientDocumentAccess';
import { getClientDocuments, getClientDocumentFolders } from '@alga-psa/client-portal/actions/client-portal-actions/client-documents';
import { descriptionImageIds, associateCreatedTicketDescriptionImages, associateCopiedTaskDescriptionImages, lockTaskDescriptionSession, commitTaskDescriptionImages, validateTaskDescriptionImageReferences, DESCRIPTION_SESSIONS } from '@shared/lib/taskDescriptionUploadSession';
import { discardTaskDescriptionImages, getTaskDescriptionUploadStatus } from '@alga-psa/documents/actions/taskDescriptionUploadActions';
import { serializeTaskDescriptions, parseTaskRichTextContent } from '@alga-psa/projects/lib/taskRichText';
import { createTaskCommentWithDb, updateTaskCommentWithDb, deleteTaskCommentWithDb } from '@alga-psa/projects/lib/taskComments/taskCommentService';
import { deniedTaskDocuments } from '@shared/lib/taskDocumentAuthorization';
import { canReadCommentAttachment, withdrawCommentAttachments } from '@shared/lib/ticketCommentAttachments';

const url = process.env.TASK_DESCRIPTION_TEST_DATABASE_URL;
if (url && !new URL(url).pathname.includes('mc15')) throw new Error('Description test database name must contain mc15');
// The workspace runner provisions a disposable database. This suite needs
// schema creation privileges and keeps its tables in a unique search path.
const workspaceDb = process.env.TASK_DESCRIPTION_DB_TESTS === '1';
const database = process.env.TEST_DB_NAME;
if (workspaceDb && !/(^|_)test(_|$)/i.test(database ?? '')) {
  throw new Error('Description upload tests require an isolated test database');
}
const connection = workspaceDb ? {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || '5432'),
  user: process.env.DB_USER_ADMIN || 'postgres',
  password: process.env.DB_PASSWORD_ADMIN,
  database,
} : url;
const suite = connection ? describe : describe.skip;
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
    db = knexFactory({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 4 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    auth.db = db;
    auth.tenant = randomUUID();
    auth.user = { user_id: randomUUID(), tenant: auth.tenant, user_type: 'internal' };
    const migration = createRequire(import.meta.url)('../../../migrations/20261211120000_task_description_upload_sessions.cjs');
    await migration.up(db);
    // Workflow authorization looks up the actor’s direct reports on migrated databases.
    await db.schema.createTable('users', t => { t.uuid('tenant'); t.uuid('user_id'); t.uuid('reports_to'); t.uuid('contact_id'); t.text('user_type'); t.text('email'); t.text('first_name'); t.text('last_name'); t.boolean('seat_reader').defaultTo(false); t.boolean('is_inactive').defaultTo(false); });
    await db('users').insert(auth.user);
    await db.schema.createTable('user_roles', t => { t.uuid('tenant'); t.uuid('user_id'); t.uuid('role_id'); });
    await db.schema.createTable('team_members', t => { t.uuid('tenant'); t.uuid('user_id'); t.uuid('team_id'); });
    registerProjectActions();
    await db.schema.createTable('projects', t => {
      t.uuid('tenant'); t.uuid('project_id'); t.uuid('client_id'); t.uuid('assigned_to');
      t.uuid('contact_name_id'); t.boolean('is_inactive').defaultTo(false); t.jsonb('client_portal_config');
    });
    await db.schema.createTable('project_phases', t => { t.uuid('tenant'); t.uuid('phase_id'); t.uuid('project_id'); t.text('phase_name').defaultTo('Phase'); t.text('order_key'); t.text('wbs_code'); });
    await db.schema.createTable('project_tasks', t => { t.uuid('tenant'); t.uuid('task_id'); t.uuid('phase_id'); t.text('description'); t.text('description_rich_text'); t.text('task_name'); t.text('order_key');
      t.uuid('assigned_team_id'); t.integer('actual_hours'); t.uuid('status_id'); t.text('wbs_code');
      t.uuid('project_status_mapping_id'); t.uuid('assigned_to'); t.text('task_type_key'); t.integer('estimated_hours'); t.date('start_date'); t.date('due_date'); t.timestamp('created_at'); t.timestamp('updated_at'); t.uuid('priority_id'); t.uuid('service_id'); });
    await db.schema.createTable('project_status_mappings', t => { t.uuid('tenant'); t.uuid('project_status_mapping_id'); t.uuid('project_id'); t.uuid('phase_id'); t.uuid('status_id'); t.uuid('standard_status_id'); t.text('custom_name'); t.integer('display_order'); t.boolean('is_visible').defaultTo(true); });
    for (const table of ['statuses', 'standard_statuses']) await db.schema.createTable(table, t => { t.uuid('tenant'); t.uuid(table === 'statuses' ? 'status_id' : 'standard_status_id'); t.text('name'); t.boolean('is_closed'); t.text('color'); });
    // The masked task read joins priorities for the task's priority name and colour.
    await db.schema.createTable('priorities', t => { t.uuid('tenant'); t.uuid('priority_id'); t.text('priority_name'); t.text('color'); });
    await db.schema.createTable('documents', t => {
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('file_id'); t.uuid('created_by'); t.text('mime_type');
      t.boolean('is_client_visible').defaultTo(false);
      t.text('folder_path'); t.text('document_name'); t.bigInteger('file_size'); t.timestamp('entered_at'); t.timestamp('created_at');
      t.uuid('preview_file_id'); t.uuid('thumbnail_file_id'); t.primary(['tenant', 'document_id']);
    });
    await db.schema.createTable('project_templates', t => {
      t.uuid('tenant'); t.uuid('template_id').defaultTo(db.raw('gen_random_uuid()'));
      t.text('template_name'); t.text('description'); t.text('category'); t.uuid('created_by');
      t.integer('use_count'); t.jsonb('client_portal_config'); t.timestamp('updated_at');
      t.primary(['tenant', 'template_id']);
    });
    await db.schema.createTable('project_template_phases', t => {
      t.uuid('tenant'); t.uuid('template_phase_id').defaultTo(db.raw('gen_random_uuid()')); t.uuid('template_id');
      t.text('phase_name'); t.text('description'); t.integer('duration_days'); t.integer('start_offset_days'); t.text('order_key');
      t.primary(['tenant', 'template_phase_id']);
      t.foreign(['tenant', 'template_id']).references(['tenant', 'template_id']).inTable('project_templates').onDelete('CASCADE');
    });
    await db.schema.createTable('project_template_tasks', t => {
      t.uuid('tenant'); t.uuid('template_task_id').defaultTo(db.raw('gen_random_uuid()')); t.uuid('template_phase_id');
      for (const col of ['description', 'description_rich_text', 'task_name', 'task_type_key', 'order_key']) t.text(col);
      for (const col of ['estimated_hours', 'duration_days', 'start_offset_days']) t.integer(col);
      for (const col of ['priority_id', 'assigned_to', 'assigned_team_id', 'template_status_mapping_id', 'service_id']) t.uuid(col);
      t.primary(['tenant', 'template_task_id']);
      t.foreign(['tenant', 'template_phase_id']).references(['tenant', 'template_phase_id']).inTable('project_template_phases').onDelete('CASCADE');
    });
    await db.schema.createTable('project_template_status_mappings', t => { t.uuid('tenant'); t.uuid('template_id'); t.uuid('template_status_mapping_id'); t.uuid('template_phase_id'); t.uuid('status_id'); t.uuid('standard_status_id'); t.uuid('unresolved_status_id'); t.text('status_source'); t.text('custom_status_name'); t.integer('display_order'); t.text('unresolved_reason'); });
    await db.schema.createTable('project_task_dependencies', t => { t.uuid('tenant'); t.uuid('predecessor_task_id'); });
    await db.schema.createTable('project_ticket_links', t => { t.uuid('tenant'); t.uuid('task_id'); t.uuid('ticket_id'); });
    await db.schema.createTable('ticket_entity_links', t => {
      t.uuid('tenant'); t.uuid('entity_id'); t.uuid('ticket_id'); t.text('entity_type');
    });
    await db.schema.createTable('project_template_dependencies', t => { t.uuid('tenant'); t.uuid('template_id'); });
    await db.schema.createTable('project_template_checklist_items', t => { t.uuid('tenant'); t.uuid('template_task_id'); });
    await createRequire(import.meta.url)('../../../migrations/20261211130000_project_template_task_images.cjs').up(db);
    await db.schema.createTable('external_files', t => { t.uuid('tenant'); t.uuid('file_id'); t.primary(['tenant', 'file_id']); });
    await db.schema.createTable('document_associations', t => {
      t.uuid('association_id').defaultTo(db.raw('gen_random_uuid()')).primary();
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('entity_id'); t.text('entity_type');
      t.unique(['tenant', 'document_id', 'entity_id', 'entity_type']);
      t.foreign(['tenant', 'document_id']).references(['tenant', 'document_id']).inTable('documents');
    });
    await db.schema.createTable('comments', t => {
      for (const col of ['tenant', 'comment_id', 'ticket_id', 'thread_id']) t.uuid(col);
      t.text('note'); t.text('publish_state'); t.boolean('is_internal'); t.timestamp('deleted_at');
    });
    await db.schema.createTable('project_task_comments', t => {
      for (const col of ['tenant', 'task_comment_id', 'task_id', 'thread_id', 'parent_comment_id', 'user_id']) t.uuid(col);
      for (const col of ['note', 'markdown_content', 'author_type']) t.text(col);
      for (const col of ['created_at', 'updated_at', 'edited_at', 'deleted_at']) t.timestamp(col);
    });
    await db.schema.createTable('project_task_comment_reactions', t => { t.uuid('tenant'); t.uuid('task_comment_id'); });
    await db.schema.createTable('ticket_comment_attachments', t => {
      t.uuid('attachment_id').defaultTo(db.raw('gen_random_uuid()'));
      for (const col of ['tenant', 'document_id', 'ticket_id', 'comment_id', 'created_by']) t.uuid(col);
      t.text('state'); t.timestamp('expires_at');
    });
    await db.schema.createTable('comment_threads', t => {
      for (const col of ['tenant', 'thread_id', 'ticket_id', 'project_task_id', 'root_comment_id', 'created_by', 'conversation_id']) t.uuid(col);
      t.text('collaboration_audience'); t.boolean('is_internal'); t.integer('reply_count'); t.timestamp('last_activity_at'); t.timestamp('created_at');
    });
    await db.schema.createTable('tickets', t => { t.uuid('tenant'); t.uuid('ticket_id'); t.uuid('client_id'); t.jsonb('attributes'); });
    // Portal ticket documents exclude call media that belongs to another client.
    await db.schema.createTable('telephony_call_records', t => { t.uuid('tenant'); t.uuid('call_record_id'); t.text('provider'); t.uuid('matched_client_id'); t.uuid('matched_contact_id'); t.uuid('interaction_id'); });
    await db.schema.createTable('interactions', t => { t.uuid('tenant'); t.uuid('interaction_id'); t.uuid('client_id'); });
    await db.schema.createTable('contacts', t => { t.uuid('tenant'); t.uuid('contact_name_id'); t.uuid('client_id'); });
    await db.schema.createTable('clients', t => { t.uuid('tenant'); t.uuid('client_id'); t.uuid('merged_into_client_id'); t.boolean('is_inactive'); });
    await db.schema.createTable('telephony_call_artifacts', t => { t.uuid('tenant'); t.uuid('artifact_id'); t.uuid('call_record_id'); t.uuid('document_id'); });
    await db.schema.createTable('contracts', t => { t.uuid('tenant'); t.uuid('contract_id'); t.uuid('owner_client_id'); t.boolean('is_template'); });
    await db.schema.createTable('document_folders', t => { t.uuid('tenant'); t.uuid('entity_id'); t.text('entity_type'); t.text('folder_path'); t.boolean('is_client_visible'); });
    await db.schema.createTable('comment_attachment_drafts', t => {
      t.uuid('tenant'); t.uuid('document_id'); t.uuid('file_id'); t.uuid('draft_id').defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('entity_id'); t.uuid('created_by'); t.uuid('comment_id'); t.text('entity_type'); t.text('state').defaultTo('draft'); t.timestamp('expires_at');
      t.unique(['tenant', 'document_id']);
    });
  });
  afterAll(async () => {
    if (db) { await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]); await db.destroy(); }
  });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    auth.user.user_type = 'internal';
    await db('users').update({ user_type: 'internal' });
    auth.deniedUpdateDocument = null; auth.ticketAllowed = true; auth.enforceComment = false;
    vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
    auth.enforceParent = false; auth.readableProject = null; auth.failChecklist = false; auth.lookupPhase = false; auth.denied = ''; auth.projectAllowed = true; auth.governed = false; auth.documentAllowed = true;
    auth.deleteFile.mockReset().mockResolvedValue(undefined);
    for (const table of ['project_template_task_images', 'project_template_tasks', 'project_template_phases', 'project_templates', 'project_status_mappings', 'document_associations', 'ticket_comment_attachments', 'tickets', DESCRIPTION_SESSIONS, 'documents', 'external_files', 'project_tasks', 'project_phases', 'projects', 'comments', 'project_task_comments', 'comment_threads', 'comment_attachment_drafts']) await db(table).delete();
    scope = { sessionId: randomUUID(), phaseId };
    await db('projects').insert({ tenant: auth.tenant, project_id: projectId });
    await db('project_phases').insert({ tenant: auth.tenant, phase_id: phaseId, project_id: projectId });
    // Creating a task resolves a usable open status for the phase before anything is written.
    const openStatusId = randomUUID();
    await db('statuses').insert({ tenant: auth.tenant, status_id: openStatusId, name: 'Open', is_closed: false });
    await db('project_status_mappings').insert({
      tenant: auth.tenant, project_status_mapping_id: randomUUID(), project_id: projectId, status_id: openStatusId, display_order: 1, is_visible: true,
    });
  });
  it('preserves sessions on repeated migration up and recreates the table after down', async () => {
    const migration = createRequire(import.meta.url)('../../../migrations/20261211120000_task_description_upload_sessions.cjs');
    await upload();
    const original = await db(DESCRIPTION_SESSIONS).first();
    await migration.up(db);
    expect(await db(DESCRIPTION_SESSIONS).first()).toEqual(original);
    await migration.down(db);
    expect(await db.schema.hasTable(DESCRIPTION_SESSIONS)).toBe(false);
    await migration.up(db);
    expect(await db.schema.hasTable(DESCRIPTION_SESSIONS)).toBe(true);
    const index = await db('pg_indexes').where({ schemaname: schema, indexname: 'task_description_session_documents_idx' }).first();
    expect(index.indexdef).toContain('USING gin (document_ids)');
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

  async function createInheritedTicket(fail = false) {
    const ticketId = randomUUID();
    await withTransaction(db, async trx => {
      await trx('tickets').insert({ tenant: auth.tenant, ticket_id: ticketId, attributes: { description: JSON.stringify(blocks) } });
      await associateCreatedTicketDescriptionImages(trx, auth.tenant, auth.user as any, ticketId, JSON.stringify(blocks));
      if (fail) throw new Error('ticket save failed');
    });
    return ticketId;
  }

  it.each(['rich', 'markdown', 'legacy JSON', 'edit'])('commits absolute application image URLs in %s and reconciles discard', async format => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    if (format === 'edit') {
      await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description: 'Existing text' });
      scope.taskId = taskId;
    }
    await upload();
    const content = JSON.parse(JSON.stringify(blocks).replaceAll('/api/documents/view/', 'https://app.example.test/api/documents/view/'));
    const projections = serializeTaskDescriptions(content);
    const description = format === 'rich' || format === 'edit' ? projections : {
      description: format === 'markdown' ? projections.description : JSON.stringify(content),
    };
    const result = format === 'edit'
      ? await updateTaskWithChecklist(taskId, { task_name: 'Absolute image', ...description }, scope)
      : await addTaskToPhase(phaseId, { task_name: 'Absolute image', ...description }, [], scope);
    expect(result).toMatchObject({ task_name: 'Absolute image' });
    expect(await db('document_associations').where({ document_id: documentId })).toHaveLength(1);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([]);
    expect((await db('project_tasks').first()).description).toBe(description.description);
    if (format === 'rich' || format === 'edit') expect(JSON.parse((await db('project_tasks').first()).description_rich_text)).toEqual(content);
    expect(await getTaskDescriptionUploadStatus(scope)).toMatchObject({ state: 'saved' });
    expect(await discardTaskDescriptionImages(scope)).toEqual({ deletedDocumentIds: [], failures: [] });
    expect(await db.transaction(trx => deniedTaskDescriptionDrafts(trx, auth.tenant, auth.user.user_id, [documentId]))).toEqual(new Set());
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it('validates absolute image ownership and preserves uploads for retry after denial', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    await upload();
    const content = JSON.parse(JSON.stringify(blocks).replaceAll('/api/documents/view/', 'https://app.example.test/api/documents/view/'));
    await expect(db.transaction(trx => validateTaskDescriptionImageReferences(trx, auth.tenant, auth.user as any, JSON.stringify(content))))
      .rejects.toThrow('another description session');
    auth.denied = 'document:update';
    await expect(save(content)).rejects.toThrow('Cannot associate');
    expect(await db('project_tasks')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    auth.denied = '';
    await save(content);
    expect(await discardTaskDescriptionImages(scope)).toEqual({ deletedDocumentIds: [], failures: [] });
  });

  it('matches only local paths and trusted application origins in both description projections', () => {
    for (const key of ['NEXTAUTH_URL', 'APP_URL', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_BASE_URL']) vi.stubEnv(key, '');
    const local = `/api/documents/view/${fileId}`;
    const match = (url: string) => descriptionImageIds({
      description: `![Screenshot](<${url}> "caption")`,
      description_rich_text: JSON.stringify([{ type: 'paragraph', children: [{ type: 'image', props: { url } }] }]),
    });
    expect(match(`https://app.example.test${local}`)).toEqual(new Set());
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    for (const path of [local, local.replace('/view/', '/download/')]) {
      for (const url of [path, `https://APP.example.test:443${path}?download=1#image`]) {
        expect(match(url)).toEqual(new Set([fileId]));
      }
    }
    for (const url of [`https://external.test${local}`, `https://app.example.test.evil.test${local}`,
      `http://app.example.test${local}`, `https://app.example.test:444${local}`,
      `https://user@app.example.test${local}`, `//external.test${local}`, `${local}/extra`]) {
      expect(match(url)).toEqual(new Set());
    }
    expect(descriptionImageIds(`[ordinary link](https://app.example.test${local})`)).toEqual(new Set());
  });

  it.each(['description', 'tasks', 'status', 'inactive', 'project permission', 'contact', 'tenant'])
    ('hides task images from portal listing, folders and download when denied by %s', async restriction => {
      await upload(); await save();
      const clientId = randomUUID(); const contactId = randomUUID(); const mappingId = randomUUID();
      await db('projects').update({ client_id: clientId, contact_name_id: contactId,
        client_portal_config: { show_tasks: true, visible_task_fields: ['description'] } });
      await db('project_status_mappings').insert({ tenant: auth.tenant, project_status_mapping_id: mappingId });
      await db('project_tasks').update({ project_status_mapping_id: mappingId });
      await db('documents').update({ folder_path: 'screenshots', document_name: 'Screenshot' });
      auth.visibility = { clientId, contactId, effectiveProjectScope: 'contact' };
      auth.user.user_type = 'client';
      await db('users').update({ user_type: 'client' });
      const download = () => db.transaction(trx => resolveClientPortalDocument(trx, auth.tenant, auth.user as any, documentId));
      expect(await download()).toMatchObject({ document_id: documentId });
      expect(await getClientDocuments()).toMatchObject({ total: 1, documents: [{ document_id: documentId }] });
      expect(await getClientDocumentFolders()).not.toEqual([]);
      // A second client association must not bypass the shared parent gate.
      await db('document_associations').insert({ tenant: auth.tenant, document_id: documentId, entity_type: 'client', entity_id: clientId });
      if (restriction === 'description') await db('projects').update({ client_portal_config: { show_tasks: true, visible_task_fields: ['task_name'] } });
      if (restriction === 'tasks') await db('projects').update({ client_portal_config: { show_tasks: false, visible_task_fields: ['description'] } });
      if (restriction === 'status') await db('project_status_mappings').update({ is_visible: false });
      if (restriction === 'inactive') await db('projects').update({ is_inactive: true });
      if (restriction === 'project permission') auth.denied = 'project:read';
      if (restriction === 'contact') auth.visibility.contactId = randomUUID();
      if (restriction === 'tenant') await db('projects').update({ tenant: randomUUID() });
      expect(await download()).toBeNull();
      expect(await getClientDocuments()).toMatchObject({ total: 0, totalPages: 0, documents: [] });
      expect(await getClientDocuments(1, 1, { sourceType: 'project' })).toMatchObject({ total: 0, documents: [] });
      expect(await getClientDocumentFolders()).toEqual([]);
    });

  async function createImageComment(note = JSON.stringify(blocks)) {
    return createTaskCommentWithDb(db, auth.tenant, auth.user as any, { taskId, note });
  }

  it.each(['create', 'edit'].flatMap(mode => ['file', 'document'].map(urlKind => [mode, urlKind])))('transfers pending description images through comment %s (%s URL) and keeps them readable after cancel', async (mode, urlKind) => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source', description: 'Original' });
    scope.taskId = taskId;
    await upload();
    const note = urlKind === 'file' ? JSON.stringify(blocks) : JSON.stringify(blocks).replaceAll(fileId, documentId);
    const commentId = await createImageComment(mode === 'create' ? note : 'Original comment');
    if (mode === 'edit') await updateTaskCommentWithDb(db, auth.tenant, auth.user as any, commentId, { note });
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([]);
    expect(await discardTaskDescriptionImages(scope)).toEqual({ deletedDocumentIds: [], failures: [] });
    expect((await db('project_task_comments').first()).note).toBe(note);
    expect(await db('comment_attachment_drafts')).toMatchObject([{
      entity_type: 'project_task', entity_id: taskId, document_id: documentId,
      file_id: fileId, created_by: auth.user.user_id, state: 'attached', comment_id: commentId,
    }]);
    // Readers use the saved thread audience after the description is canceled.
    const client = { tenant: auth.tenant, user_id: randomUUID(), user_type: 'client' };
    await db('users').insert(client);
    await db('comment_threads').update({ collaboration_audience: 'organization_private', is_internal: true });
    expect(await canReadCommentAttachment(db, auth.tenant, client, documentId)).toBe(false);
    expect(await canReadCommentAttachment(db, auth.tenant, auth.user, documentId)).toBe(true);
    await db('comment_threads').update({ collaboration_audience: 'requester', is_internal: false });
    expect(await canReadCommentAttachment(db, auth.tenant, client, documentId)).toBe(true);
    expect((await db('project_tasks').first()).description).toBe('Original');
    expect(await db('document_associations')).toMatchObject([{ entity_type: 'project_task', entity_id: taskId, document_id: documentId }]);
    for (const reader of [auth.user, { ...auth.user, user_id: randomUUID() }]) {
      expect(await db.transaction(trx => deniedTaskDescriptionDrafts(trx, auth.tenant, reader.user_id, [documentId]))).toEqual(new Set());
      expect(await db.transaction(async trx => deniedTaskDocuments(trx, auth.tenant, reader as any, await trx('documents')))).toEqual(new Set());
    }
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it.each(['hard', 'soft'])('keeps a saved description image readable after %s comment deletion', async deletion => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source', description: 'Original' });
    scope.taskId = taskId;
    await upload();
    const commentId = await createImageComment();
    auth.enforceComment = true;
    expect(await db('comment_attachment_drafts')).toHaveLength(1);
    const saved = await updateTaskWithChecklist(taskId, serializeTaskDescriptions(blocks), scope);
    expect(saved).toMatchObject({ task_id: taskId, description_rich_text: JSON.stringify(blocks) });
    expect(await db('comment_attachment_drafts')).toHaveLength(0);
    if (deletion === 'soft') await db('project_task_comments').insert({
      tenant: auth.tenant, task_comment_id: randomUUID(), task_id: taskId, parent_comment_id: commentId,
    });
    await deleteTaskCommentWithDb(db, auth.tenant, auth.user as any, commentId);
    expect(await canReadCommentAttachment(db, auth.tenant, { ...auth.user, seat_reader: false }, documentId)).toBe(true);
    expect(await db.transaction(async trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, await trx('documents')))).toEqual(new Set());
    expect(parseTaskRichTextContent((await db('project_tasks').first()).description_rich_text)).toEqual(blocks);
    expect(await discardTaskDescriptionImages(scope)).toEqual({ deletedDocumentIds: [], failures: [] });
    // Removing a saved block does not delete the durable document either.
    await updateTaskWithChecklist(taskId, serializeTaskDescriptions([]));
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it.each(['document:update', 'document:associate', 'record', 'audience', 'rollback'])('retains comment privacy when description sharing fails: %s', async denial => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source', description: 'Original' });
    scope.taskId = taskId;
    await upload();
    const commentId = await createImageComment();
    await db('comment_threads').update({ collaboration_audience: 'organization_private', is_internal: true });
    auth.enforceComment = true;
    if (denial === 'record') auth.deniedUpdateDocument = documentId;
    else if (denial === 'audience') {
      auth.user.user_type = 'client';
      await db('users').where({ user_id: auth.user.user_id }).update({ user_type: 'client' });
    } else if (denial !== 'rollback') auth.denied = denial;
    const content = serializeTaskDescriptions(blocks);
    await expect(withTransaction(db, async trx => {
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, taskId, content);
      await trx('project_tasks').where({ task_id: taskId }).update(content);
      if (denial === 'rollback') throw new Error('save failed');
    })).rejects.toThrow(denial === 'rollback' ? 'save failed' : 'Permission denied');
    expect(await db('comment_attachment_drafts')).toMatchObject([{ document_id: documentId, comment_id: commentId, state: 'attached' }]);
    expect((await db('project_tasks').first()).description).toBe('Original');
    const client = { tenant: auth.tenant, user_id: randomUUID(), user_type: 'client' };
    await db('users').insert(client);
    expect(await canReadCommentAttachment(db, auth.tenant, client, documentId)).toBe(false);
    auth.user.user_type = 'internal';
    await db('users').where({ user_id: auth.user.user_id }).update({ user_type: 'internal' });
    auth.denied = ''; auth.deniedUpdateDocument = null;
    expect(await updateTaskWithChecklist(taskId, content, scope)).toMatchObject({ task_id: taskId });
    expect(await db('comment_attachment_drafts')).toHaveLength(0);
  });

  async function seedTicketCommentImage(scoped = true) {
    await upload();
    await db(DESCRIPTION_SESSIONS).update({ document_ids: '[]' });
    const ticketId = randomUUID(), commentId = randomUUID(), threadId = randomUUID();
    await db('tickets').insert({ tenant: auth.tenant, ticket_id: ticketId });
    await db('comments').insert({ tenant: auth.tenant, comment_id: commentId, ticket_id: ticketId,
      thread_id: threadId, note: JSON.stringify(blocks), publish_state: 'published', is_internal: true });
    await db('comment_threads').insert({ tenant: auth.tenant, thread_id: threadId, ticket_id: ticketId, is_internal: true });
    await db('ticket_comment_attachments').insert({ tenant: auth.tenant, document_id: documentId,
      ticket_id: ticketId, comment_id: commentId, created_by: auth.user.user_id, state: 'attached' });
    if (scoped) await db('comment_attachment_drafts').insert({ tenant: auth.tenant, document_id: documentId,
      file_id: fileId, entity_type: 'ticket', entity_id: ticketId, comment_id: commentId,
      created_by: auth.user.user_id, state: 'attached' });
    await db('document_associations').insert({ tenant: auth.tenant, document_id: documentId, entity_type: 'ticket', entity_id: ticketId });
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Destination', description: 'Original' });
    auth.enforceComment = true;
    return commentId;
  }

  it.each(['task', 'existing task association', 'legacy ticket attachment', 'template', 'ticket', 'legacy ticket handoff'])('keeps copied ticket-comment images readable after withdrawal: %s', async destination => {
    const commentId = await seedTicketCommentImage(!destination.startsWith('legacy'));
    const sourceTicketId = (await db('comments').where({ comment_id: commentId }).first()).ticket_id;
    const client = { tenant: auth.tenant, user_id: randomUUID(), user_type: 'client' };
    await db('users').insert(client);
    expect(await canReadCommentAttachment(db, auth.tenant, client, documentId)).toBe(false);
    expect(await canReadCommentAttachment(db, auth.tenant, auth.user, documentId)).toBe(true);
    if (destination === 'existing task association') await db('document_associations').insert({
      tenant: auth.tenant, document_id: documentId, entity_type: 'project_task', entity_id: taskId,
    });
    if (destination === 'ticket' || destination === 'legacy ticket handoff') {
      const ticketId = await createInheritedTicket();
      expect(await db('document_associations')).toMatchObject([{ document_id: documentId, entity_type: 'ticket', entity_id: ticketId }]);
      expect((await db('tickets').where({ ticket_id: ticketId }).first()).attributes.description).toBe(JSON.stringify(blocks));
    } else if (destination === 'template') {
      const { task } = await seedTemplateWithMissingImage();
      await updateTemplateTask(task.template_task_id, serializeTaskDescriptions(blocks));
      expect(await db('project_template_task_images')).toMatchObject([{ document_id: documentId }]);
    } else {
      expect(await updateTaskWithChecklist(taskId, serializeTaskDescriptions(blocks))).toMatchObject({ task_id: taskId });
      expect(parseTaskRichTextContent((await db('project_tasks').first()).description_rich_text)).toEqual(blocks);
      expect(await db('document_associations').where({ entity_type: 'project_task' })).toHaveLength(1);
    }
    expect(await db('ticket_comment_attachments')).toHaveLength(0);
    expect(await db('comment_attachment_drafts')).toHaveLength(0);
    expect(await db('document_associations').where({ entity_type: 'ticket', entity_id: sourceTicketId })).toHaveLength(0);
    if (destination === 'ticket' || destination === 'legacy ticket handoff') {
      // Ordinary staff document access cannot bypass the destination ticket.
      auth.ticketAllowed = false;
      expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [
        { document_id: documentId, file_id: fileId } as any,
      ]))).toEqual(new Set([documentId]));
      auth.ticketAllowed = true;
    } else {
      // Source ticket access alone must not bypass the destination project gate
      // after releasing the private comment's ownership (including templates).
      auth.projectAllowed = false;
      expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, client as any, [
        { document_id: documentId, file_id: fileId } as any,
      ]))).toEqual(new Set([documentId]));
      auth.projectAllowed = true;
      expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [
        { document_id: documentId, file_id: fileId } as any,
      ]))).toEqual(new Set());
    }
    await db.transaction(async trx => {
      await trx('comments').where({ comment_id: commentId }).update({ deleted_at: new Date() });
      await withdrawCommentAttachments(trx, auth.tenant, commentId);
    });
    expect(await canReadCommentAttachment(db, auth.tenant, { ...auth.user, seat_reader: false }, documentId)).toBe(true);
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [
      { document_id: documentId, file_id: fileId } as any,
    ]))).toEqual(new Set());
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  describe.each(['task', 'ticket'])('%s destination', destination => {
    it.each(['document:read', 'document:update', 'document:associate', 'record', 'ticket', 'audience', 'draft', 'withdrawn', 'rollback'])('retains ticket-comment ownership on denied or failed sharing: %s', async denial => {
      const commentId = await seedTicketCommentImage();
      if (denial === 'record') auth.deniedUpdateDocument = documentId;
      else if (denial === 'ticket') auth.ticketAllowed = false;
      else if (denial === 'audience') {
        auth.user.user_type = 'client';
        await db('users').where({ user_id: auth.user.user_id }).update({ user_type: 'client' });
      } else if (denial === 'draft') {
        await db('ticket_comment_attachments').update({ state: 'draft', expires_at: new Date(Date.now() + 60000) });
        await db('comment_attachment_drafts').update({ state: 'draft' });
      } else if (denial === 'withdrawn') await db.transaction(trx => withdrawCommentAttachments(trx, auth.tenant, commentId));
      else if (denial !== 'rollback') auth.denied = denial;
      const original = await db('ticket_comment_attachments');
      const drafts = await db('comment_attachment_drafts');
      const associations = await db('document_associations');
      await expect(withTransaction(db, async trx => {
        if (destination === 'ticket') await associateCreatedTicketDescriptionImages(trx, auth.tenant, auth.user as any, randomUUID(), JSON.stringify(blocks));
        else await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, taskId, serializeTaskDescriptions(blocks));
        if (denial === 'rollback') throw new Error('save failed');
      })).rejects.toThrow(denial === 'rollback' ? 'save failed' : 'Permission denied');
      expect(await db('ticket_comment_attachments')).toEqual(original);
      expect(await db('comment_attachment_drafts')).toEqual(drafts);
      expect(await db('document_associations')).toEqual(associations);
      expect(await db('document_associations').where({ entity_type: 'project_task' })).toHaveLength(0);
      expect((await db('project_tasks').first()).description).toBe('Original');
    });

    it.each(['save', 'withdraw'])('serializes ticket-comment withdrawal with description sharing when %s owns the lock', async first => {
      const commentId = await seedTicketCommentImage();
      const destinationId = destination === 'task' ? taskId : randomUUID();
      const share = (trx: Knex.Transaction) => destination === 'task'
        ? associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, destinationId, serializeTaskDescriptions(blocks))
        : associateCreatedTicketDescriptionImages(trx, auth.tenant, auth.user as any, destinationId, JSON.stringify(blocks));
      const trx = await db.transaction();
      try {
        if (first === 'save') {
          await share(trx);
          const withdraw = db.transaction(other => withdrawCommentAttachments(other, auth.tenant, commentId));
          await trx.commit();
          await withdraw;
          expect(await canReadCommentAttachment(db, auth.tenant, { ...auth.user, seat_reader: false }, documentId)).toBe(true);
          expect(await db('document_associations').where({ entity_id: destinationId })).toHaveLength(1);
          expect(await db('document_associations')).toHaveLength(1);
        } else {
          await withdrawCommentAttachments(trx, auth.tenant, commentId);
          const save = expect(db.transaction(share)).rejects.toThrow('Permission denied');
          await trx.commit();
          await save;
          expect(await db('document_associations').where({ entity_id: destinationId })).toHaveLength(0);
          expect((await db('ticket_comment_attachments').first()).state).toBe('removed');
        }
      } finally { if (!trx.isCompleted()) await trx.rollback(); }
    });
  });

  it('retains independently shared ticket associations when releasing a source comment', async () => {
    await seedTicketCommentImage();
    const independentTicketId = randomUUID();
    await db('tickets').insert({ tenant: auth.tenant, ticket_id: independentTicketId });
    await db('document_associations').insert({ tenant: auth.tenant, document_id: documentId, entity_type: 'ticket', entity_id: independentTicketId });
    await updateTaskWithChecklist(taskId, serializeTaskDescriptions(blocks));
    expect(await db('document_associations').where({ entity_type: 'ticket' })).toMatchObject([{ entity_id: independentTicketId }]);
  });

  it('hands off a task-comment image without retaining its source task grant', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    const commentId = await createImageComment();
    auth.enforceComment = true;
    const ticketId = await createInheritedTicket();
    expect(await db('document_associations')).toMatchObject([{ document_id: documentId, entity_type: 'ticket', entity_id: ticketId }]);
    expect(await db('document_associations')).toHaveLength(1);
    expect(await db('comment_attachment_drafts')).toHaveLength(0);
    await deleteTaskCommentWithDb(db, auth.tenant, auth.user as any, commentId);
    expect(await canReadCommentAttachment(db, auth.tenant, { ...auth.user, seat_reader: false }, documentId)).toBe(true);
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it('preserves missing legacy images during comment text edits, including a pending transfer', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    const legacy = [{ type: 'image', props: { url: `/api/documents/view/${randomUUID()}` } }];
    const commentId = await createImageComment('Original comment');
    // Simulate an existing comment whose legacy document was deleted.
    await db('project_task_comments').where({ task_comment_id: commentId }).update({ note: JSON.stringify(legacy) });
    const edited = [...legacy, { type: 'paragraph', content: [{ type: 'text', text: 'Edited text' }] }];
    await updateTaskCommentWithDb(db, auth.tenant, auth.user as any, commentId, { note: JSON.stringify(edited) });
    expect((await db('project_task_comments').first()).note).toBe(JSON.stringify(edited));
    await upload();
    await updateTaskCommentWithDb(db, auth.tenant, auth.user as any, commentId, { note: JSON.stringify([...edited, ...blocks]) });
    expect(await db('comment_attachment_drafts')).toMatchObject([{ document_id: documentId, comment_id: commentId, state: 'attached' }]);
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(await db('documents')).toHaveLength(1);
  });

  it.each(['document:read', 'document:update', 'document:associate', 'project', 'user', 'tenant'])('rejects unauthorized comment image transfer: %s', async denial => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    if (denial === 'project') auth.projectAllowed = false;
    else if (denial === 'user') await db(DESCRIPTION_SESSIONS).update({ created_by: randomUUID() });
    else if (denial === 'tenant') await db('documents').update({ tenant: randomUUID() });
    else auth.denied = denial;
    await expect(createImageComment()).rejects.toThrow('Permission denied');
    expect(await db('project_task_comments')).toHaveLength(0);
    expect(await db('comment_threads')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
  });

  it('rejects a comment save after discard won the session lock', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    await discardTaskDescriptionImages(scope);
    await expect(createImageComment()).rejects.toThrow('no longer available');
    expect(await db('project_task_comments')).toHaveLength(0);
  });

  it('serializes comment save before discard and preserves its image', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    const trx = await db.transaction();
    try {
      await createTaskCommentWithDb(trx as any, auth.tenant, auth.user as any, { taskId, note: JSON.stringify(blocks) });
      const discard = discardTaskDescriptionImages(scope);
      await trx.commit();
      expect((await discard).failures).toEqual([]);
      expect(await db('project_task_comments')).toHaveLength(1);
      expect(await db('documents')).toHaveLength(1);
      expect(auth.deleteFile).not.toHaveBeenCalled();
    } finally { if (!trx.isCompleted()) await trx.rollback(); }
  });

  it('rejects a comment while concurrent discard owns the session', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    const trx = await db.transaction();
    try {
      await lockTaskDescriptionSession(trx, auth.tenant, auth.user as any, scope);
      await trx(DESCRIPTION_SESSIONS).update({ state: 'discarded' });
      const comment = expect(createImageComment()).rejects.toThrow('Permission denied');
      await trx.commit();
      await comment;
      expect(await db('project_task_comments')).toHaveLength(0);
      expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    } finally { if (!trx.isCompleted()) await trx.rollback(); }
  });

  it('rolls back comment ownership on failure and permits retry', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Source' });
    await upload();
    await expect(withTransaction(db, async trx => {
      await createTaskCommentWithDb(trx, auth.tenant, auth.user as any, { taskId, note: JSON.stringify(blocks) });
      throw new Error('comment save failed');
    })).rejects.toThrow('comment save failed');
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    expect(await db('document_associations')).toHaveLength(0);
    expect(await db('comment_attachment_drafts')).toHaveLength(0);
    await createImageComment();
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([]);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it('keeps inherited ticket images when existing task edits are discarded', async () => {
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description: 'Original' });
    scope.taskId = taskId;
    await upload();
    const ticketId = await createInheritedTicket();
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([]);
    expect(await discardTaskDescriptionImages(scope)).toEqual({ deletedDocumentIds: [], failures: [] });
    expect((await db('tickets').first()).attributes.description).toBe(JSON.stringify(blocks));
    expect((await db('project_tasks').first()).description).toBe('Original');
    expect(await db('document_associations')).toMatchObject([{ entity_type: 'ticket', entity_id: ticketId, document_id: documentId }]);
    expect((await db('documents').first()).is_client_visible).toBe(true);
    expect(await db.transaction(trx => deniedTaskDescriptionDrafts(trx, auth.tenant, randomUUID(), [documentId]))).toEqual(new Set());
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it('preserves ticket ownership after a later task save and enforces ticket read access', async () => {
    await upload(); await createInheritedTicket();
    await addTaskToPhase(phaseId, { task_name: 'Also saved', ...serializeTaskDescriptions(blocks) }, [], scope);
    expect(await db('document_associations')).toHaveLength(2);
    auth.projectAllowed = false;
    const docs = await db('documents');
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, docs))).toEqual(new Set());
    auth.ticketAllowed = false;
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, docs))).toEqual(new Set([documentId]));
    auth.ticketAllowed = true; auth.denied = 'ticket:read';
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, docs))).toEqual(new Set([documentId]));
  });

  it('rolls back ticket ownership on failed save and reuses the upload on retry', async () => {
    await upload();
    await expect(createInheritedTicket(true)).rejects.toThrow('ticket save failed');
    expect(await db('tickets')).toHaveLength(0);
    expect(await db('document_associations')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    await createInheritedTicket();
    await discardTaskDescriptionImages(scope);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });

  it.each([false, true])('creates a ticket with images without ticket update access (saved source=%s)', async saved => {
    await upload();
    if (saved) await addTaskToPhase(phaseId, { task_name: 'Source', ...serializeTaskDescriptions(blocks) }, [], scope);
    auth.denied = 'ticket:update';
    auth.ticketAllowed = false;
    const ticketId = await createInheritedTicket();
    expect((await db('tickets').first()).attributes.description).toBe(JSON.stringify(blocks));
    expect(await db('document_associations').where({ entity_type: 'ticket', entity_id: ticketId }))
      .toMatchObject([{ document_id: documentId }]);
    await discardTaskDescriptionImages(scope);
    expect(auth.deleteFile).not.toHaveBeenCalled();
    expect(await db('documents')).toHaveLength(1);
  });

  it.each(['document:read', 'document:update', 'document:associate', 'project', 'document record', 'user', 'tenant'])('rejects unauthorized ticket image transfer: %s', async denial => {
    await upload();
    const user = { ...auth.user };
    try {
      if (denial === 'project') auth.projectAllowed = false;
      else if (denial === 'document record') auth.documentAllowed = false;
      else if (denial === 'user') auth.user = { ...user, user_id: randomUUID() };
      else if (denial === 'tenant') await db('documents').update({ tenant: randomUUID() });
      else auth.denied = denial;
      await expect(createInheritedTicket()).rejects.toThrow('Permission denied');
      expect(await db('tickets')).toHaveLength(0);
      expect(await db('document_associations')).toHaveLength(0);
      expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    } finally { auth.user = user; }
  });

  it('serializes ticket handoff before discard without deleting committed bytes', async () => {
    await upload();
    const trx = await db.transaction();
    try {
      const ticketId = randomUUID();
      await trx('tickets').insert({ tenant: auth.tenant, ticket_id: ticketId, attributes: { description: JSON.stringify(blocks) } });
      await associateCreatedTicketDescriptionImages(trx, auth.tenant, auth.user as any, ticketId, JSON.stringify(blocks));
      const discard = discardTaskDescriptionImages(scope);
      await trx.commit();
      expect((await discard).failures).toEqual([]);
      expect(auth.deleteFile).not.toHaveBeenCalled();
      expect(await db('documents')).toHaveLength(1);
    } finally { if (!trx.isCompleted()) await trx.rollback(); }
  });

  it('rejects ticket handoff after discard wins, without persisting a broken ticket', async () => {
    await upload();
    await discardTaskDescriptionImages(scope);
    await expect(createInheritedTicket()).rejects.toThrow('Description image is no longer available');
    expect(await db('tickets')).toHaveLength(0);
  });

  it('protects persisted ticket references even when a legacy writer omitted association', async () => {
    await upload();
    await db('tickets').insert({ tenant: auth.tenant, ticket_id: randomUUID(), attributes: { description: JSON.stringify(blocks) } });
    expect((await discardTaskDescriptionImages(scope)).failures).toEqual([{ documentId, reason: 'Image is still referenced' }]);
    expect(auth.deleteFile).not.toHaveBeenCalled();
    expect(await db('documents')).toHaveLength(1);
  });

  it.each(['document:read', 'document:update', 'record'])('localizes template wizard image sharing denials: %s', async denial => {
    await upload(); await save();
    if (denial === 'record') auth.documentAllowed = false; else auth.denied = denial;
    const wizard = { template_name: 'Images', phases: [{ temp_id: 'phase', phase_name: 'Phase', order_number: 0 }],
      tasks: [{ temp_id: 'task', phase_temp_id: 'phase', task_name: 'Images', order_number: 0, ...serializeTaskDescriptions(blocks) }] } as any;
    expect(await createTemplateFromWizard(wizard)).toMatchObject({ messageKey: 'projects:errors.permissions.descriptionImages' });
    expect(await db('project_templates')).toHaveLength(0);
  });

  it('real create/update actions roll back image commits and save later retry edits', async () => {
    await upload();
    auth.failChecklist = true;
    await expect(addTaskToPhase(phaseId, { task_name: 'Draft', ...serializeTaskDescriptions(blocks) }, [{
      item_name: 'Checklist item', description: null, assigned_to: null, completed: false, due_date: null, order_number: 1,
    }] as any, scope)).rejects.toThrow('checklist write failed');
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

  it.each(['create', 'update'])('associates mixed copied and pending images atomically on %s, with authorized retry', async operation => {
    const copiedId = randomUUID(); const copiedFile = randomUUID();
    const sourceProject = randomUUID(); const sourcePhase = randomUUID(); const sourceTask = randomUUID();
    await db('projects').insert({ tenant: auth.tenant, project_id: sourceProject });
    await db('project_phases').insert({ tenant: auth.tenant, phase_id: sourcePhase, project_id: sourceProject });
    const copiedBlock = { type: 'image', props: { url: `/api/documents/view/${copiedFile}`, caption: 'Copied' } };
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: sourceTask, phase_id: sourcePhase, ...serializeTaskDescriptions([copiedBlock]) });
    await db('documents').insert({ tenant: auth.tenant, document_id: copiedId, file_id: copiedFile, created_by: auth.user.user_id, mime_type: 'image/png' });
    await db('document_associations').insert({ tenant: auth.tenant, document_id: copiedId, entity_id: sourceTask, entity_type: 'project_task' });
    if (operation === 'update') {
      await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description: 'Existing text' });
      scope.taskId = taskId;
    }
    await upload();
    const mixedBlocks = [...blocks, copiedBlock];
    const data = { task_name: 'Mixed images', ...serializeTaskDescriptions(mixedBlocks) };
    const submit = () => operation === 'create'
      ? addTaskToPhase(phaseId, data, [], scope)
      : updateTaskWithChecklist(taskId, data, scope);

    // Reading the copied document is allowed; sharing it is independently denied.
    auth.deniedUpdateDocument = copiedId;
    expect(await submit()).toMatchObject({ permissionError: expect.any(String) });
    expect(await db('document_associations')).toHaveLength(1);
    expect(await db('project_tasks').where({ phase_id: phaseId })).toHaveLength(operation === 'update' ? 1 : 0);
    if (operation === 'update') expect((await db('project_tasks').where({ task_id: taskId }).first()).description).toBe('Existing text');
    expect(await db(DESCRIPTION_SESSIONS).first()).toMatchObject({ state: 'open', document_ids: [documentId] });
    expect((await db('documents').where({ document_id: documentId }).first()).is_client_visible).toBe(false);
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();

    auth.deniedUpdateDocument = null; auth.ticketAllowed = true;
    const saved = await submit() as any;
    expect(saved.task_id).toBeTruthy();
    expect((await db('document_associations').where({ entity_id: saved.task_id })).map(row => row.document_id).sort()).toEqual([documentId, copiedId].sort());
    const reloaded = await db('project_tasks').where({ task_id: saved.task_id }).first();
    expect(parseTaskRichTextContent(reloaded.description_rich_text)).toEqual(mixedBlocks);
    expect(reloaded.description).toBe(data.description);
    expect((await db('documents').where({ document_id: copiedId }).first()).is_client_visible).toBe(false);
    // A reader with access only to the destination can load both images.
    auth.readableProject = projectId;
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, [
      { document_id: documentId }, { document_id: copiedId },
    ]))).toEqual(new Set());
    await submit();
    expect(await db('document_associations').where({ entity_id: saved.task_id })).toHaveLength(2);
    expect(vi.mocked(publishWorkflowEvent).mock.calls.filter(([event]) => event.eventType === 'DOCUMENT_ASSOCIATED')).toHaveLength(2);
    await discardTaskDescriptionImages(scope);
    expect(auth.deleteFile).not.toHaveBeenCalled();
    expect(await db('documents')).toHaveLength(2);
  });


  it.each([false, true])('rejects local images in unauthenticated inbound writes (committed=%s)', async committed => {
    await upload(); if (committed) await save();
    const result = await getAction('createProjectTask')!.handle({ tenant: auth.tenant } as any, { task_name: 'Inbound', description: serializeTaskDescriptions(blocks).description });
    expect(result).toMatchObject({ success: false, metadata: { field: 'description' } });
    expect(await db('project_tasks')).toHaveLength(committed ? 1 : 0);
  });
  it('rejects pending images through the real workflow Markdown update transaction', async () => {
    await upload();
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, task_name: 'Before', description: 'Legacy text' });
    const action = getActionRegistryV2().get('projects.update_task', 1)!;
    await expect(action.handler({ task_id: taskId, patch: { description: serializeTaskDescriptions(blocks).description } } as any, {} as any)).rejects.toThrow('Cannot share');
    expect((await db('project_tasks').first()).description).toBe('Legacy text');
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    expect(await db('document_associations')).toHaveLength(0);
  });
  it('preserves ordinary document links and pre-existing missing images during text edits', async () => {
    const description = `Legacy ![Missing](/api/documents/view/${fileId})`;
    await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description });
    expect(await updateTaskWithChecklist(taskId, { description: `${description}\nMore text`, description_rich_text: null })).toMatchObject({ task_id: taskId });
    auth.denied = 'document:read';
    expect(await updateTaskWithChecklist(taskId, { task_name: 'Rename only' })).toMatchObject({ task_id: taskId });
    expect(await addTaskToPhase(phaseId, { task_name: 'Link', description: `[Document](/api/documents/view/${fileId})` }, [])).toMatchObject({ task_name: 'Link' });
  });

  it.each(['create', 'update'])('rejects Markdown-only pending references without a session on %s', async operation => {
    await upload();
    const description = serializeTaskDescriptions(blocks).description;
    if (operation === 'update') await db('project_tasks').insert({ tenant: auth.tenant, task_id: taskId, phase_id: phaseId, description: 'Existing' });
    const result = operation === 'create'
      ? await addTaskToPhase(phaseId, { task_name: 'Draft', description, description_rich_text: null }, [])
      : await updateTaskWithChecklist(taskId, { description, description_rich_text: null });
    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(await db('document_associations')).toHaveLength(0);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    if (operation === 'update') expect((await db('project_tasks').first()).description).toBe('Existing');
    else expect(await db('project_tasks')).toHaveLength(0);
  });
  it('validates both description projections even when JSON does not contain the pending image', async () => {
    await upload();
    const result = await addTaskToPhase(phaseId, { task_name: 'Draft', description: serializeTaskDescriptions(blocks).description, description_rich_text: '[]' }, []);
    expect(result).toMatchObject({ permissionError: expect.any(String) });
  });
  it('commits Markdown-only images with a valid session and requires association permission', async () => {
    await upload();
    const data = { task_name: 'Draft', description: serializeTaskDescriptions(blocks).description, description_rich_text: null };
    auth.denied = 'document:associate';
    expect(await addTaskToPhase(phaseId, data, [], scope)).toMatchObject({ permissionError: expect.any(String) });
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    auth.denied = '';
    const task = await addTaskToPhase(phaseId, data, [], scope) as any;
    expect(await db('document_associations').where({ entity_id: task.task_id })).toHaveLength(1);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([]);
  });
  it.each(['project_task:create', 'project_task:update', 'project_task:read'])('does not require comment permission %s for descriptions', async permission => {
    auth.denied = permission;
    await upload(); await save();
    expect(await updateTaskWithChecklist(taskId, { description: 'Edited', description_rich_text: null }, scope)).toMatchObject({ task_id: taskId });
    const documents = await db('documents');
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, documents))).toEqual(new Set());
  });
  async function seedTemplateWithMissingImage(tenant = auth.tenant, rich = true) {
    const [template] = await db('project_templates').insert({ tenant, template_name: 'Existing' }).returning('*');
    const [phase] = await db('project_template_phases').insert({ tenant, template_id: template.template_id, phase_name: 'Phase' }).returning('*');
    const description = serializeTaskDescriptions(blocks);
    const [task] = await db('project_template_tasks').insert({
      tenant, template_phase_id: phase.template_phase_id, task_name: 'Before',
      ...description, description_rich_text: rich ? description.description_rich_text : null,
    }).returning('*');
    return { template, task };
  }

  function templateEdit(task: any, description = task) {
    return {
      template_name: 'Renamed template', phases: [{ temp_id: 'phase', phase_name: 'Phase', order_number: 0 }],
      tasks: [{ temp_id: task.template_task_id, phase_temp_id: 'phase', task_name: 'Renamed task', order_number: 0,
        description: description.description, description_rich_text: description.description_rich_text }],
    } as any;
  }

  describe.each(['task edit', 'template replacement'])('missing template images: %s', operation => {
    it.each([false, true])('saves a title-only edit with unchanged missing images (rich=%s)', async rich => {
      const { template, task } = await seedTemplateWithMissingImage(auth.tenant, rich);
      // The form submits the stored description even when only the title changes.
      const result = operation === 'task edit'
        ? await updateTemplateTask(task.template_task_id, { task_name: 'Renamed task',
          description: task.description, description_rich_text: task.description_rich_text })
        : await updateTemplateFromEditor(template.template_id, templateEdit(task));
      if (operation === 'task edit') expect(result).toMatchObject({ task_name: 'Renamed task' });
      else expect(result).toBeUndefined();
      const [saved] = await db('project_template_tasks');
      expect(saved).toMatchObject({ task_name: 'Renamed task', description: task.description,
        description_rich_text: task.description_rich_text });
      expect(await db('project_template_task_images')).toHaveLength(0);
    });

    it('rejects newly introduced missing images and rolls back the edit', async () => {
      const { template, task } = await seedTemplateWithMissingImage();
      const description = serializeTaskDescriptions([...blocks, {
        type: 'image', props: { url: `/api/documents/view/${randomUUID()}` },
      }]);
      await expect(operation === 'task edit'
        ? updateTemplateTask(task.template_task_id, { task_name: 'Renamed task', ...description })
        : updateTemplateFromEditor(template.template_id, templateEdit(task, description)))
        .rejects.toThrow('A description image is no longer available');
      expect(await db('project_template_tasks')).toEqual([task]);
      expect((await db('project_templates').first()).template_name).toBe('Existing');
    });
  });

  it.each(['new task', 'another template', 'another tenant'])('does not inherit missing references from %s during template replacement', async source => {
    const { template, task } = await seedTemplateWithMissingImage();
    const other = source === 'new task' ? { template_task_id: randomUUID() }
      : (await seedTemplateWithMissingImage(source === 'another tenant' ? randomUUID() : auth.tenant)).task;
    await expect(updateTemplateFromEditor(template.template_id, templateEdit({ ...task, template_task_id: other.template_task_id })))
      .rejects.toThrow('A description image is no longer available');
    expect(await db('project_template_tasks').where({ template_task_id: task.template_task_id })).toEqual([task]);
    expect((await db('project_templates').where({ template_id: template.template_id }).first()).template_name).toBe('Existing');
  });

  it('clears a copied image-only template description without deleting its saved document', async () => {
    await upload(); await save([blocks[1]]);
    const templateId = await createTemplateFromProject(projectId, { template_name: 'Images' }, { copyChecklists: false }) as string;
    const original = await db('project_template_tasks').first();
    expect(descriptionImageIds(original)).toEqual(new Set([fileId]));
    const documents = await db('documents');
    const ownership = await db('project_template_task_images');
    expect(ownership).toHaveLength(1);

    const empty = serializeTaskDescriptions([{ type: 'paragraph', content: [] }]);
    expect(await updateTemplateTask(original.template_task_id, empty)).toMatchObject({
      description: null, description_rich_text: null,
    });
    const reopened = await db('project_template_tasks').where({ template_task_id: original.template_task_id }).first();
    expect(reopened).toMatchObject({ description: null, description_rich_text: null });
    expect(descriptionImageIds(reopened)).toEqual(new Set());
    expect(await db('documents')).toEqual(documents);
    expect(await db('project_template_task_images')).toEqual(ownership);
    expect(auth.deleteFile).not.toHaveBeenCalled();

    const copiedTemplateId = await duplicateTemplate(templateId);
    expect(typeof copiedTemplateId).toBe('string');
    const copied = await db('project_template_tasks').whereNot({ template_task_id: original.template_task_id }).first();
    expect(copied).toMatchObject({ description: null, description_rich_text: null });
    expect(descriptionImageIds(copied)).toEqual(new Set());
    expect(await db('project_template_task_images').where({ template_task_id: copied.template_task_id })).toHaveLength(0);
    expect(await db('documents')).toEqual(documents);
  });

  it('creates, edits and copies real templates after the source task is deleted', async () => {
    await upload(); await save(); auth.enforceParent = true;
    const templateId = await createTemplateFromProject(projectId, { template_name: 'Images' }, { copyChecklists: false }) as string;
    expect(typeof templateId).toBe('string');
    expect(await db('project_template_task_images')).toHaveLength(1);
    await db('project_tasks').where({ task_id: taskId }).delete();
    const description = serializeTaskDescriptions(blocks);
    const wizard = { template_name: 'Edited images', phases: [{ temp_id: 'phase', phase_name: 'Phase', order_number: 0 }],
      tasks: [{ temp_id: 'task', phase_temp_id: 'phase', task_name: 'Images', order_number: 0, ...description }] } as any;
    expect(await updateTemplateFromEditor(templateId, wizard)).toBeUndefined();
    expect(await db('project_template_task_images')).toHaveLength(1);
    expect(await db('project_template_tasks')).toHaveLength(1);
    for (const copy of [() => duplicateTemplate(templateId), () => saveTemplateAsNew(templateId, 'Copy'), () => createTemplateFromWizard(wizard)]) {
      expect(typeof await copy()).toBe('string');
    }
    expect(await db('project_template_task_images')).toHaveLength(4);
    await db('project_templates').where({ template_id: templateId }).delete();
    expect(await db('project_template_task_images')).toHaveLength(3);
    const documents = await db('documents');
    expect(await db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, auth.user as any, documents))).toEqual(new Set());
  });
  it('retains template ownership after deleting its source, and associates images on application', async () => {
    await upload(); await save();
    const templateTaskId = randomUUID();
    const description = serializeTaskDescriptions(blocks);
    await withTransaction(db, async trx => {
      await trx('project_template_tasks').insert({ tenant: auth.tenant, template_task_id: templateTaskId, ...description });
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, templateTaskId, description, 'template');
    });
    await db('project_tasks').where({ task_id: taskId }).delete();
    const documents = await db('documents');
    const denied = (user = auth.user) => db.transaction(trx => deniedTaskDocuments(trx, auth.tenant, user as any, documents));
    expect(await denied()).toEqual(new Set());
    auth.denied = 'project:read'; expect(await denied()).toEqual(new Set([documentId])); auth.denied = '';
    expect(await denied({ ...auth.user, user_type: 'client' })).toEqual(new Set([documentId]));
    const destinationId = randomUUID();
    await withTransaction(db, async trx => {
      await trx('project_tasks').insert({ tenant: auth.tenant, task_id: destinationId, phase_id: phaseId, ...description });
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, auth.user as any, destinationId, description);
    });
    expect(await db('document_associations').where({ entity_id: destinationId })).toHaveLength(1);
    await db('project_template_tasks').where({ template_task_id: templateTaskId }).delete();
    expect(await db('project_template_task_images')).toHaveLength(0);
    expect(await denied()).toEqual(new Set());
    expect(await db('documents')).toHaveLength(1);
  });
  it.each(['pending', 'document:update', 'record', 'tenant', 'restricted'])('rolls back unauthorized template image ownership: %s', async denial => {
    await upload(); if (denial !== 'pending') await save();
    if (denial === 'document:update') auth.denied = denial;
    if (denial === 'record') auth.documentAllowed = false;
    if (denial === 'restricted') auth.governed = true;
    const actor = denial === 'tenant' ? { ...auth.user, tenant: randomUUID() } : auth.user;
    await expect(withTransaction(db, async trx => {
      const templateTaskId = randomUUID();
      await trx('project_template_tasks').insert({ tenant: auth.tenant, template_task_id: templateTaskId });
      await associateCopiedTaskDescriptionImages(trx, auth.tenant, actor as any, templateTaskId, serializeTaskDescriptions(blocks), 'template');
    })).rejects.toThrow('Permission denied');
    expect(await db('project_template_tasks')).toHaveLength(0);
    expect(await db('project_template_task_images')).toHaveLength(0);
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
    const result = await discardTaskDescriptionImages(scope);
    expect(result.failures).toEqual([{ documentId, reason: 'Image is still referenced' }]);
    expect((await db(DESCRIPTION_SESSIONS).first()).document_ids).toEqual([documentId]);
    expect(await deniedTaskDescriptionDrafts(db, auth.tenant, randomUUID(), [documentId])).toEqual(new Set([documentId]));
    expect(await db('documents')).toHaveLength(1);
    expect(auth.deleteFile).not.toHaveBeenCalled();
  });
  it.each(['project:update', 'document:create'])('denies missing %s permission', async permission => {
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
    await db('project_status_mappings').insert({ tenant: auth.tenant, project_id: destinationProject, phase_id: destinationPhase, project_status_mapping_id: statusId });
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
        await db('project_status_mappings').insert({ tenant: auth.tenant, project_id: destinationProject, phase_id: destinationPhase, project_status_mapping_id: statusId, custom_name: 'Open' });
        await db('project_tasks').where({ task_id: taskId }).update({ task_name: 'Source' });
        if (scenario.startsWith('document:')) auth.denied = scenario;
        if (scenario === 'record') auth.documentAllowed = false;
        if (scenario === 'foreign') {
          // A foreign document URL must not be adopted even when the actor can edit the destination.
          await db('document_associations').delete();
          await db('documents').update({ tenant: randomUUID() });
        }
        vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
        const importer = createProjectTaskRowImporter(parseProjectTaskImportOptions({ projectId: destinationProject, defaultPhaseName: 'Phase' }));
        const run = async () => {
          if (writer === 'workflow') {
            const action = getActionRegistryV2().get('projects.duplicate_task', 1)!;
            await action.handler({ source_task_id: taskId, target_phase_id: destinationPhase } as any, {} as any);
          } else {
            await withTransaction(db, trx => importer.importRow({ trx, tenant: auth.tenant, user: auth.user as any, existing: 'skip' }, {
              task_name: 'Imported', description: serializeTaskDescriptions(blocks).description, phase: 'Phase', status_mapping_id: statusId,
            }));
          }
        };
        if (scenario !== 'allowed') {
          if (writer === 'workflow') {
            await expect(run()).rejects.toThrow(/Permission denied|no longer available/);
          } else {
            const error = await run().then(() => null, (thrown: unknown) => thrown);
            expect(importer.describeError(error)?.key).toBe(
              `features/projects:import.rows.${scenario === 'foreign' ? 'imageUnavailable' : 'imageNotPermitted'}`,
            );
          }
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
