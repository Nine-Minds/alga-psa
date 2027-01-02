// @ts-nocheck
// TODO: Comment model method signature changes
'use server'
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import { attachThreadAudiencesOnSeatTicket } from './commentAudienceRead';
import { assertNativeEditKeepsAudience, resolveCommentWriteAuthor } from '@alga-psa/shared/lib/commentAudience';
import { persistCommentPublication, scheduledCommentPublicationColumns } from '@alga-psa/shared/lib/ticketCommentAttachments';

import { withdrawCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import Comment from '../../models/comment';
import { IComment } from '@alga-psa/types';
import { createTenantKnex, tenantDb, registerAfterCommit } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { publishCommentEvent } from '@alga-psa/db/commentEventRegistry';
import { publishEvent, publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTicketCommentAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { maybeReopenBundleMasterFromChildReply } from '@alga-psa/tickets/actions/ticketBundleUtils';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { buildTicketCommunicationWorkflowEvents, publishTicketCommunicationWorkflowEvent } from '../../lib/workflowTicketCommunicationEvents';
import { applyCommentResponseState, resolveCommentAuthor } from '@alga-psa/shared/lib/tickets/responseState';
import { publishTicketUpdate } from '../../lib/liveUpdates';
import { lockPortalCommentForMutation, PortalCommentRefusedError } from '../../lib/portalCommentMutationGate';
import { resolveCommentMergeTokens } from '../../lib/cannedResponses/commentMerge';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import {
  prepareCommentEmailRecipients,
  type CommentEmailRecipientsInput,
} from '@shared/lib/tickets/commentEmailRecipients';
import { authorizeTicketRecordAccess, authorizeTicketRecordAccessConcealed } from '../../lib/ticketRecordAuthorization';
import { isResolverGovernedUser } from '@alga-psa/authorization/recordCreateAuthorization';
import { attachCommentTimeEntries } from '../../lib/commentTimeEntryLinks';
import { projectCommentsForPrincipal, type CommentThreadVisibility } from '../../lib/commentVisibility';
import { ticketActionErrorFrom, type TicketActionError } from '../ticketActionErrors';
import { assertMentionsReadable, isConversationUuid } from '@alga-psa/conversations/server';
import { resolveNamedCommentMutationTarget } from '../../lib/conversations/namedCommentMutationTarget';
import { deleteConversationMessageFileRows, removeDeletedConversationFiles } from '@alga-psa/conversations/files';
import { scheduleJobAt as scheduleBackgroundJobAt, cancelScheduledJob } from '@alga-psa/core';

const SCHEDULED_COMMENT_JOB = 'publish-scheduled-comment';

function normalizeScheduledPublication(comment: Omit<IComment, 'tenant'>): void {
  if (!comment.scheduled_publish_at) return;
  const publishAt = new Date(comment.scheduled_publish_at);
  if (Number.isNaN(publishAt.getTime()) || publishAt.getTime() <= Date.now()) {
    throw new Error('Scheduled publication time must be a valid future instant');
  }
  if (comment.is_internal || comment.author_type !== 'internal' || comment.is_system_generated) {
    throw new Error('Only internal MSP users may schedule client-visible comments');
  }
  if (!comment.scheduled_publish_tz || comment.scheduled_publish_tz.length > 64) {
    throw new Error('A valid IANA time zone is required for scheduled comments');
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: comment.scheduled_publish_tz });
  } catch {
    throw new Error('A valid IANA time zone is required for scheduled comments');
  }
  comment.scheduled_publish_at = publishAt.toISOString();
  comment.publish_state = 'scheduled';
}

function formatLiveUpdateDisplayName(user: any): string {
  return `${user?.first_name || ''} ${user?.last_name || ''}`.trim() || user?.username || 'Unknown User';
}

function tenantScopedTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

/**
 * Fail-closed same-client guard for client principals: resolves the user's client
 * (user.clientId, else users -> contacts.client_id) and requires the ticket to belong
 * to it. Independent of board visibility, so it holds even when the kernel's client
 * branch applies no record rule (see card 36dd23da for finer narrowing).
 */
async function assertClientOwnsTicket(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  ticketId: string
): Promise<void> {
  let clientId = user.clientId || user.client_id || null;
  if (!clientId) {
    const clientRow = await tenantDb(trx, tenant)
      .tenantJoin(
        tenantScopedTable(trx, 'users as u', tenant),
        'contacts as c',
        'u.contact_id',
        'c.contact_name_id',
        { type: 'left' }
      )
      .select('c.client_id')
      .where({ 'u.user_id': user.user_id })
      .first();
    clientId = clientRow?.client_id ?? null;
  }

  if (!clientId) {
    throw new Error('Client user is not associated with a client');
  }

  const ticket = await tenantScopedTable(trx, 'tickets', tenant)
    .select('client_id')
    .where({ ticket_id: ticketId })
    .first();

  if (!ticket || ticket.client_id !== clientId) {
    throw new Error('Client user cannot access this ticket');
  }
}

