import type { Knex } from 'knex';
import { visibilityAudienceColumns } from './documentCreationAudience';
import type { IUser, IUserWithRoles } from '@alga-psa/types';
import { tenantDb, registerAfterCommit } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentAssociatedPayload } from '../workflow/streams/domainEventBuilders/documentAssociationEventBuilders';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { isResolverGovernedUser, isDocumentAssociationCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import { loadAuthorizedDocumentById } from './documentAccess';
import type { MeetingDocumentActor } from './meetingDocumentAdmission';

type IdentifyDocumentActor = () => Promise<MeetingDocumentActor>;

// Shared workflow callers have no browser credential. Admission remains lazy:
// ordinary documents do not need an actor; meeting artifacts fail closed unless
// the authenticated caller supplies its credential resolver.
const missingDocumentActor: IdentifyDocumentActor = async () => {
  throw Object.assign(new Error('This shared resource is not available for the requested operation.'), {
    name: 'CoManagedSharedWorkError', code: 'CO_MANAGED_SHARED_WORK_FORBIDDEN',
  });
};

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

export type TaskDescriptionContent = string | null | undefined | {
  description?: string | null;
  description_rich_text?: string | null;
};

/** BlockNote's HTML image parser can expand local paths to absolute URLs. */
function descriptionImageId(value: string): string | undefined {
  let path = value.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      const trusted = [process.env.NEXTAUTH_URL, process.env.APP_URL,
        process.env.NEXT_PUBLIC_APP_URL, process.env.NEXT_PUBLIC_BASE_URL].some(base => {
        try { return !!base && new URL(base).origin === url.origin; } catch { return false; }
      });
      if (!trusted || url.username || url.password) return;
      path = url.pathname + url.search + url.hash;
    } catch { return; }
  }
  const match = /^\/api\/documents\/(?:view|download)\/([0-9a-f-]{36})(?:[?#].*)?$/i.exec(path);
  return match && uuid.test(match[1]) ? match[1].toLowerCase() : undefined;
}

export function descriptionImageIds(content: TaskDescriptionContent): Set<string> {
  const ids = new Set<string>();
  if (!content) return ids;
  const visit = (blocks: any[]) => {
    for (const block of blocks) {
      if (block?.type === 'image' && typeof block.props?.url === 'string') {
        const id = descriptionImageId(block.props.url);
        if (id) ids.add(id);
      }
      if (Array.isArray(block?.children)) visit(block.children);
    }
  };
  // Validate both persisted projections: readers can choose either one. A client
  // cannot hide a pending URL in Markdown by supplying empty or unrelated JSON.
  const values = typeof content === 'string' ? [content] : [content.description, content.description_rich_text];
  for (const value of values) {
    if (!value) continue;
    if (/^\s*\[\s*\{/.test(value)) {
      try { visit(JSON.parse(value)); } catch {
        // Legacy plain text can resemble JSON; its URLs are still checked below.
      }
    }
    // Include inline/nested Markdown images as well as standalone blocks.
    // Ordinary document links in legacy text are not image associations.
    for (const match of value.matchAll(/!\[(?:\\.|[^\]])*\]\(\s*(?:<([^>]+)>|([^\s)]+))/gi)) {
      const id = descriptionImageId(match[1] ?? match[2]);
      if (id) ids.add(id);
    }
  }
  return ids;
}

/** Called inside the task mutation transaction, before it can commit. Never unlinks saved images. */
export async function commitTaskDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser, session: any, taskId: string,
  content: TaskDescriptionContent,
  identify: IdentifyDocumentActor = missingDocumentActor,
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
  const referenced = documents.filter(doc => (doc.file_id != null && ids.has(doc.file_id.toLowerCase())) || ids.has(doc.document_id.toLowerCase()));
  if (referenced.length && session.state === 'discarded') throw new Error('Description images were discarded');
  if (referenced.length && !await hasPermission(user, 'document', 'update', trx)) {
    throw new Error('Permission denied: Cannot associate description images');
  }
  if (referenced.length && !await isDocumentAssociationCreateAllowed(trx, {
    tenant, user, targets: [{ entityType: 'project_task', entityId: taskId }],
  })) throw new Error('Permission denied: Cannot associate description images');
  for (const doc of referenced) {
    if (doc.created_by !== user.user_id || !doc.mime_type?.startsWith('image/') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'update', identify)) {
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
  trx: Knex.Transaction, tenant: string, user: IUser, content: TaskDescriptionContent,
  sessionId?: string, previousContent?: TaskDescriptionContent,
  identify: IdentifyDocumentActor = missingDocumentActor,
) {
  const ids = [...descriptionImageIds(content)];
  if (!ids.length) return;
  if (!await hasPermission(user, 'document', 'read', trx)) {
    throw new Error('Permission denied: Cannot read this description image');
  }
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
    if (!await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'read', identify)) {
      throw new Error('Permission denied: Cannot read this description image');
    }
  }
}

