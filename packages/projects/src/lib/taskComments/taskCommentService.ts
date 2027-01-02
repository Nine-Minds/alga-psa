/**
 * Project task comments and reactions — the one implementation behind both
 * the web server actions (projectTaskCommentActions / ...ReactionActions) and
 * the REST API (ApiProjectTaskCommentController). Keeping a single writer here
 * means a comment added from the mobile app publishes the same events, and so
 * fires the same mention and assignee notifications, as one added on the web.
 *
 * Callers own authentication, tenant context and authorization (withTaskCommentAccess); every function takes the
 * connection, tenant and acting user explicitly. Failures are thrown as plain
 * Errors with the messages the action-layer mapper already understands.
 */

import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { associateTaskCommentDescriptionImages } from '@shared/lib/taskDescriptionUploadSession';
import { registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import type { TenantTable } from '@alga-psa/db';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { getEntityImageUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { publishCommentEvent } from '@alga-psa/db/commentEventRegistry';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTaskCommentAddedPayload, buildTaskCommentUpdatedPayload } from '@alga-psa/workflow-streams';
import { aggregateReactions, isMspPrincipalUserType, validateEmoji } from '@alga-psa/types';
import { redactTaskComment } from '@alga-psa/types';
import type { IAggregatedReaction, IProjectTaskComment, IProjectTaskCommentWithUser, IReactionsBatchResult } from '@alga-psa/types';
import type { Knex } from 'knex';
import { assertNativeTaskNote, collaborationFieldPolicy, type TaskCommentCollaboration } from './taskCommentCollaboration';
import { projectTaskAudience } from '@alga-psa/co-managed/projectTaskAudience';
import {
  CommentAudienceError,
  audienceIsInternal,
  nativeReplyAudience,
  nativeThreadAudience,
  resolveCommentAudienceForRead,
  resolveCommentAudienceReader,
  resolveTaskCommentWriteOwner,
  type CommentAudience,
} from '@alga-psa/shared/lib/commentAudience';
import { isContentAudienceVisible } from '@alga-psa/shared/lib/contentAudience';

export type TaskCommentActor = { user_id: string; user_type: 'internal' | 'client' | 'service' };

/** Present only for an active co-managed workspace (resolved by withTaskCommentAccess); absent = native path. */
export type TaskCommentCollaborationOptions = {
  collaboration?: TaskCommentCollaboration;
  /**
   * A built-in rule resolver governs the author (a seat technician), established by the project decision
   * (`withTaskCommentAccess`). Such an author must name an audience and is held to the comment audience predicates;
   * for everyone else nothing here changes and no audience statement is issued.
   */
  governed?: boolean;
};

export type CreateTaskCommentInput = {
  taskId: string;
  note: string;
  parentCommentId?: string | null;
  /**
   * Who may read the comment (`shared_it`: MSP staff and the client's technicians; `requester`: everyone admitted).
   * A seat technician must name it. Ordinary MSP callers leave it out and write the comment they always wrote.
   */
  audience?: CommentAudience | null;
};

/** A stored comment row as the database returns it. */
export type TaskCommentRow = {
  task_comment_id: string;
  task_id: string;
  thread_id: string | null;
  parent_comment_id: string | null;
  /** Null for collaborator- and contact-authored rows. */
  user_id: string | null;
  author_type: 'internal' | 'client';
  actor_reference_id?: string | null;
  author_kind?: 'user' | 'contact' | null;
  collaboration_revision?: number | null;
  note: string;
  markdown_content: string;
  created_at: string;
  updated_at?: string | null;
  edited_at?: string | null;
  deleted_at?: string | null;
  tenant: string;
};

export type TaskCommentReactionsBatch = IReactionsBatchResult;

function tenantScopedTable<T extends string>(
  conn: Knex | Knex.Transaction,
  table: T,
  tenant: string,
): TenantTable<T> {
  return tenantDb(conn, tenant).table(table);
}

const COMMENT_UPLOAD_ID = /(?:\/api\/documents\/(?:view|download)\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

async function promoteProjectTaskCommentDrafts(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string,
  commentId: string,
  actorId: string,
  note: string,
  currentCommentId?: string,
  previousNote?: string,
): Promise<void> {
  const fileIds = [...new Set(Array.from(note.matchAll(COMMENT_UPLOAD_ID), match => match[1].toLowerCase()))];
  if (!fileIds.length) return;
  const actor = await tenantScopedTable(trx, 'users', tenant).where({ user_id: actorId }).first();
  if (!actor) throw new Error('Only internal users can comment on tasks');
  await associateTaskCommentDescriptionImages(trx, tenant, actor, taskId, note, previousNote, () => resolveMeetingDocumentBrowserActor(actor, tenant));
  const rows = await tenantScopedTable(trx, 'comment_attachment_drafts', tenant)
    .where({ entity_type: 'project_task' })
    .where(builder => builder.whereIn('file_id', fileIds).orWhereIn('document_id', fileIds))
    .orderBy('draft_id').forUpdate();
  for (const row of rows) {
    const retainedOnThisComment = row.state === 'attached' && row.comment_id === currentCommentId;
    if (!retainedOnThisComment && (row.entity_id !== taskId || row.created_by !== actorId || row.state !== 'draft' || row.comment_id ||
        new Date(row.expires_at).getTime() <= Date.now())) {
      throw new Error('A pasted image draft is expired, discarded, or belongs to another task or user');
    }
    const document = await tenantScopedTable(trx, 'documents', tenant)
      .where({ document_id: row.document_id, file_id: row.file_id }).first('document_id');
    const association = await tenantScopedTable(trx, 'document_associations', tenant)
      .where({ document_id: row.document_id, entity_type: 'project_task', entity_id: taskId }).first('document_id');
    if (!document || !association) throw new Error('A pasted image draft no longer has an accessible task document');
    if (retainedOnThisComment) continue;
    await tenantScopedTable(trx, 'comment_attachment_drafts', tenant)
      .where({ draft_id: row.draft_id, entity_type: 'project_task', entity_id: taskId, created_by: actorId, state: 'draft' })
      .whereNull('comment_id').update({ state: 'attached', comment_id: commentId });
  }
}

async function loadTaskContext(
  trx: Knex | Knex.Transaction,
  tenant: string,
  taskId: string,
): Promise<{ project_id: string; task_name: string }> {
  const taskQuery = tenantScopedTable(trx, 'project_tasks', tenant);
  tenantDb(trx, tenant).tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  const task = await taskQuery
    .where('project_tasks.task_id', taskId)
    .select('project_phases.project_id', 'project_tasks.task_name')
    .first();

  if (!task) {
    throw new Error('Task not found');
  }
  return task;
}

/** True when the task exists in this tenant; the REST layer answers 404 otherwise. */
export async function taskExists(db: Knex, tenant: string, taskId: string): Promise<boolean> {
  const row = await tenantScopedTable(db, 'project_tasks', tenant)
    .where({ task_id: taskId })
    .select('task_id')
    .first();
  return Boolean(row);
}

export async function getTaskCommentById(
  db: Knex | Knex.Transaction,
  tenant: string,
  taskCommentId: string,
): Promise<TaskCommentRow | null> {
  const row = await tenantScopedTable(db, 'project_task_comments', tenant)
    .where({ task_comment_id: taskCommentId })
    .first();
  return (row as TaskCommentRow | undefined) ?? null;
}

/**
 * Insert a comment or a reply, keep the thread row current, and publish the
 * TASK_COMMENT_ADDED / PROJECT_TASK_COMMENT_CREATED events the notification
 * subscribers listen for. Returns the new comment id.
 */
export async function createTaskCommentWithDb(
  db: Knex,
  tenant: string,
  user: TaskCommentActor,
  comment: CreateTaskCommentInput,
  options: TaskCommentCollaborationOptions = {},
): Promise<string> {
  const { collaboration, governed } = options;
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const userId = user.user_id;

    // Verify user is internal
    const userRecord = await tenantScopedTable(trx, 'users', tenant)
      .where({ user_id: userId })
      .first();

    if (!userRecord || !isMspPrincipalUserType(userRecord.user_type)) {
      throw new Error('Only internal users can comment on tasks');
    }

    // Convert BlockNote to markdown
    const markdownContent = convertBlockNoteToMarkdown(comment.note);

    // Get project context for notifications and validate task before inserting thread/comment rows
    const task = await loadTaskContext(trx, tenant, comment.taskId);

    const now = new Date().toISOString();
    const parentCommentId = comment.parentCommentId || null;
    const isReply = Boolean(parentCommentId);
    let taskCommentId: string | undefined;
    let threadId: string | undefined;

    // Audience: decided by the same predicates as a ticket comment (shared/lib/commentAudience), by the author's
    // organization. Only a governed author (a seat technician) or a caller naming an audience reaches them; a seat
    // technician that names none is refused, never defaulted. Everyone else is exactly the legacy path.
    const namedAudience = comment.audience ?? null;
    const audienceDecided = Boolean(governed) || namedAudience !== null;
    if (namedAudience !== null && collaboration) throw new CommentAudienceError();
    if (governed && namedAudience === null && !isReply) throw new CommentAudienceError();
    const isInternal = namedAudience !== null ? audienceIsInternal(namedAudience) : false;
    const author = audienceDecided
      ? await resolveCommentAudienceReader(trx, tenant, { userId, userType: userRecord.user_type })
      : undefined;
    let threadAudienceColumns: { collaboration_audience?: CommentAudience } = {};

    if (isReply) {
      const parent = await tenantScopedTable(trx, 'project_task_comments', tenant)
        .select(...(collaboration ? ['*'] : ['task_comment_id', 'task_id', 'thread_id', 'deleted_at']))
        .where({ task_comment_id: parentCommentId })
        .first();

      if (!parent) {
        throw new Error('Parent task comment not found');
      }

      if (parent.task_id !== comment.taskId) {
        throw new Error('Parent task comment must belong to the same task');
      }

      if (parent.deleted_at) {
        throw new Error('Cannot reply to a deleted task comment');
      }

      // Co-managed: a native reply may only continue an organization-private thread.
      await assertNativeTaskNote(trx, tenant, parent, collaboration, { reply: true });
      if (audienceDecided) {
        // A reply inherits its thread's audience; the author must be able to read the thread they reply into.
        const thread = await tenantScopedTable(trx, 'comment_threads', tenant)
          .where({ thread_id: parent.thread_id, project_task_id: comment.taskId }).whereNull('ticket_id')
          .first('thread_id', 'collaboration_audience', 'is_internal');
        if (!thread) throw new CommentAudienceError();
        // A reply that names no audience takes its thread's.
        const replyAudience = namedAudience ?? resolveCommentAudienceForRead(thread);
        await nativeReplyAudience(trx, tenant, thread, { isInternal: audienceIsInternal(replyAudience), audience: replyAudience, author, taskId: comment.taskId });
      }

      const idsResult = await trx.raw('SELECT gen_random_uuid() AS task_comment_id');
      taskCommentId = idsResult.rows?.[0]?.task_comment_id;
      threadId = parent.thread_id;
    } else {
      const idsResult = await trx.raw('SELECT gen_random_uuid() AS task_comment_id, gen_random_uuid() AS thread_id');
      const generatedIds = idsResult.rows?.[0];
      taskCommentId = generatedIds?.task_comment_id;
      threadId = generatedIds?.thread_id;

      if (audienceDecided) {
        threadAudienceColumns = await nativeThreadAudience(trx, tenant, {
          isInternal, authorType: 'internal', audience: namedAudience, author, taskId: comment.taskId,
        });
      }
      await tenantScopedTable(trx, 'comment_threads', tenant).insert({
        tenant,
        thread_id: threadId,
        ticket_id: null,
        project_task_id: comment.taskId,
        root_comment_id: taskCommentId,
        // Native task comments are organization-private in a co-managed workspace; legacy rows stay NULL.
        ...(collaboration ? { is_internal: true, collaboration_audience: 'organization_private' } : { is_internal: isInternal, ...threadAudienceColumns }),
        reply_count: 0,
        last_activity_at: now,
        created_at: now,
        created_by: userId,
      });
    }

    if (!taskCommentId || !threadId) {
      throw new Error('Database UUID generation did not return task comment/thread identifiers.');
    }

    await promoteProjectTaskCommentDrafts(trx, tenant, comment.taskId, taskCommentId, userId, comment.note);

    // Insert comment (convert camelCase to snake_case for DB)
    const [newComment] = await tenantScopedTable(trx, 'project_task_comments', tenant)
      .insert({
        task_comment_id: taskCommentId,
        task_id: comment.taskId,
        thread_id: threadId,
        parent_comment_id: parentCommentId,
        user_id: userId,
        tenant,
        author_type: 'internal',
        note: comment.note,
        markdown_content: markdownContent,
        ...(collaboration ? { collaboration_revision: 1 } : {}),
        created_at: now
      })
      .returning('*');

    if (isReply) {
      await tenantScopedTable(trx, 'comment_threads', tenant)
        .where({ thread_id: threadId })
        .update({
          reply_count: trx.raw('reply_count + 1'),
          last_activity_at: now,
        });
    }

    // Publish event (mention extraction happens in event handler)
    await publishCommentEvent(trx, 'project-task', {
      tenantId: tenant,
      taskId: comment.taskId,
      commentId: newComment.task_comment_id,
      userId,
      eventType: 'TASK_COMMENT_ADDED',
    }, async () => registerAfterCommit(trx, async () => {
      await publishWorkflowEvent({
        eventType: 'TASK_COMMENT_ADDED',
        payload: buildTaskCommentAddedPayload({
          taskId: comment.taskId,
          projectId: task.project_id,
          createdByUserId: userId,
          taskCommentId: newComment.task_comment_id,
          threadId,
          parentCommentId,
          isReply,
          taskName: task.task_name,
          commentContent: comment.note,  // BlockNote JSON with embedded mentions
        }),
        ctx: {
          tenantId: tenant,
          actor: { actorType: 'USER', actorUserId: userId },
        },
      });

      await publishEvent({
        eventType: 'PROJECT_TASK_COMMENT_CREATED',
        payload: {
          tenantId: tenant,
          taskId: comment.taskId,
          projectId: task.project_id,
          userId,
          taskCommentId: newComment.task_comment_id,
          taskName: task.task_name,
          commentContent: comment.note,
          isUpdate: false
        }
      });
    }, 'TASK_COMMENT_ADDED'));

    return newComment.task_comment_id;
  });
}

