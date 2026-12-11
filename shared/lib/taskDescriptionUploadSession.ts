import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import type { Knex } from 'knex';
import type { IUser, IUserWithRoles } from '@alga-psa/types';
import { tenantDb, registerAfterCommit } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentAssociatedPayload } from '@alga-psa/workflow-streams';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { isResolverGovernedUser, isDocumentAssociationCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import { loadAuthorizedDocumentById } from './documentAccess';
import { convertMarkdownToBlocks } from './utils/markdownToBlocks';

export interface TaskDescriptionUploadScope {
  sessionId: string;
  phaseId: string;
  taskId?: string;
}
export const DESCRIPTION_SESSIONS = 'project_task_description_upload_sessions';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function authorizeTaskDescriptionUpload(
  trx: Knex.Transaction, tenant: string, user: IUser, scope: TaskDescriptionUploadScope,
) {
  if (!uuid.test(scope.sessionId) || !uuid.test(scope.phaseId) || (scope.taskId && !uuid.test(scope.taskId))) {
    throw new Error('Invalid description upload session');
  }
  // Governed viewers cannot edit descriptions, even if they can update task status.
  if (await isResolverGovernedUser(trx, { tenant, user }) ||
      !await hasPermission(user, 'project', 'update', trx) ||
      !await hasPermission(user, 'project_task', scope.taskId ? 'update' : 'create', trx) ||
      !await hasPermission(user, 'document', 'create', trx)) {
    throw new Error('Permission denied: Cannot upload task description images');
  }
  const db = tenantDb(trx, tenant);
  const phase = await db.table('project_phases').where({ phase_id: scope.phaseId }).first();
  const project = phase && await db.table('projects').where({ project_id: phase.project_id }).first();
  const authorize = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles, 'update');
  const read = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles, 'read');
  if (!project || !await authorize(project) || !await read(project)) throw new Error('Permission denied: Cannot edit this project');
  if (scope.taskId) {
    const task = await db.table('project_tasks').where({ task_id: scope.taskId }).first();
    const taskPhase = task && await db.table('project_phases').where({ phase_id: task.phase_id }).first();
    const taskProject = taskPhase && await db.table('projects').where({ project_id: taskPhase.project_id }).first();
    if (!taskProject || !await authorize(taskProject) || !await read(taskProject)) throw new Error('Permission denied: Cannot edit this task');
  }
}

/** Every upload, save and discard takes this lock first, including retries. */
export async function lockTaskDescriptionSession(
  trx: Knex.Transaction, tenant: string, user: IUser, scope: TaskDescriptionUploadScope,
) {
  await authorizeTaskDescriptionUpload(trx, tenant, user, scope);
  const db = tenantDb(trx, tenant);
  await db.table(DESCRIPTION_SESSIONS).insert({
    tenant, session_id: scope.sessionId, phase_id: scope.phaseId,
    task_id: scope.taskId ?? null, created_by: user.user_id,
  }).onConflict(['tenant', 'session_id']).ignore();
  const session = await db.table(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId }).forUpdate().first();
  if (session.created_by !== user.user_id || session.phase_id !== scope.phaseId || session.task_id !== (scope.taskId ?? null)) {
    throw new Error('Permission denied: Description upload session belongs to another editor');
  }
  if (session.committed_task_id) {
    const task = await db.table('project_tasks').where({ task_id: session.committed_task_id }).first();
    const phase = task && await db.table('project_phases').where({ phase_id: task.phase_id }).first();
    const project = phase && await db.table('projects').where({ project_id: phase.project_id }).first();
    const canRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles, 'read');
    if (!project || !await canRead(project)) throw new Error('Permission denied: Cannot read the saved task');
  }
  return session;
}