// LEVERAGE: pattern ticket-comment-record-authz — all-principal concealed 'update' authorization of the parent
// ticket is repeated in createComment, assertMayChangeComment and toggleCommentReaction.
async function assertCanCreateComment(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  comment: Omit<IComment, 'tenant'>
): Promise<void> {
  // Fail closed for every principal: a comment with no parent ticket cannot be record-authorized.
  if (!comment.ticket_id) {
    throw new Error('ticket_id is required to create a comment');
  }

  // Record-level authorization (bundle/relationship narrowing for MSP principals; contact / board /
  // billing-profile narrowing for clients), the same gate every other comment mutation uses. A missing
  // and an invisible ticket produce the identical denial, and it runs before any lookup that could probe
  // records the caller cannot see (e.g. the parent thread below) and before any write.
  await authorizeTicketRecordAccessConcealed({ trx, tenant, user, ticketId: comment.ticket_id, action: 'update', conceal: 'all' });

  if (!isClientUserType(user?.user_type)) {
    return;
  }

  if (comment.is_internal) {
    throw new Error('Client users cannot create internal comments');
  }

  if (comment.user_id && user.user_id && comment.user_id !== user.user_id) {
    throw new Error('Client users can only create their own comments');
  }

  // Comment.insert re-roots a client reply aimed at an internal thread into a
  // fresh public thread (D1, for inbound email whose headers resolve to an
  // internal thread). A portal user never sees internal threads, so an explicit
  // parent_comment_id pointing at one is rejected here instead.
  if (comment.parent_comment_id) {
    const parentThread = await tenantDb(trx, tenant)
      .tenantJoin(
        tenantScopedTable(trx, 'comments as parent', tenant),
        'comment_threads as thread',
        'parent.thread_id',
        'thread.thread_id'
      )
      .select('thread.is_internal as thread_is_internal', 'thread.conversation_id as thread_conversation_id')
      .where('parent.comment_id', comment.parent_comment_id)
      .first();
    // A named conversation's thread is refused as if the parent did not exist.
    if (parentThread?.thread_conversation_id) {
      throw new Error('Parent comment not found');
    }
    if (parentThread?.thread_is_internal) {
      throw new Error('Reply visibility must match the thread root visibility');
    }
  }
}

// Every failure on the read actions (missing ticket/comment, record-scope denial,
// missing ticket:read, hidden comment) collapses to this one error so a caller
// cannot use the response as an existence oracle.
function commentReadNotFound(): Error {
  return new Error('Ticket not found');
}

async function loadThreadVisibility(
  trx: Knex.Transaction,
  tenant: string,
  comments: IComment[],
): Promise<Map<string, CommentThreadVisibility>> {
  const threadIds = [...new Set(comments.map((c) => c.thread_id).filter(Boolean))] as string[];
  if (threadIds.length === 0) return new Map();
  const rows = await tenantScopedTable<{ thread_id: string; is_internal: boolean }>(trx, 'comment_threads', tenant)
    .select('thread_id', 'is_internal')
    .whereIn('thread_id', threadIds);
  return new Map(rows.map((r) => [r.thread_id, { is_internal: r.is_internal }]));
}

/** Internal readers are filtered by comment audience in the read itself; client readers keep their projection. */
const internalReader = <U extends { user_id: string; user_type?: string }>(user: U): U | undefined =>
  user.user_type === 'internal' ? user : undefined;

async function authorizeCommentRead(user: any, trx: Knex.Transaction, tenant: string, ticketId: string): Promise<void> {
  // The kernel's rbacEvaluator is a stub, so ticket:read is checked here for everyone.
  if (!(await hasPermission(user, 'ticket', 'read'))) {
    throw commentReadNotFound();
  }
  try {
    if (!isMspPrincipalUserType(user?.user_type)) {
      await assertClientOwnsTicket(trx, tenant, user, ticketId);
    }
    await authorizeTicketRecordAccess({ trx, tenant: tenant!, user, ticketId, action: 'read' });
  } catch {
    throw commentReadNotFound();
  }
}