/** Every comment on a task, oldest first, with the author joined and avatars resolved. */
export async function listTaskCommentsWithDb(
  db: Knex,
  tenant: string,
  taskId: string,
  options: TaskCommentCollaborationOptions & { viewerUserId?: string; viewerUserType?: string } = {},
): Promise<IProjectTaskCommentWithUser[]> {
  const { collaboration } = options;
  const commentsQuery = tenantScopedTable(db, 'project_task_comments', tenant);
  tenantDb(db, tenant).tenantJoin(commentsQuery, 'users', 'project_task_comments.user_id', 'users.user_id', { type: 'left' });
  const comments = await commentsQuery
    .where({ 'project_task_comments.task_id': taskId })
    .select(
      'project_task_comments.*',
      'users.first_name',
      'users.last_name',
      'users.email'
    )
    .orderBy('project_task_comments.created_at', 'asc') as any[];

  // Co-managed: audience comes from the thread; the thread rows are fetched once for the task.
  const threadAudience = new Map<string, ReturnType<typeof projectTaskAudience>>();
  if (collaboration) {
    const threads = await tenantScopedTable(db, 'comment_threads', tenant)
      .where({ project_task_id: taskId }).whereNull('ticket_id')
      .select('thread_id', 'collaboration_audience', 'is_internal') as any[];
    for (const thread of threads) threadAudience.set(thread.thread_id, projectTaskAudience(thread));
  }
  const rootDeleted = new Set<string>(comments.filter((c: any) => !c.parent_comment_id && c.deleted_at).map((c: any) => c.thread_id));

  // A governed reader (a seat technician) reads a thread only when its audience is visible to their organization,
  // by the same predicate every other reader uses. Nobody else pays for it: `governed` comes from the project decision.
  const audienceOf = new Map<string, CommentAudience>();
  if (options.governed && !collaboration) {
    const reader = await resolveCommentAudienceReader(db, tenant, { userId: options.viewerUserId ?? '', userType: options.viewerUserType ?? 'internal' });
    const owner = await resolveTaskCommentWriteOwner(db, tenant, taskId);
    const threads = await tenantScopedTable(db, 'comment_threads', tenant)
      .where({ project_task_id: taskId }).whereNull('ticket_id')
      .select('thread_id', 'collaboration_audience', 'is_internal') as any[];
    for (const thread of threads) {
      const audience = resolveCommentAudienceForRead(thread);
      if (isContentAudienceVisible(audience, owner, reader)) audienceOf.set(thread.thread_id, audience);
    }
    for (let i = comments.length - 1; i >= 0; i--) {
      if (!audienceOf.has(comments[i].thread_id)) comments.splice(i, 1);
    }
  }

  // Get avatar URLs for all users
  const userIds: string[] = [
    ...new Set(
      comments
        .map((c: any) => c.user_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ];
  const avatarUrls = tenant ? await getEntityImageUrlsBatch('user', userIds, tenant) : new Map<string, string | null>();

  // Map snake_case to camelCase
  const mapped = comments.map((comment: any): IProjectTaskCommentWithUser => {
    const base: IProjectTaskCommentWithUser = {
      taskCommentId: comment.task_comment_id,
      taskId: comment.task_id,
      threadId: comment.thread_id,
      parentCommentId: comment.parent_comment_id,
      userId: comment.user_id,
      authorType: comment.author_type,
      note: comment.note,
      markdownContent: comment.markdown_content,
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
      editedAt: comment.edited_at,
      deletedAt: comment.deleted_at,
      tenant: comment.tenant,
      firstName: comment.first_name,
      lastName: comment.last_name,
      email: comment.email,
      avatarUrl: avatarUrls.get(comment.user_id) || null,
    };
    if (!collaboration) return audienceOf.size > 0 ? { ...base, audience: audienceOf.get(comment.thread_id) } : base;

    // A missing author kind is a row written before contact authorship existed: a user.
    const authorKind: 'user' | 'contact' = comment.author_kind === 'contact' ? 'contact' : 'user';
    const audience = threadAudience.get(comment.thread_id) ?? 'organization_private';
    const deleted = Boolean(comment.deleted_at);
    const qualified = Boolean(comment.actor_reference_id) || authorKind === 'contact';
    const ownNote = !qualified && audience === 'organization_private' && !deleted && comment.user_id === options.viewerUserId;
    const labelled: IProjectTaskCommentWithUser = {
      ...base,
      // Qualified authors have no local login: their saved label stands in for the joined user.
      ...(qualified ? { firstName: comment.actor_display_name ?? '', lastName: '', email: '' } : {}),
      organizationName: comment.actor_organization_name ?? undefined,
      authorKind,
      actorReferenceId: comment.actor_reference_id ?? null,
      contactId: comment.contact_id ?? null,
      audience,
      collaborationRevision: comment.collaboration_revision ?? 1,
      // A tombstone keeps its place but never its text.
      ...(deleted ? { note: '[deleted]', markdownContent: '[deleted]' } : {}),
      canEdit: ownNote,
      canReply: !deleted && audience === 'organization_private' && !rootDeleted.has(comment.thread_id) && !qualified,
      canReact: !deleted && audience === 'organization_private' && !qualified,
    };
    return redactTaskComment(labelled, collaborationFieldPolicy(collaboration, taskId));
  });
  return mapped;
}

/** Replace the note, stamp edited_at, and publish the update events (new mentions are notified downstream). */
export async function updateTaskCommentWithDb(
  db: Knex,
  tenant: string,
  user: TaskCommentActor,
  taskCommentId: string,
  updates: Partial<Pick<IProjectTaskComment, 'note'>>,
  options: TaskCommentCollaborationOptions & { expectedRevision?: number } = {},
): Promise<void> {
  const userId = user.user_id;
  const { collaboration } = options;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const existingComment = await tenantScopedTable(trx, 'project_task_comments', tenant)
      .where({ task_comment_id: taskCommentId })
      .first();

    if (!existingComment) {
      throw new Error('Comment not found');
    }

    // Authorization (ownership, project access) is enforced by withTaskCommentAccess before this runs.
    await assertNativeTaskNote(trx, tenant, existingComment, collaboration, { ownUserId: userId, expectedRevision: options.expectedRevision });

    // Convert updated note to markdown
    const markdownContent = convertBlockNoteToMarkdown(updates.note);

    await tenantScopedTable(trx, 'project_task_comments', tenant)
      .where({ task_comment_id: taskCommentId })
      .update({
        note: updates.note,
        markdown_content: markdownContent,
        ...(collaboration ? { collaboration_revision: (existingComment.collaboration_revision ?? 1) + 1 } : {}),
        edited_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });

    if (typeof updates.note === 'string') {
      await promoteProjectTaskCommentDrafts(trx, tenant, existingComment.task_id, taskCommentId, userId, updates.note, taskCommentId, existingComment.note);
    }

    // Get task and project context for notifications
    const task = await loadTaskContext(trx, tenant, existingComment.task_id);

    // Publish event for smart mention notifications
    // Event handler will compare old vs new mentions and only notify NEW ones
    await publishCommentEvent(trx, 'project-task', {
      tenantId: tenant,
      taskId: existingComment.task_id,
      commentId: taskCommentId,
      userId,
      eventType: 'TASK_COMMENT_UPDATED',
    }, async () => registerAfterCommit(trx, async () => {
      await publishWorkflowEvent({
        eventType: 'TASK_COMMENT_UPDATED',
        payload: buildTaskCommentUpdatedPayload({
          taskId: existingComment.task_id,
          projectId: task.project_id,
          updatedByUserId: userId,
          taskCommentId,
          taskName: task.task_name,
          oldCommentContent: existingComment.note,  // Old BlockNote JSON
          newCommentContent: updates.note ?? existingComment.note,          // New BlockNote JSON
        }),
        ctx: {
          tenantId: tenant,
          actor: { actorType: 'USER', actorUserId: userId },
        },
      });

      await publishEvent({
        eventType: 'PROJECT_TASK_COMMENT_UPDATED',
        payload: {
          tenantId: tenant,
          taskId: existingComment.task_id,
          projectId: task.project_id,
          userId,
          taskCommentId: taskCommentId,
          taskName: task.task_name,
          oldCommentContent: existingComment.note,
          newCommentContent: updates.note,
          isUpdate: true
        }
      });
    }, 'TASK_COMMENT_UPDATED'));
  });
}