export function descriptionImageIds(content: string | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (!content) return ids;
  const visit = (blocks: any[]) => {
    for (const block of blocks) {
      if (block?.type === 'image' && typeof block.props?.url === 'string') {
        const match = /^\/api\/documents\/(?:view|download)\/([0-9a-f-]{36})(?:\?.*)?$/i.exec(block.props.url);
        if (match && uuid.test(match[1])) ids.add(match[1].toLowerCase());
      }
      if (Array.isArray(block?.children)) visit(block.children);
    }
  };
  const blocks = JSON.parse(content);
  if (!Array.isArray(blocks)) throw new Error('Invalid task description blocks');
  visit(blocks);
  return ids;
}

/** Called inside the task mutation transaction, before it can commit. Never unlinks saved images. */
export async function commitTaskDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser, session: any, taskId: string,
  content: string | null | undefined,
) {
  if (session.state !== 'open' && !(['saved', 'discarded'].includes(session.state) && session.committed_task_id === taskId)) {
    throw new Error('Description upload session is no longer open');
  }
  const db = tenantDb(trx, tenant);
  const ids = descriptionImageIds(content);
  const documents = session.document_ids.length
    ? await db.table('documents').whereIn('document_id', session.document_ids).orderBy('document_id').forUpdate().select('*')
    : [];
  if (documents.length !== session.document_ids.length) throw new Error('A pending description image is no longer available');
  const referenced = documents.filter(doc => ids.has(doc.file_id?.toLowerCase()) || ids.has(doc.document_id.toLowerCase()));
  if (referenced.length && session.state === 'discarded') throw new Error('Description images were discarded');
  if (referenced.length && !await hasPermission(user, 'document', 'update', trx)) {
    throw new Error('Permission denied: Cannot associate description images');
  }
  if (referenced.length && !await isDocumentAssociationCreateAllowed(trx, {
    tenant, user, targets: [{ entityType: 'project_task', entityId: taskId }],
  })) throw new Error('Permission denied: Cannot associate description images');
  for (const doc of referenced) {
    if (doc.created_by !== user.user_id || !doc.mime_type?.startsWith('image/') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'update', () => resolveMeetingDocumentBrowserActor(user, tenant))) {
      throw new Error('Permission denied: Cannot use this description image');
    }
    await associateDescriptionImage(trx, tenant, user, doc.document_id, taskId, true);
  }
  await db.table(DESCRIPTION_SESSIONS).where({ session_id: session.session_id }).update({
    state: session.state === 'discarded' ? 'discarded' : 'saved', committed_task_id: taskId,
    // Only committed images leave draft ownership. Unused uploads remain private,
    // even if cleanup fails after the task transaction commits.
    document_ids: JSON.stringify(session.document_ids.filter((id: string) => !referenced.some(doc => doc.document_id === id))),
  });
}

/** Applies to every description write, even when a client omits its session argument. */
export async function validateTaskDescriptionImageReferences(
  trx: Knex.Transaction, tenant: string, user: IUser, content: string | null | undefined,
  sessionId?: string, previousContent?: string | null,
) {
  const ids = [...descriptionImageIds(content)];
  if (!ids.length) return;
  if (!await hasPermission(user, 'document', 'read', trx)) {
    throw new Error('Permission denied: Cannot read this description image');
  }
  // Match cleanup's table-before-document lock order for legacy (sessionless) saves.
  await trx.raw('LOCK TABLE project_tasks IN ROW EXCLUSIVE MODE');
  const db = tenantDb(trx, tenant);
  const docs = await db.table('documents').where(builder => builder.whereIn('document_id', ids).orWhereIn('file_id', ids)).forShare().select('*');
  const previousIds = descriptionImageIds(previousContent);
  if (ids.some(id => !previousIds.has(id) && !docs.some(doc => doc.document_id === id || doc.file_id === id))) {
    throw new Error('A description image is no longer available');
  }
  for (const doc of docs) {
    const owner = await db.table(DESCRIPTION_SESSIONS)
      .whereRaw('document_ids @> ?::jsonb', [JSON.stringify([doc.document_id])]).first();
    if (owner &&
        (owner.session_id !== sessionId || owner.created_by !== user.user_id || owner.state === 'discarded')) {
      throw new Error('Permission denied: Image belongs to another description session');
    }
    if (!await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'read', () => resolveMeetingDocumentBrowserActor(user, tenant))) {
      throw new Error('Permission denied: Cannot read this description image');
    }
  }
}