export const findCommentsByTicketId = withAuth(async (user, { tenant }, ticketId: string): Promise<IComment[] | TicketActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      await authorizeCommentRead(user, trx, tenant!, ticketId);
      const readComments = await Comment.getAllbyTicketId(trx, tenant!, ticketId, internalReader(user));
      const comments = user.user_type === 'internal'
        ? await attachThreadAudiencesOnSeatTicket(trx, tenant!, ticketId, readComments)
        : readComments;
      const threads = isMspPrincipalUserType(user.user_type)
        ? undefined
        : await loadThreadVisibility(trx, tenant!, comments);
      return projectCommentsForPrincipal(
        user, await attachCommentTimeEntries(trx, tenant!, user, ticketId, comments), threads);
    });
  } catch (error) {
    console.error(error);
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const findCommentById = withAuth(async (user, { tenant }, commentId: string): Promise<IComment | TicketActionError | null> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const comment = await Comment.get(trx, tenant!, commentId, internalReader(user));
      if (!comment?.ticket_id) {
        throw commentReadNotFound();
      }
      await authorizeCommentRead(user, trx, tenant!, comment.ticket_id);
      const threads = isMspPrincipalUserType(user.user_type)
        ? undefined
        : await loadThreadVisibility(trx, tenant!, [comment]);
      const [projected] = projectCommentsForPrincipal(
        user, await attachCommentTimeEntries(trx, tenant!, user, comment.ticket_id, [comment]), threads);
      if (!projected) {
        throw commentReadNotFound();
      }
      return projected;
    });
  } catch (error) {
    console.error(error);
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const createComment = withAuth(async (
  user,
  { tenant },
  comment: Omit<IComment, 'tenant'>,
  emailRecipients?: CommentEmailRecipientsInput | null,
): Promise<string | TicketActionError> => {
  try {
    if (!await hasPermission(user, 'ticket', 'update')) throw new Error('Permission denied: Cannot add comment');
    comment.user_id = user.user_id;
    console.log(`[createComment] Starting with comment:`, {
      note_length: comment.note ? comment.note.length : 0,
      is_internal: comment.is_internal,
      is_resolution: comment.is_resolution,
      user_id: comment.user_id
    });

    // Resolve author_type through the shared rules (same as the REST API path)
    if (comment.user_id) {
      const { knex: db } = await createTenantKnex();
      const author = await withTransaction(db, async (trx: Knex.Transaction) => {
        return await resolveCommentAuthor(trx, tenant!, comment.user_id);
      });
      comment.author_type = author.authorType;
    } else {
      comment.author_type = 'unknown';
    }

    // Only allow internal comments from MSP (internal) users
    if (comment.is_internal && comment.author_type !== 'internal') {
      throw new Error('Only MSP users can create internal comments');
    }
    if (comment.scheduled_publish_at && user?.user_type !== 'internal') {
      throw new Error('Only internal MSP users may schedule client-visible comments');
    }
    normalizeScheduledPublication(comment);

    // Canned responses: the picker resolves merge fields as it inserts, so the agent sees final text. This
    // pass catches tokens that remain (hand-typed, or pasted from another response). Same pure resolver, same
    // context loader. Unknown tokens are left as written; known tokens with no value become ''. Only MSP
    // authors: a client-portal comment is never rewritten.
    if (comment.note && comment.ticket_id && comment.author_type === 'internal') {
      const { knex: mergeDb } = await createTenantKnex();
      const noteToResolve = comment.note;
      comment.note = await withTransaction(mergeDb, (trx: Knex.Transaction) =>
        resolveCommentMergeTokens(trx, tenant!, comment.ticket_id, user.user_id, comment.author_type, noteToResolve)
      );
    }

    // Convert BlockNote JSON to Markdown if note exists
    if (comment.note) {
      console.log(`[createComment] Converting note to markdown for new comment`);
      
      try {
        comment.markdown_content = await convertBlockNoteToMarkdown(comment.note);
        
        if (!comment.markdown_content || comment.markdown_content.trim() === '') {
          console.warn(`[createComment] Markdown conversion returned empty result, using fallback`);
          comment.markdown_content = "[Fallback markdown content]";
        }
        
        console.log(`[createComment] Markdown conversion successful:`, {
          length: comment.markdown_content.length
        });
      } catch (conversionError) {
        console.error(`[createComment] Error during markdown conversion:`, conversionError);
        comment.markdown_content = "[Error during content conversion]";
      }
    } else {
      comment.markdown_content = "[No content]";
    }
    
    // Create a copy of the comment object to ensure markdown_content is included
    const commentToInsert = {
      ...comment,
      markdown_content: comment.markdown_content || "[No markdown content]",
      // Stored with the insert so the publishing job can report this write's origin.
      ...(comment.publish_state === 'scheduled' ? scheduledCommentPublicationColumns() : {}),
    };
    
    console.log(`[createComment] Final comment object for insertion:`, {
      ...commentToInsert,
      note: commentToInsert.note ? `${commentToInsert.note.substring(0, 50)}...` : undefined,
      markdown_content_length: commentToInsert.markdown_content ? commentToInsert.markdown_content.length : 0
    });

    // Use the Comment model to insert the comment
    const { knex: db } = await createTenantKnex();
    const commentTenant = tenant;
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      await assertCanCreateComment(trx, commentTenant!, user, commentToInsert);

      // A reply inherits its thread's visibility (Comment.insert enforces it),
      // so resolve the effective visibility before validating one-off Cc/Bcc.
      let effectiveIsInternal = Boolean(commentToInsert.is_internal);
      let labelledAudience: string | null = null;
      if (commentToInsert.parent_comment_id) {
        const parentThread = await tenantDb(trx, commentTenant!)
          .tenantJoin(
            tenantScopedTable(trx, 'comments as parent', commentTenant!),
            'comment_threads as thread',
            'parent.thread_id',
            'thread.thread_id'
          )
          .select(
            'thread.is_internal as thread_is_internal',
            'thread.collaboration_audience as thread_audience',
            'thread.conversation_id as thread_conversation_id'
          )
          .where('parent.comment_id', commentToInsert.parent_comment_id)
          .first();
        if (parentThread?.thread_conversation_id) {
          throw new Error('Parent comment not found');
        }
        if (parentThread) {
          effectiveIsInternal = Boolean(parentThread.thread_is_internal);
          // Replies inherit a labelled thread's audience; Comment.insert asserts it against the parent.
          labelledAudience = parentThread.thread_audience ?? null;
        }
      }

      const resolvedEmailRecipients = await prepareCommentEmailRecipients(trx, commentTenant!, {
        cc: emailRecipients?.cc,
        bcc: emailRecipients?.bcc,
        isInternal: effectiveIsInternal,
      });
      if (resolvedEmailRecipients) {
        commentToInsert.metadata = {
          ...(commentToInsert.metadata ?? {}),
          email_recipients: resolvedEmailRecipients,
        };
      }

      // A seat technician reaches this action from the ticket screen: decide the write for their
      // organization so Private and the legacy internal note are refused (COMMENT_AUDIENCE_INVALID).
      const audienceAuthor = await resolveCommentWriteAuthor(trx, commentTenant!, user);
      const insertedComment = await Comment.insertRecord(trx, commentTenant!, commentToInsert, undefined, audienceAuthor);
      const commentId = insertedComment.comment_id!;
      console.log(`[createComment] Comment inserted with ID:`, commentId);

      // A named audience on a root comment is only stored for co-managed workspaces. Read back what
      // was actually applied so the payload never advertises an audience the thread does not have.
      // (Native callers name no audience, so this costs them nothing.)
      if (!commentToInsert.parent_comment_id && commentToInsert.collaboration_audience) {
        const applied = await tenantDb(trx, commentTenant!).table('comments as c')
          .join('comment_threads as t', function () { this.on('t.tenant', 'c.tenant').andOn('t.thread_id', 'c.thread_id'); })
          .where('c.comment_id', commentId)
          .first('t.collaboration_audience as audience');
        labelledAudience = applied?.audience ?? null;
      }

      // Log the stored values returned by the insert.
      if (insertedComment) {
        console.log(`[createComment] Verification - inserted comment:`, {
          comment_id: insertedComment.comment_id,
          has_markdown: !!insertedComment.markdown_content,
          markdown_length: insertedComment.markdown_content ? insertedComment.markdown_content.length : 0
        });
      }

      // A scheduled public comment is not a client reply until publication.
      // Reopening a bundle master here would make its deferred visibility
      // observable through ticket state before the scheduled instant.
      // Run before applyCommentResponseState so a freshly reopened sync_updates
      // master receives awaiting_internal.
      const isScheduled = comment.publish_state === 'scheduled';
      if (!isScheduled && !comment.is_internal && comment.ticket_id && commentTenant) {
        await maybeReopenBundleMasterFromChildReply(trx, commentTenant, comment.ticket_id, comment.user_id ?? null);
      }

      // Update ticket response state based on comment (F005-F008)
      if (!isScheduled && comment.ticket_id && commentTenant) {
        const { previousState, newState } = await applyCommentResponseState(trx, {
          tenant: commentTenant,
          ticketId: comment.ticket_id,
          authorType: comment.author_type as 'internal' | 'client' | 'unknown',
          isInternal: comment.is_internal || false,
          userId: comment.user_id || null,
        });
        console.log(`[createComment] Response state updated: ${previousState} -> ${newState}`);
      }

      // Get user details for event
      if (comment.user_id && commentTenant && !isScheduled) {
        const user = await tenantScopedTable(trx, 'users', commentTenant)
          .select('first_name', 'last_name', 'user_type', 'contact_id')
          .where({ user_id: comment.user_id })
          .first();

        const authorName = user ? `${user.first_name} ${user.last_name}` : 'Unknown User';

        // Publish TICKET_COMMENT_ADDED event for mention notifications
        // Persist notification intent with the comment; failed intent writes must roll back.
        try {
          const eventComment = insertedComment;
          await publishCommentEvent(trx, 'ticket', {
            tenantId: commentTenant,
            ticketId: comment.ticket_id!,
            commentId,
            userId: comment.user_id,
            eventType: 'TICKET_COMMENT_ADDED',
          }, async () => {
            await persistCommentPublication(trx, {
              eventType: 'TICKET_COMMENT_ADDED',
              payload: buildTicketCommentAddedPayload({
                tenantId: commentTenant,
                occurredAt: new Date().toISOString(),
                ticketId: comment.ticket_id!,
                commentId,
                userId: comment.user_id,
                thread_id: eventComment?.thread_id,
                parent_comment_id: eventComment?.parent_comment_id ?? null,
                is_reply: Boolean(eventComment?.parent_comment_id),
                comment: {
                  content: comment.note!,
                  author: authorName,
                  isInternal: comment.is_internal || false,
                  authorType: comment.author_type, // F039: Include author_type in event payload
                  thread_id: eventComment?.thread_id,
                  parent_comment_id: eventComment?.parent_comment_id ?? null,
                  is_reply: Boolean(eventComment?.parent_comment_id)
                },
                ...(labelledAudience
                  ? { collaboration_audience: labelledAudience as 'requester' | 'shared_it' | 'organization_private' }
                  : {}),
              })
            }, publishStoredWorkflowEvent);
          });
          console.log(`[createComment] Persisted TICKET_COMMENT_ADDED intent for comment:`, commentId);
        } catch (eventError) {
          console.error(`[createComment] Failed to publish TICKET_COMMENT_ADDED event:`, eventError);
          throw eventError; // A comment must not commit without its publication intent.
        }

        // Publish workflow v2 domain ticket message events (additive; no impact on legacy comment events).
        try {
          const createdAt = insertedComment?.created_at ?? undefined;
          const visibility = comment.is_internal ? 'internal' : 'public';

          // internal | service are both 'user' authors (a service user is never a contact author).
          const isInternalUser = isMspPrincipalUserType(user?.user_type);
          const hasContactId = Boolean(user?.contact_id);
          const author = isInternalUser
            ? { authorType: 'user', authorId: comment.user_id }
            : hasContactId
              ? { authorType: 'contact', authorId: user.contact_id, contactId: user.contact_id }
              : { authorType: 'user', authorId: comment.user_id };

          const workflowCtx = {
            tenantId: commentTenant,
            occurredAt: createdAt ?? new Date().toISOString(),
            actor: isInternalUser
              ? { actorType: 'USER', actorUserId: comment.user_id }
              : hasContactId
                ? { actorType: 'CONTACT', actorContactId: user.contact_id }
                : { actorType: 'USER', actorUserId: comment.user_id },
            correlationId: commentId,
          };

          const channel = isInternalUser ? 'ui' : 'portal';
          const events = buildTicketCommunicationWorkflowEvents({
            ticketId: comment.ticket_id!,
            messageId: commentId,
            visibility,
            author,
            channel,
            createdAt,
          });

          for (const ev of events) {
            await publishTicketCommunicationWorkflowEvent(ev, workflowCtx);
          }
        } catch (eventError) {
          console.error(`[createComment] Failed to publish workflow ticket message events:`, eventError);
        }
      }

      // Never arm a worker while the row is uncommitted: a near-term worker
      // could otherwise run, see nothing, and be lost forever. The boot
      // reconciler repairs a post-commit scheduling failure.
      if (isScheduled && labelledAudience && commentTenant && comment.ticket_id) {
        // Keep the audience with the durable intent so the scheduled dispatch cannot widen it.
        const scheduledComment = insertedComment;
        const publicationColumns = scheduledCommentPublicationColumns({
          ...buildTicketCommentAddedPayload({
            tenantId: commentTenant,
            occurredAt: new Date().toISOString(),
            ticketId: comment.ticket_id,
            commentId,
            userId: comment.user_id ?? undefined,
            thread_id: scheduledComment?.thread_id,
            parent_comment_id: scheduledComment?.parent_comment_id ?? null,
            is_reply: Boolean(scheduledComment?.parent_comment_id),
            comment: { content: comment.note!, author: 'Unknown User', isInternal: effectiveIsInternal, authorType: comment.author_type },
            collaboration_audience: labelledAudience as 'requester' | 'shared_it' | 'organization_private',
          }),
          commentId,
        });
        await tenantDb(trx, commentTenant).table('comments').where({ comment_id: commentId }).update(publicationColumns);
      }

      if (isScheduled && commentTenant && comment.ticket_id && comment.scheduled_publish_at) {
        const publishAt = new Date(comment.scheduled_publish_at);
        registerAfterCommit(trx, async () => {
          const scheduled = await scheduleBackgroundJobAt(
            SCHEDULED_COMMENT_JOB,
            { tenantId: commentTenant, ticketId: comment.ticket_id!, commentId }, publishAt,
            { singletonKey: `publish-comment:${commentId}`, metadata: { scheduledPublishTz: comment.scheduled_publish_tz } },
          );
          const { knex } = await createTenantKnex();
          await tenantScopedTable(knex, 'comments', commentTenant)
            .where({ comment_id: commentId, publish_state: 'scheduled' })
            .update({ schedule_job_id: scheduled.jobId });
        }, `schedule comment publication ${commentId}`);
      }

      // Write a unified activity row so the timeline interleaves the comment
      // with field-change events. We pick the most specific event type based
      // on visibility + responseSource so the UI can render distinct phrasing
      // for "internal note", "customer reply", and "public comment".
      if (comment.ticket_id && commentTenant) {
        const responseSource =
          (comment.metadata && typeof comment.metadata === 'object'
            ? (comment.metadata as { responseSource?: string }).responseSource
            : undefined) ?? comment.response_source ?? undefined;

        let activityEventType: string = isScheduled ? 'TICKET_COMMENT_SCHEDULED' : TICKET_ACTIVITY_EVENT.COMMENT_ADDED;
        let activitySource: string = TICKET_ACTIVITY_SOURCE.UI;
        let actorType: string = TICKET_ACTIVITY_ACTOR.USER;

        if (comment.is_internal) {
          activityEventType = TICKET_ACTIVITY_EVENT.INTERNAL_NOTE_ADDED;
        } else if (responseSource === 'client_portal' || comment.author_type === 'client' || comment.author_type === 'contact') {
          activityEventType = TICKET_ACTIVITY_EVENT.CUSTOMER_REPLIED;
          activitySource = TICKET_ACTIVITY_SOURCE.CLIENT_PORTAL;
          actorType =
            comment.author_type === 'contact'
              ? TICKET_ACTIVITY_ACTOR.CONTACT
              : TICKET_ACTIVITY_ACTOR.USER;
        } else if (responseSource === 'inbound_email') {
          activityEventType = TICKET_ACTIVITY_EVENT.CUSTOMER_REPLIED;
          activitySource = TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL;
          actorType = TICKET_ACTIVITY_ACTOR.EMAIL_SENDER;
        } else {
          activityEventType = TICKET_ACTIVITY_EVENT.MESSAGE_ADDED;
        }

        await writeTicketActivity(trx, {
          tenant: commentTenant,
          ticketId: comment.ticket_id,
          eventType: activityEventType,
          entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
          entityId: commentId,
          actor: {
            actorType: actorType as any,
            userId: actorType === TICKET_ACTIVITY_ACTOR.USER ? (comment.user_id ?? null) : null,
            contactId:
              actorType === TICKET_ACTIVITY_ACTOR.CONTACT ||
              actorType === TICKET_ACTIVITY_ACTOR.EMAIL_SENDER
                ? (comment.contact_id ?? null)
                : null,
          },
          source: activitySource,
          details: {
            is_internal: !!comment.is_internal,
            is_resolution: !!comment.is_resolution,
            author_type: comment.author_type,
            response_source: responseSource ?? null,
            scheduled_publish_at: comment.scheduled_publish_at ?? null,
            scheduled_publish_tz: comment.scheduled_publish_tz ?? null,
          },
        });
      }

      if (comment.ticket_id && commentTenant) {
        await publishTicketUpdate({
          tenantId: commentTenant,
          ticketId: comment.ticket_id,
          updatedFields: ['comments'],
          updatedBy: {
            userId: user?.user_id ?? comment.user_id ?? 'unknown',
            displayName: formatLiveUpdateDisplayName(user),
          },
          updatedAt: new Date().toISOString(),
        });
      }

      return commentId;
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Failed to create comment:`, error);
    throw error;
  }
});

/**
 * A client may change only a comment they can still see. Every refusal reads as
 * a missing comment. Call first in the transaction, before any other check.
 */
async function assertClientStillSeesComment(
  trx: Knex.Transaction,
  user: { user_id: string; user_type: string; contact_id?: string | null },
  commentId: string,
  tenant: string,
  operation: 'edit' | 'delete',
): Promise<void> {
  if (!isClientUserType(user.user_type)) return;
  await lockPortalCommentForMutation(trx, { tenant, userId: user.user_id, contactId: user.contact_id, commentId, operation })
    .catch((error: unknown) => {
      if (error instanceof PortalCommentRefusedError) throw new Error(`Comment with id ${commentId} not found`);
      throw error;
    });
}

/**
 * Who may change an existing comment, as on the ticket screen: its author. A
 * user who may update tickets may also correct a comment nobody authored (one
 * that arrived by email). A co-managed collaborator's comment changes only
 * through the collaboration commands.
 */
async function assertMayChangeComment(
  trx: Knex.Transaction,
  user: { user_id: string; user_type: string },
  existing: IComment,
  tenant: string,
  operation: 'update' | 'delete',
): Promise<void> {
  if (operation !== 'delete' || !existing.ticket_id) {
    return assertMayChangeCommentByTicketRules(trx, user, existing, tenant, operation);
  }
  try {
    return await assertMayChangeCommentByTicketRules(trx, user, existing, tenant, 'delete');
  } catch (refusal) {
    // A subject a built-in rule resolver governs (a co-managed seat technician) works a ticket's conversation, not
    // the ticket's lifecycle, and never holds a ticket delete: removing their own comment is an update of a ticket
    // they may work, as it is on a project task (withTaskCommentAccess), and never reaches anyone else's comment.
    // Asked only after the delete rules refuse, so an ordinary delete issues no extra statement.
    if (!(await isResolverGovernedUser(trx, { tenant, user: user as any }))) throw refusal;
  }
  await assertMayChangeCommentByTicketRules(trx, user, existing, tenant, 'update');
  if (existing.user_id !== user.user_id) throw new Error('You can only delete your own comments');
}

async function assertMayChangeCommentByTicketRules(
  trx: Knex.Transaction,
  user: { user_id: string; user_type: string },
  existing: IComment,
  tenant: string,
  operation: 'update' | 'delete',
): Promise<void> {
  // authorizeTicketRecordAccess performs the coarse delete permission check
  // itself after its per-record decision. Keep update's coarse RBAC check here,
  // where the record authorization kernel intentionally evaluates only the
  // ticket-specific policy.
  if ((operation === 'update' || !existing.ticket_id) && !(await hasPermission(user as any, 'ticket', operation, trx))) {
    throw new Error(`Permission denied: Cannot ${operation} comment`);
  }
  // Authorship alone does not preserve access after ticket permissions or
  // record visibility change. Pass the requested operation through so
  // delete-specific ticket rules take precedence over update-rule fallback.
  // Every principal is denied indistinguishably when the ticket is no longer
  // visible, even if the comment author still matches.
  if (existing.ticket_id) {
    await authorizeTicketRecordAccessConcealed({ trx, tenant, user: user as any, ticketId: existing.ticket_id, action: operation, conceal: 'all' })
      .catch((error: unknown) => {
        // The ticket's delete rule stands in for the comment's: report the refusal as the comment's.
        if (error instanceof Error && error.message === 'Permission denied: Cannot delete ticket') {
          throw new Error('Permission denied: Cannot delete comment');
        }
        throw error;
      });
  }
  if (existing.actor_reference_id) throw new Error('This comment belongs to a co-managed collaborator and cannot be changed here.');
  if (existing.user_id === user.user_id) return;
  if (existing.user_id == null && isMspPrincipalUserType(user.user_type) && await hasPermission(user as any, 'ticket', 'update', trx)) return;
  throw new Error('You can only edit your own comments');
}

/**
 * Scheduled comments may only be changed by their internal author while that
 * author can currently update the owning ticket. Ticket access does not grant
 * authority over another user's withheld reply.
 */
async function assertMayManageScheduledComment(
  trx: Knex.Transaction,
  user: { user_id: string; user_type: string },
  existing: IComment,
  tenant: string,
): Promise<void> {
  if (!(await hasPermission(user as any, 'ticket', 'update', trx))) {
    throw new Error('Permission denied: Cannot manage scheduled comment');
  }
  // Fail closed: a scheduled comment with no resolvable owning ticket cannot be
  // record-authorized, so refuse rather than fall through to an allow.
  if (!existing.ticket_id) {
    throw new Error('Permission denied: Cannot manage scheduled comment');
  }
  await authorizeTicketRecordAccess({
    trx,
    tenant,
    user: user as any,
    ticketId: existing.ticket_id,
    action: 'update',
  });
  if (!isMspPrincipalUserType(user.user_type) || existing.user_id !== user.user_id) {
    throw new Error('Permission denied: Cannot manage scheduled comment');
  }
}

export const updateComment = withAuth(async (user, { tenant }, id: string, requested: Partial<IComment>) => {
  const { knex: db } = await createTenantKnex();
  const commentTenant = tenant;
  if (!commentTenant) {
    throw new Error('Tenant is required to update comment');
  }
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      await assertClientStillSeesComment(trx, user, id, commentTenant, 'edit');
      const nativeComment = isConversationUuid(id) ? await Comment.get(trx, commentTenant, id) : undefined;
      const namedTarget = nativeComment ? undefined : await resolveNamedCommentMutationTarget(trx, commentTenant, user, id);
      const existingComment = nativeComment ?? namedTarget?.comment;
      if (!existingComment) {
        console.error(`[updateComment] Comment with ID ${id} not found`);
        throw new Error(`Comment with id ${id} not found`);
      }
      if (existingComment.is_system_generated) {
        throw new Error('This comment is system-generated and cannot be edited.');
      }
      await assertMayChangeComment(trx, user, existingComment, commentTenant, 'update');
      if (namedTarget) {
        // Named messages only carry editable text. Native flags and attachment reconciliation
        // are part of the main-stream write path.
        if (requested.is_internal === false) throw new Error('Named messages must remain internal');
        if (requested.note === undefined) return;
        if (typeof requested.note !== 'string' || !requested.note.trim() ||
            requested.note.includes('\0') || /\p{Surrogate}/u.test(requested.note)) {
          throw new Error('Invalid conversation message');
        }
        await assertMentionsReadable(trx, namedTarget.conversation, requested.note);
      }

      // Only the text and its two flags are editable; authorship, timestamps,
      // publication and deletion are history and have their own commands.
      const comment: Partial<IComment> = {};
      if (requested.note !== undefined) comment.note = requested.note;
      // Portal contacts may only revise the note body; ignore all other
      // caller-controlled fields just as the portal action does.
      if (nativeComment && isMspPrincipalUserType(user.user_type)) {
        if (requested.is_resolution !== undefined) comment.is_resolution = requested.is_resolution;
        // MSP edits may change visibility only when the thread audience permits it.
        if (requested.is_internal !== undefined) {
          if (requested.is_internal !== Boolean(existingComment.is_internal)) {
            // A native text edit can never relabel a labelled thread, nor publish a legacy note in
            // a co-managed workspace. Only a real visibility change pays for the lookup.
            const editedThread = await tenantDb(trx, commentTenant).table('comment_threads')
              .where({ thread_id: existingComment.thread_id }).first('collaboration_audience');
            await assertNativeEditKeepsAudience(trx, commentTenant, editedThread, { isInternal: requested.is_internal });
          }
          comment.is_internal = requested.is_internal;
        }
      }

      // Convert BlockNote JSON to Markdown if note is being updated
      if (comment.note !== undefined) {
        console.log(`[updateComment] Converting note to markdown for comment update`);

        try {
          comment.markdown_content = await convertBlockNoteToMarkdown(comment.note);

          if (!comment.markdown_content || comment.markdown_content.trim() === '') {
            console.warn(`[updateComment] Markdown conversion returned empty result, using fallback`);
            comment.markdown_content = "[Fallback markdown content]";
          }

          console.log(`[updateComment] Markdown conversion successful:`, {
            length: comment.markdown_content.length
          });
        } catch (conversionError) {
          console.error(`[updateComment] Error during markdown conversion:`, conversionError);
          comment.markdown_content = "[Error during content conversion]";
        }
      }

      if (!nativeComment) {
        await tenantScopedTable(trx, 'comments', commentTenant)
          .where({ comment_id: id })
          .update({ ...comment, updated_at: new Date().toISOString() });
        return;
      }

      // Store old comment data for event publishing
      const oldCommentData = {
        id: existingComment.comment_id!,
        content: existingComment.note!,
        isInternal: existingComment.is_internal || false
      };

      // Get the original author name for old comment
      const oldAuthor = await tenantScopedTable(trx, 'users', commentTenant)
        .select('first_name', 'last_name')
        .where({ user_id: existingComment.user_id })
        .first();
      const oldAuthorName = oldAuthor ? `${oldAuthor.first_name} ${oldAuthor.last_name}` : 'Unknown User';

      // Create a copy of the comment object to ensure markdown_content is included
      const commentToUpdate = {
        ...comment,
        markdown_content: comment.note !== undefined ?
          (comment.markdown_content || "[No markdown content]") :
          comment.markdown_content
      };

      console.log(`[updateComment] Proceeding with update`, {
        finalUpdateData: {
          ...commentToUpdate,
          note: commentToUpdate.note ? `${commentToUpdate.note.substring(0, 50)}...` : undefined
        },
        hasMarkdownContent: commentToUpdate.markdown_content !== undefined,
        markdownContentLength: commentToUpdate.markdown_content ? commentToUpdate.markdown_content.length : 0
      });

      // Use the Comment model to update the comment
      const updatedComment = await Comment.update(trx, commentTenant, id, commentToUpdate, user.user_id);
      console.log(`[updateComment] Successfully updated comment with ID: ${id}`);

      // Log the stored values returned by the update.
      if (updatedComment) {
        console.log(`[updateComment] Verification - updated comment:`, {
          comment_id: updatedComment.comment_id,
          has_markdown: !!updatedComment.markdown_content,
          markdown_length: updatedComment.markdown_content ? updatedComment.markdown_content.length : 0
        });
      }

      // Publish TICKET_COMMENT_UPDATED event if the comment was updated and we have user info
      if (updatedComment && commentTenant) {
        // Authorship is not editable, so the edited comment's author is the one already resolved.
        const newAuthorName = oldAuthorName;

        try {
          await publishCommentEvent(trx, 'ticket', {
            tenantId: commentTenant,
            ticketId: updatedComment.ticket_id!,
            commentId: updatedComment.comment_id!,
            userId: user.user_id,
            eventType: 'TICKET_COMMENT_UPDATED',
          }, async () => {
            await publishEvent({
              eventType: 'TICKET_COMMENT_UPDATED',
              payload: {
                tenantId: commentTenant,
                ticketId: updatedComment.ticket_id!,
                userId: user.user_id,
                oldComment: {
                  id: oldCommentData.id,
                  content: oldCommentData.content,
                  author: oldAuthorName,
                  isInternal: oldCommentData.isInternal
                },
                newComment: {
                  id: updatedComment.comment_id!,
                  content: updatedComment.note!,
                  author: newAuthorName,
                  isInternal: updatedComment.is_internal || false
                }
              }
            });
          });
          console.log(`[updateComment] Published TICKET_COMMENT_UPDATED event for comment:`, id);
        } catch (eventError) {
          console.error(`[updateComment] Failed to publish TICKET_COMMENT_UPDATED event:`, eventError);
          // Don't throw - allow comment update to succeed even if event publishing fails
        }
      }

      if (updatedComment?.ticket_id && commentTenant) {
        await publishTicketUpdate({
          tenantId: commentTenant,
          ticketId: updatedComment.ticket_id,
          updatedFields: ['comments'],
          updatedBy: {
            userId: user?.user_id ?? comment.user_id ?? existingComment.user_id ?? 'unknown',
            displayName: formatLiveUpdateDisplayName(user),
          },
          updatedAt: new Date().toISOString(),
        });
      }

      // Metadata-only edit activity row: by design, we do NOT store the
      // full old/new comment bodies in the activity log (see PRD FR-24/25,
      // FR-38). The UI surfaces "X edited a comment" and links to the
      // current comment; if a content-diff feature is added later, it
      // should live in a separate body-snapshot table, not here.
      if (updatedComment?.ticket_id && commentTenant) {
        const editorUserId = user?.user_id ?? comment.user_id ?? existingComment.user_id ?? null;
        await writeTicketActivity(trx, {
          tenant: commentTenant,
          ticketId: updatedComment.ticket_id,
          eventType: TICKET_ACTIVITY_EVENT.COMMENT_UPDATED,
          entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
          entityId: id,
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: editorUserId,
          },
          source: TICKET_ACTIVITY_SOURCE.UI,
          details: {
            is_internal: !!updatedComment.is_internal,
            was_internal: !!existingComment.is_internal,
            edited: true,
          },
        });
      }
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`[updateComment] Failed to update comment with ID ${id}:`, error);
    console.error(`[updateComment] Stack trace:`, error instanceof Error ? error.stack : 'No stack trace available');
    throw error;
  }
});

export const deleteComment = withAuth(async (user, _ctx, id: string) => {
  const { knex: db } = await createTenantKnex();
  const tenant = _ctx?.tenant;
  try {
    let storedFileRemovals: string[] = [];
    const deletedTicketId = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!tenant) {
        throw new Error('Tenant is required to delete comment');
      }

      await assertClientStillSeesComment(trx, user, id, tenant, 'delete');

      const nativeComment = isConversationUuid(id) ? await Comment.get(trx, tenant, id) : undefined;
      const existingComment = nativeComment ?? (await resolveNamedCommentMutationTarget(trx, tenant, user, id))?.comment;
      if (!existingComment) throw new Error(`Comment with id ${id} not found`);
      if (existingComment.is_system_generated) {
        throw new Error('This comment is system-generated and cannot be deleted.');
      }
      await assertMayChangeComment(trx, user, existingComment, tenant, 'delete');

      // Delete comment reactions before comment (CitusDB doesn't support ON DELETE CASCADE)
      await tenantScopedTable(trx, 'comment_reactions', tenant)
        .where({ comment_id: id })
        .delete();

      if (!nativeComment) {
        // A deleted message takes its files with it, whether or not a tombstone stays for replies.
        storedFileRemovals = await deleteConversationMessageFileRows(trx, tenant,
          { ticketId: existingComment.ticket_id!, commentId: id });
        await Comment.deleteRecord(trx, tenant, existingComment, { withdrawNativeAttachments: false });
        return null;
      }

      await tenantScopedTable(trx, 'email_reply_tokens', tenant)
        .where({ comment_id: id })
        .update({ comment_id: null });

      await Comment.deleteRecord(trx, tenant, existingComment);

      if (existingComment?.ticket_id) {
        await publishTicketUpdate({
          tenantId: tenant,
          ticketId: existingComment.ticket_id,
          updatedFields: ['comments'],
          updatedBy: {
            userId: user?.user_id ?? existingComment.user_id ?? 'unknown',
            displayName: formatLiveUpdateDisplayName(user),
          },
          updatedAt: new Date().toISOString(),
        });
      }

      return existingComment?.ticket_id ?? null;
    });

    if (tenant) await removeDeletedConversationFiles(db, tenant, storedFileRemovals);

    if (tenant && deletedTicketId) {
      try {
        await publishEvent({
          eventType: 'TICKET_COMMENT_DELETED',
          payload: {
            tenantId: tenant,
            ticketId: deletedTicketId,
            commentId: id,
            userId: user?.user_id,
          },
        });
      } catch (eventError) {
        // Comment is already deleted; the search index self-heals via the
        // daily reconcile pass if this event fails to publish.
        console.error(`[deleteComment] Failed to publish TICKET_COMMENT_DELETED event:`, eventError);
      }
    }
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Failed to delete comment with id ${id}:`, error);
    throw error;
  }
});