/** Association and visibility events are emitted only after the destination commits. */
async function associateDescriptionImage(
  trx: Knex.Transaction, tenant: string, user: IUser, documentId: string, taskId: string,
  makeClientVisible = false, entityType: 'project_task' | 'ticket' = 'project_task',
) {
  const db = tenantDb(trx, tenant);
  const [association] = await db.table('document_associations').insert({
    tenant, document_id: documentId, entity_id: taskId, entity_type: entityType,
  }).onConflict().ignore().returning('association_id');
  // Copies preserve the existing document visibility policy.
  if (makeClientVisible) await db.table('documents').where({ document_id: documentId }).update({ ...visibilityAudienceColumns(true) });
  if (association) {
    const occurredAt = new Date().toISOString();
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'DOCUMENT_ASSOCIATED',
      payload: buildDocumentAssociatedPayload({
        documentId, entityType, entityId: taskId,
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

export class TaskDescriptionImageError extends Error {
  constructor(readonly kind: 'forbidden' | 'unavailable', message: string) {
    super(message);
    this.name = 'TaskDescriptionImageError';
  }
}

async function lockCommentImageOwners(trx: Knex.Transaction, tenant: string, documentId: string) {
  const db = tenantDb(trx, tenant);
  // Match ticket comment withdrawal's lock order before checking the audience.
  const ticketCommentOwner = await db.table('ticket_comment_attachments')
    .where({ document_id: documentId }).forUpdate().first();
  const commentOwner = await db.table('comment_attachment_drafts')
    .where({ document_id: documentId }).forUpdate().first();
  return { ticketCommentOwner, commentOwner };
}

/** Call only after source read/update and destination sharing authorization. */
async function releaseCommentImageOwnership(
  trx: Knex.Transaction, tenant: string, user: IUser, documentId: string,
  owners: Awaited<ReturnType<typeof lockCommentImageOwners>>,
  destination: { entityType: 'project_task' | 'ticket' | 'template'; entityId: string },
) {
  const { ticketCommentOwner, commentOwner } = owners;
  if (!ticketCommentOwner && !commentOwner) return;
  const db = tenantDb(trx, tenant);
  // The source association was protected by the comment audience. Releasing
  // that gate must not turn the source ticket/task into an independent grant.
  // Keep the destination and unrelated, independently acquired associations.
  const sources = [
    ...(ticketCommentOwner ? [{ entity_type: 'ticket', entity_id: ticketCommentOwner.ticket_id }] : []),
    ...(commentOwner ? [{ entity_type: commentOwner.entity_type, entity_id: commentOwner.entity_id }] : []),
  ];
  for (const source of sources) {
    if (source.entity_type !== destination.entityType || source.entity_id !== destination.entityId) {
      await db.table('document_associations').where({ document_id: documentId, ...source }).delete();
    }
  }
  if (ticketCommentOwner) await db.table('ticket_comment_attachments')
    .where({ attachment_id: ticketCommentOwner.attachment_id }).delete();
  if (commentOwner) await db.table('comment_attachment_drafts').where({ draft_id: commentOwner.draft_id }).delete();
  const occurredAt = new Date().toISOString();
  registerAfterCommit(trx, () => publishEvent({ eventType: 'DOCUMENT_UPDATED', payload: {
    tenantId: tenant, occurredAt, documentId, updatedByUserId: user.user_id,
    updatedAt: occurredAt, changedFields: ['document_associations'],
  } }), 'taskDescriptionImages: released comment ownership');
}

/** Copying an inline URL also grants destination access, so authorize it as sharing. */
export async function associateCopiedTaskDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser | undefined, taskId: string,
  description: { description?: string | null; description_rich_text?: string | null },
  destination: 'task' | 'template' = 'task',
  previousContent?: TaskDescriptionContent,
  authorization?: {
    hasPermission?: (resource: string, action: string) => Promise<boolean>;
    identify: () => Promise<MeetingDocumentActor>;
  },
) {
  const ids = [...descriptionImageIds(description)];
  if (!ids.length) return;
  const permitted = (resource: string, action: string) => authorization?.hasPermission
    ? authorization.hasPermission(resource, action)
    : user ? hasPermission(user, resource, action, trx) : Promise.resolve(false);
  const identify = authorization?.identify ?? missingDocumentActor;
  if (!user || user.tenant !== tenant ||
      !await permitted('document', 'read')) throw new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share description images');
  // A pending session's image must never be shared through a copy, even by its uploader.
  const db = tenantDb(trx, tenant);
  const documents = await db.table('documents')
    .where(builder => builder.whereIn('document_id', ids).orWhereIn('file_id', ids))
    .orderBy('document_id').forUpdate().select('*');
  const previousIds = descriptionImageIds(previousContent);
  if (ids.some(id => !previousIds.has(id) && !documents.some(doc => doc.document_id === id || doc.file_id === id))) {
    throw new TaskDescriptionImageError('unavailable', 'A description image is no longer available');
  }
  for (const doc of documents) {
    const pending = await db.table(DESCRIPTION_SESSIONS)
      .whereRaw('document_ids @> ?::jsonb', [JSON.stringify([doc.document_id])]).first();
    const owners = await lockCommentImageOwners(trx, tenant, doc.document_id);
    const { ticketCommentOwner, commentOwner } = owners;
    if (pending || !doc.mime_type?.startsWith('image/') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'read', identify)) {
      throw new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share this description image');
    }
    const existing = destination === 'template'
      ? await db.table('project_template_task_images').where({ template_task_id: taskId, document_id: doc.document_id }).first()
      : await db.table('document_associations').where({ entity_type: 'project_task', entity_id: taskId, document_id: doc.document_id }).first();
    // A comment association alone does not grant independent description
    // ownership. Publishing its image in a description requires sharing access,
    // even when both destinations are on the same task.
    if (existing && !commentOwner && !ticketCommentOwner) continue;
    if ((commentOwner && commentOwner.state !== 'attached') ||
        (ticketCommentOwner && ticketCommentOwner.state !== 'attached')) {
      throw new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share this description image');
    }
    if (!await permitted('document', 'update') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'update', identify) ||
        (destination === 'task' && !await isDocumentAssociationCreateAllowed(trx, {
          tenant, user, targets: [{ entityType: 'project_task', entityId: taskId }],
        }))) throw new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share description images');
    if (destination === 'template') {
      // Templates are tenant-wide project resources. Sharing into one must not
      // let a restricted project viewer broaden an image's audience.
      if (await isResolverGovernedUser(trx, { tenant, user }) ||
          !await permitted('project', 'read') ||
          (!await permitted('project', 'create') && !await permitted('project', 'update'))) {
        throw new TaskDescriptionImageError('forbidden', 'Permission denied: Cannot share description images with templates');
      }
      await db.table('project_template_task_images').insert({ tenant, template_task_id: taskId, document_id: doc.document_id }).onConflict().ignore();
      const occurredAt = new Date().toISOString();
      registerAfterCommit(trx, () => publishEvent({ eventType: 'DOCUMENT_UPDATED', payload: {
        tenantId: tenant, occurredAt, documentId: doc.document_id, updatedByUserId: user.user_id,
        updatedAt: occurredAt, changedFields: ['document_associations'],
      } }), 'templateDescriptionImages: DOCUMENT_UPDATED');
    } else {
      await associateDescriptionImage(trx, tenant, user, doc.document_id, taskId);
    }
    await releaseCommentImageOwnership(trx, tenant, user, doc.document_id, owners, {
      entityType: destination === 'template' ? 'template' : 'project_task', entityId: taskId,
    });
  }
}

/**
 * Quick Add can inherit unsaved task blocks. Transfer their ownership in the
 * ticket transaction, keeping the permanent URLs and the task editor intact.
 * Session locks precede document locks, just as in task save and discard.
 * Call only for a ticket inserted in this transaction after ticket:create and
 * assertTicketCreateAllowed authorize it. Creation does not require update access.
 */
export async function associateCreatedTicketDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser, ticketId: string,
  content: TaskDescriptionContent,
  identify: IdentifyDocumentActor = missingDocumentActor,
) {
  return transferDescriptionImages(trx, tenant, user, ticketId, content, 'ticket', false, undefined, identify);
}