/**
 * Remove a comment. One that still has replies is soft-deleted so the thread
 * keeps its shape; a leaf is hard-deleted along with its reactions and thread
 * bookkeeping. Publishes PROJECT_TASK_COMMENT_DELETED either way.
 */
export async function deleteTaskCommentWithDb(
  db: Knex,
  tenant: string,
  user: TaskCommentActor,
  taskCommentId: string,
  options: TaskCommentCollaborationOptions & { expectedRevision?: number } = {},
): Promise<void> {
  const userId = user.user_id;
  const { collaboration } = options;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const existingComment = await tenantScopedTable(trx, 'project_task_comments', tenant)
      .where({ task_comment_id: taskCommentId })
      .first();

    if (!existingComment) {
      throw new Error('Comment not found');
    }

    // Authorization (ownership, project access) is enforced by withTaskCommentAccess before this runs.
    await assertNativeTaskNote(trx, tenant, existingComment, collaboration, { ownUserId: userId, expectedRevision: options.expectedRevision });

    const task = await loadTaskContext(trx, tenant, existingComment.task_id);

    // Read before the thread row can go: consumers cannot look its audience up afterwards.
    const thread = await tenantScopedTable(trx, 'comment_threads', tenant)
      .where({ thread_id: existingComment.thread_id })
      .first('collaboration_audience', 'is_internal');
    registerAfterCommit(trx, () => publishEvent({
      eventType: 'PROJECT_TASK_COMMENT_DELETED',
      payload: {
        tenantId: tenant,
        taskId: existingComment.task_id,
        projectId: task.project_id,
        userId,
        taskCommentId,
        threadId: existingComment.thread_id,
        parentCommentId: existingComment.parent_comment_id,
        collaborationAudience: projectTaskAudience(thread ?? {}),
        taskName: task.task_name,
        timestamp: new Date().toISOString(),
      }
    }), 'PROJECT_TASK_COMMENT_DELETED');

    // If the comment still has replies, soft-delete it so the thread structure survives
    const child = await tenantScopedTable(trx, 'project_task_comments', tenant)
      .select('task_comment_id')
      .where({ parent_comment_id: taskCommentId })
      .first();

    // Co-managed: every delete is a tombstone, so the revision history and the audience's replies stay intact.
    if (child || collaboration) {
      const now = new Date().toISOString();
      await tenantScopedTable(trx, 'project_task_comments', tenant)
        .where({ task_comment_id: taskCommentId })
        .update({
          note: '[deleted]',
          markdown_content: '[deleted]',
          deleted_at: now,
          updated_at: now,
          ...(collaboration ? { collaboration_revision: (existingComment.collaboration_revision ?? 1) + 1 } : {}),
        });
      return;
    }

    // Delete reactions before hard-deleting the comment (CitusDB doesn't support ON DELETE CASCADE)
    await tenantScopedTable(trx, 'project_task_comment_reactions', tenant)
      .where({ task_comment_id: taskCommentId })
      .del();

    await tenantScopedTable(trx, 'project_task_comments', tenant)
      .where({ task_comment_id: taskCommentId })
      .del();

    if (existingComment.parent_comment_id) {
      await tenantScopedTable(trx, 'comment_threads', tenant)
        .where({ thread_id: existingComment.thread_id })
        .update({
          reply_count: trx.raw('GREATEST(reply_count - 1, 0)'),
        });
    } else {
      await tenantScopedTable(trx, 'comment_threads', tenant)
        .where({ thread_id: existingComment.thread_id })
        .del();
    }
  });
}