/** Association and visibility events are emitted only after the destination commits. */
async function associateDescriptionImage(
  trx: Knex.Transaction, tenant: string, user: IUser, documentId: string, taskId: string,
  makeClientVisible = false,
) {
  const db = tenantDb(trx, tenant);
  const [association] = await db.table('document_associations').insert({
    tenant, document_id: documentId, entity_id: taskId, entity_type: 'project_task',
  }).onConflict().ignore().returning('association_id');
  // Copies preserve the existing document visibility policy.
  if (makeClientVisible) await db.table('documents').where({ document_id: documentId }).update({ is_client_visible: true });
  if (association) {
    const occurredAt = new Date().toISOString();
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'DOCUMENT_ASSOCIATED',
      payload: buildDocumentAssociatedPayload({
        documentId, entityType: 'project_task', entityId: taskId,
        associatedByUserId: user.user_id, associatedAt: occurredAt,
      }),
      ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'USER', actorUserId: user.user_id } },
      idempotencyKey: `document_associated:${association.association_id}`,
    }), 'taskDescriptionImages: DOCUMENT_ASSOCIATED');
    registerAfterCommit(trx, () => publishEvent({
      eventType: 'DOCUMENT_UPDATED',
      payload: {
        tenantId: tenant, occurredAt, documentId,
        updatedByUserId: user.user_id, updatedAt: occurredAt,
        changedFields: makeClientVisible ? ['document_associations', 'is_client_visible'] : ['document_associations'],
      },
    }), 'taskDescriptionImages: DOCUMENT_UPDATED');
  }
}

/** Copying an inline URL also grants destination access, so authorize it as sharing. */
export async function associateCopiedTaskDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser | undefined, taskId: string,
  description: { description?: string | null; description_rich_text?: string | null },
) {
  const legacy = description.description ?? '';
  const content = description.description_rich_text ?? (/^\s*\[\s*\{/.test(legacy) ? legacy : JSON.stringify(convertMarkdownToBlocks(legacy)));
  const ids = [...descriptionImageIds(content)];
  if (!ids.length) return;
  if (!user || user.tenant !== tenant ||
      !await hasPermission(user, 'document', 'read', trx) ||
      !await hasPermission(user, 'document', 'update', trx) ||
      !await isDocumentAssociationCreateAllowed(trx, {
        tenant, user, targets: [{ entityType: 'project_task', entityId: taskId }],
      })) throw new Error('Permission denied: Cannot share description images');
  // Same table-before-document order as discard. A pending session's image must
  // never be shared through a copy, even by its uploader.
  await trx.raw('LOCK TABLE project_tasks IN ROW EXCLUSIVE MODE');
  const db = tenantDb(trx, tenant);
  const documents = await db.table('documents')
    .where(builder => builder.whereIn('document_id', ids).orWhereIn('file_id', ids))
    .orderBy('document_id').forUpdate().select('*');
  if (ids.some(id => !documents.some(doc => doc.document_id === id || doc.file_id === id))) {
    throw new Error('A description image is no longer available');
  }
  for (const doc of documents) {
    const pending = await db.table(DESCRIPTION_SESSIONS)
      .whereRaw('document_ids @> ?::jsonb', [JSON.stringify([doc.document_id])]).first();
    if (pending || !doc.mime_type?.startsWith('image/') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'read', () => resolveMeetingDocumentBrowserActor(user, tenant)) ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'update', () => resolveMeetingDocumentBrowserActor(user, tenant))) {
      throw new Error('Permission denied: Cannot share this description image');
    }
    await associateDescriptionImage(trx, tenant, user, doc.document_id, taskId);
  }
}