/** Called inside an authorized comment save; existing comment drafts keep their own lifecycle. */
export async function associateTaskCommentDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser, taskId: string, note: string,
  previousNote?: string,
  identify: IdentifyDocumentActor = missingDocumentActor,
) {
  return transferDescriptionImages(trx, tenant, user, taskId, note, 'project_task', true, previousNote, identify);
}

async function transferDescriptionImages(
  trx: Knex.Transaction, tenant: string, user: IUser, entityId: string,
  content: TaskDescriptionContent, entityType: 'ticket' | 'project_task', pendingOnly = false,
  previousContent?: TaskDescriptionContent,
  identify: IdentifyDocumentActor = missingDocumentActor,
) {
  const ids = [...descriptionImageIds(content)];
  if (!ids.length) return;
  const db = tenantDb(trx, tenant);
  // An unrelated text edit must preserve unchanged, missing legacy images.
  // Newly introduced missing images still fail, including a discard/save race.
  const previousIds = descriptionImageIds(previousContent);
  const hasMissingImage = (documents: { document_id: string; file_id?: string | null }[]) =>
    ids.some(id => !previousIds.has(id) && !documents.some(doc => doc.document_id === id || doc.file_id === id));
  const findDocuments = () => db.table('documents')
    .where(builder => builder.whereIn('document_id', ids).orWhereIn('file_id', ids));
  const candidates = await findDocuments().select('document_id', 'file_id');
  if (hasMissingImage(candidates)) {
    throw new Error('Permission denied: Description image is no longer available');
  }
  const sessions = candidates.length ? await db.table(DESCRIPTION_SESSIONS).where(builder => {
    for (const doc of candidates) builder.orWhereRaw('document_ids @> ?::jsonb', [JSON.stringify([doc.document_id])]);
  }).orderBy('session_id').select('*') : [];
  // Ordinary saved/comment-draft images continue through the comment upload path.
  if (pendingOnly && !sessions.length) {
    // Discard may have completed between the candidate and ownership queries.
    const remaining = await findDocuments().select('document_id', 'file_id');
    if (hasMissingImage(remaining)) {
      throw new Error('Permission denied: Description image is no longer available');
    }
    return;
  }
  if (user.tenant !== tenant ||
      !await hasPermission(user, 'document', 'read', trx) ||
      !await hasPermission(user, 'document', 'update', trx) ||
      !await isDocumentAssociationCreateAllowed(trx, {
        tenant, user, targets: [{ entityType, entityId }],
      })) throw new Error('Permission denied: Cannot share description images');
  for (const session of sessions) {
    try {
      const locked = await lockTaskDescriptionSession(trx, tenant, user, {
        sessionId: session.session_id, phaseId: session.phase_id, taskId: session.task_id ?? undefined,
      });
      if (locked.state === 'discarded') throw new Error('Permission denied: Description images were discarded');
    } catch (error) {
      // Action callers localize image-sharing denials, including source
      // project/task access failures from the session authorizer.
      if (error instanceof Error && error.message.includes('Permission denied')) {
        throw new Error('Permission denied: Cannot share description images');
      }
      throw error;
    }
  }
  const documents = await findDocuments().orderBy('document_id').forUpdate().select('*');
  if (hasMissingImage(documents)) {
    throw new Error('Permission denied: Description image is no longer available');
  }
  for (const doc of documents) {
    const owner = await db.table(DESCRIPTION_SESSIONS)
      .whereRaw('document_ids @> ?::jsonb', [JSON.stringify([doc.document_id])]).first();
    if (pendingOnly && !owner) continue;
    const commentOwners = !pendingOnly ? await lockCommentImageOwners(trx, tenant, doc.document_id) : undefined;
    if ((owner && (!sessions.some(session => session.session_id === owner.session_id) ||
        owner.created_by !== user.user_id || owner.state === 'discarded' || doc.created_by !== user.user_id)) ||
        (commentOwners?.commentOwner && commentOwners.commentOwner.state !== 'attached') ||
        (commentOwners?.ticketCommentOwner && commentOwners.ticketCommentOwner.state !== 'attached') ||
        !doc.mime_type?.startsWith('image/') ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'read', identify) ||
        !await loadAuthorizedDocumentById(trx, tenant, user, doc.document_id, 'update', identify)) {
      throw new Error('Permission denied: Cannot share this description image');
    }
    if (pendingOnly && owner) {
      // The comment save promotes this row in the same transaction. Ownership
      // makes every document reader enforce the saved comment's audience.
      await db.table('comment_attachment_drafts').insert({
        tenant, entity_type: 'project_task', entity_id: entityId,
        document_id: doc.document_id, file_id: doc.file_id, created_by: user.user_id,
        state: 'draft', expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
    }
    await associateDescriptionImage(trx, tenant, user, doc.document_id, entityId, Boolean(owner), entityType);
    if (commentOwners) await releaseCommentImageOwnership(trx, tenant, user, doc.document_id, commentOwners, { entityType, entityId });
    if (owner) {
      // The saved destination now owns this image. Cancel may discard the other uploads,
      // while a later task save can associate this same durable document.
      await db.table(DESCRIPTION_SESSIONS).where({ session_id: owner.session_id }).update({
        document_ids: JSON.stringify(owner.document_ids.filter((id: string) => id !== doc.document_id)),
      });
    }
  }
}