/** Change a withheld public comment without creating a new client-visible row. */
export const rescheduleScheduledComment = withAuth(async (user, { tenant }, id: string, scheduledPublishAt: string, scheduledPublishTz: string) => {
  if (!tenant) throw new Error('Tenant is required to reschedule a comment');
  const at = new Date(scheduledPublishAt);
  if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now() || !scheduledPublishTz || scheduledPublishTz.length > 64) {
    throw new Error('Scheduled publication time must be a valid future instant with an IANA time zone');
  }
  try { Intl.DateTimeFormat(undefined, { timeZone: scheduledPublishTz }); } catch { throw new Error('A valid IANA time zone is required'); }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const existing = await Comment.get(trx, tenant, id);
    if (!existing || existing.publish_state !== 'scheduled') throw new Error('Only scheduled comments can be rescheduled');
    await assertMayManageScheduledComment(trx, user, existing, tenant);
    if (existing.schedule_job_id) await cancelScheduledJob(existing.schedule_job_id, tenant);
    const scheduled = await scheduleBackgroundJobAt(
      SCHEDULED_COMMENT_JOB, { tenantId: tenant, ticketId: existing.ticket_id!, commentId: id }, at,
      { singletonKey: `publish-comment:${id}`, metadata: { scheduledPublishTz } },
    );
    await tenantScopedTable(trx, 'comments', tenant).where({ comment_id: id, publish_state: 'scheduled' }).update({
      scheduled_publish_at: at.toISOString(), scheduled_publish_tz: scheduledPublishTz, schedule_job_id: scheduled.jobId, updated_at: trx.fn.now(),
    });
    await writeTicketActivity(trx, {
      tenant, ticketId: existing.ticket_id!, eventType: 'TICKET_COMMENT_RESCHEDULED', entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
      entityId: id, actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user?.user_id ?? existing.user_id ?? null },
      source: TICKET_ACTIVITY_SOURCE.UI, details: { scheduled_publish_at: at.toISOString(), scheduled_publish_tz: scheduledPublishTz },
    });
  });
});

/** Cancellation is a retained audit state: delayed jobs race safely against this CAS. */
export const cancelScheduledComment = withAuth(async (user, { tenant }, id: string) => {
  if (!tenant) throw new Error('Tenant is required to cancel a comment');
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const existing = await Comment.get(trx, tenant, id);
    if (!existing || existing.publish_state !== 'scheduled') throw new Error('Only scheduled comments can be canceled');
    await assertMayManageScheduledComment(trx, user, existing, tenant);
    await tenantScopedTable(trx, 'comments', tenant).where({ comment_id: id, publish_state: 'scheduled' }).update({
      publish_state: 'canceled', deleted_at: trx.fn.now(), schedule_job_id: null, updated_at: trx.fn.now(),
    });
    await withdrawCommentAttachments(trx, tenant, id);
    if (existing.schedule_job_id) await cancelScheduledJob(existing.schedule_job_id, tenant);
    await writeTicketActivity(trx, {
      tenant, ticketId: existing.ticket_id!, eventType: 'TICKET_COMMENT_SCHEDULE_CANCELED', entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
      entityId: id, actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user?.user_id ?? existing.user_id ?? null },
      source: TICKET_ACTIVITY_SOURCE.UI, details: { canceled: true },
    });
  });
});