export async function countTaskCommentsWithDb(db: Knex, tenant: string, taskId: string): Promise<number> {
  const result = await tenantScopedTable(db, 'project_task_comments', tenant)
    .where({ task_id: taskId })
    .count('* as count')
    .first();

  return parseInt(result?.count as string) || 0;
}

export async function countTaskCommentsBatchWithDb(db: Knex, tenant: string, taskIds: string[]): Promise<Record<string, number>> {
  if (taskIds.length === 0) return {};

  const results = await tenantScopedTable(db, 'project_task_comments', tenant)
    .whereIn('task_id', taskIds)
    .groupBy('task_id')
    .select('task_id')
    .count('* as count');

  const counts: Record<string, number> = {};
  for (const row of results) {
    counts[row.task_id as string] = parseInt(row.count as string) || 0;
  }
  return counts;
}

/**
 * Toggle a reaction on a project task comment.
 * If the user already reacted with this emoji, removes it. Otherwise, adds it.
 */
export async function toggleTaskCommentReactionWithDb(
  db: Knex,
  tenant: string,
  userId: string,
  taskCommentId: string,
  emoji: string,
  options: TaskCommentCollaborationOptions = {},
): Promise<{ added: boolean }> {
  validateEmoji(emoji);

  return withTransaction(db, async (trx) => {
    if (options.collaboration) {
      // Reactions live inside the audience: only a live organization-private note can be reacted to natively.
      const target = await getTaskCommentById(trx, tenant, taskCommentId);
      if (!target) throw new Error('Comment not found');
      await assertNativeTaskNote(trx, tenant, target, options.collaboration, { reply: true });
    }
    const existing = await tenantScopedTable(trx, 'project_task_comment_reactions', tenant)
      .where({ task_comment_id: taskCommentId, user_id: userId, emoji })
      .first();

    if (existing) {
      await tenantScopedTable(trx, 'project_task_comment_reactions', tenant)
        .where({ reaction_id: existing.reaction_id })
        .del();
      return { added: false };
    }

    await tenantScopedTable(trx, 'project_task_comment_reactions', tenant)
      .insert({ tenant, task_comment_id: taskCommentId, user_id: userId, emoji });

    return { added: true };
  });
}

type TaskCommentReactionRow = {
  task_comment_id: string;
  emoji: string;
  user_id: string;
};

type ReactionUserRow = {
  user_id: string;
  first_name?: string | null;
  last_name?: string | null;
};

/**
 * Get aggregated reactions for multiple task comments in a single query.
 * Also returns display names for all reacting users.
 */
export async function getTaskCommentsReactionsBatchWithDb(
  db: Knex,
  tenant: string,
  currentUserId: string,
  taskCommentIds: string[],
): Promise<TaskCommentReactionsBatch> {
  if (taskCommentIds.length === 0) return { reactions: {}, userNames: {} };

  const rows = await tenantScopedTable(db, 'project_task_comment_reactions', tenant)
    .whereIn('task_comment_id', taskCommentIds)
    .select('task_comment_id', 'emoji', 'user_id')
    .orderBy('created_at', 'asc') as TaskCommentReactionRow[];

  const reactions: Record<string, IAggregatedReaction[]> = aggregateReactions(rows, 'task_comment_id', currentUserId);

  // Collect unique user IDs and fetch display names
  const allUserIds = [...new Set(rows.map(r => r.user_id))];
  const userNames: Record<string, string> = {};
  if (allUserIds.length > 0) {
    const users = await tenantScopedTable(db, 'users', tenant)
      .whereIn('user_id', allUserIds)
      .select('user_id', 'first_name', 'last_name') as ReactionUserRow[];
    for (const u of users) {
      userNames[u.user_id] = `${u.first_name || ''} ${u.last_name || ''}`.trim() || 'Unknown';
    }
  }

  return { reactions, userNames };
}
