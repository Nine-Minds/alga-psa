import { reconcileConversationMessageEvents } from '@alga-psa/conversations/server';
import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import { cleanupCommentAttachmentDrafts } from './cleanupCommentAttachmentDrafts';
import { dispatchCommentPublication, resolveCommentAuthorDisplay } from '@shared/lib/ticketCommentAttachments';
import { randomUUID } from 'node:crypto';
import { resolveTicketEventActor } from '@alga-psa/event-schemas';
import { getConnection } from 'server/src/lib/db/db';
import { tenantDb } from '@alga-psa/db';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { publishBuiltWorkflowPayload, publishStoredWorkflowEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTicketCommentAddedPayload, buildTicketResponseStateChangedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import type { BaseJobData } from '../interfaces';
import { getJobRunner } from '../JobRunnerFactory';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import { withTransaction } from '@alga-psa/db';
import { isResponseStateTrackingEnabled } from '@alga-psa/tickets/lib/responseStateSettings';

/** Publishes as the write that scheduled the comment, not as the job that carries it out. */
function asSchedulingWrite<T>(comment: any, publish: () => Promise<T>): Promise<T> {
  const origin = comment.comment_publication_payload?.origin;
  return origin ? runWithWriteOrigin(origin, publish) : publish();
}

async function dispatchScheduledCommentNotification(knex: any, tenantId: string, commentId: string): Promise<void> {
  const db = tenantDb(knex, tenantId);
  const comment = await db.table('comments').where({ comment_id: commentId, publish_state: 'published' })
    .whereRaw('?', [mainStreamCommentSql(knex, 'comments')])
    .whereNull('scheduled_publish_dispatched_at').first();
  if (!comment || comment.deleted_at) return;
  // Without a tenant the column holds only the origin of the scheduling write.
  if (comment.comment_publication_payload?.tenantId) {
    await dispatchCommentPublication(knex, tenantId, commentId, publishStoredWorkflowEvent);
    return;
  }
  const eventId = comment.scheduled_publish_event_id;
  if (!eventId) throw new Error(`Scheduled comment ${commentId} is missing its durable event id`);
  // The schema requires an author string: name the real sender. User-less comments
  // publish a CONTACT/SYSTEM actor with no userId (never the ticket id).
  const author = await resolveCommentAuthorDisplay(knex, tenantId, comment);
  await asSchedulingWrite(comment, () => publishBuiltWorkflowPayload({
    eventType: 'TICKET_COMMENT_ADDED',
    payload: buildTicketCommentAddedPayload({
      tenantId, occurredAt: new Date().toISOString(), ticketId: comment.ticket_id, commentId: comment.comment_id, actor: resolveTicketEventActor({ userId: comment.user_id, contactId: comment.contact_id }),
      thread_id: comment.thread_id, parent_comment_id: comment.parent_comment_id ?? null, is_reply: Boolean(comment.parent_comment_id),
      comment: { content: comment.note, author, isInternal: comment.is_internal, authorType: comment.author_type, thread_id: comment.thread_id, parent_comment_id: comment.parent_comment_id ?? null, is_reply: Boolean(comment.parent_comment_id) },
    }),
  }, { eventId, strict: true }));
  await db.table('comments').where({ comment_id: commentId, scheduled_publish_event_id: eventId }).whereNull('scheduled_publish_dispatched_at')
    .update({ scheduled_publish_dispatched_at: knex.fn.now() });
}

async function dispatchScheduledResponseStateEvent(knex: any, tenantId: string, commentId: string): Promise<void> {
  const db = tenantDb(knex, tenantId);
  const comment = await db.table('comments').where({ comment_id: commentId, publish_state: 'published' })
    .whereRaw('?', [mainStreamCommentSql(knex, 'comments')])
    .whereNotNull('scheduled_response_event_id').whereNull('scheduled_response_dispatched_at').first();
  if (!comment) return;
  await asSchedulingWrite(comment, () => publishWorkflowEvent({
    eventType: 'TICKET_RESPONSE_STATE_CHANGED',
    payload: buildTicketResponseStateChangedPayload({
      ticketId: comment.ticket_id,
      userId: comment.user_id ?? null,
      previousState: comment.scheduled_previous_response_state ?? null,
      newState: 'awaiting_client',
      trigger: 'comment',
    }),
    ctx: {
      tenantId,
      occurredAt: comment.published_at ?? new Date().toISOString(),
      actor: comment.user_id ? { actorType: 'USER', actorUserId: comment.user_id } : { actorType: 'SYSTEM' },
    },
  }, { eventId: comment.scheduled_response_event_id, strict: true }));
  await db.table('comments').where({ comment_id: commentId, scheduled_response_event_id: comment.scheduled_response_event_id })
    .whereNull('scheduled_response_dispatched_at').update({ scheduled_response_dispatched_at: knex.fn.now() });
}

export const PUBLISH_SCHEDULED_COMMENT_JOB = 'publish-scheduled-comment';

export interface PublishScheduledCommentJobData extends BaseJobData {
  tenantId: string;
  ticketId: string;
  commentId: string;
}

/**
 * The compare-and-set is intentionally the notification idempotency key. Only
 * the worker that changes scheduled -> published emits the existing event.
 */
export async function publishScheduledCommentHandler(data: PublishScheduledCommentJobData): Promise<void> {
  const knex = await getConnection(data.tenantId);
  const db = tenantDb(knex, data.tenantId);
  const updated = await withTransaction(knex, async (trx: any) => {
    const trxDb = tenantDb(trx, data.tenantId);
    const ticket = await trxDb.table('tickets').where({ ticket_id: data.ticketId }).forUpdate().first('response_state');
    const responseChanges = await isResponseStateTrackingEnabled(data.tenantId, trx)
      && ticket?.response_state !== 'awaiting_client';
    const rows = await trxDb.table('comments')
      .where({ comment_id: data.commentId, ticket_id: data.ticketId, publish_state: 'scheduled' })
      .where('scheduled_publish_at', '<=', trx.fn.now())
      .update({
        publish_state: 'published', published_at: trx.fn.now(), schedule_job_id: null,
        // Citus rejects VOLATILE functions (gen_random_uuid) in UPDATEs on
        // distributed tables; generate the ids here and pass them as params.
        scheduled_publish_event_id: trx.raw('COALESCE(scheduled_publish_event_id, ?)', [randomUUID()]),
        scheduled_response_event_id: responseChanges ? trx.raw('COALESCE(scheduled_response_event_id, ?)', [randomUUID()]) : null,
        scheduled_previous_response_state: responseChanges ? ticket?.response_state ?? null : null,
        updated_at: trx.fn.now(),
      })
      .returning(['comment_id', 'ticket_id', 'user_id', 'contact_id', 'note', 'is_internal', 'author_type', 'thread_id', 'parent_comment_id']);
    const transitioned = rows[0];
    if (!transitioned) return rows;
    if (responseChanges) await trxDb.table('tickets').where({ ticket_id: data.ticketId }).update({ response_state: 'awaiting_client' });
    await writeTicketActivity(trx, {
      tenant: data.tenantId, ticketId: transitioned.ticket_id, eventType: 'TICKET_COMMENT_PUBLISHED',
      entityType: TICKET_ACTIVITY_ENTITY.COMMENT, entityId: transitioned.comment_id,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM }, source: TICKET_ACTIVITY_SOURCE.SYSTEM,
      details: { published_at: new Date().toISOString(), scheduled_publish: true },
    });
    return rows;
  });
  // A prior worker may have committed the state change then died before the
  // durable event dispatch. Always load/re-drive that state on every job
  // delivery; do not make recovery depend on a process restart.
  const comment = updated[0] ?? await db.table('comments')
    .where({ comment_id: data.commentId, ticket_id: data.ticketId, publish_state: 'published' })
    .whereNotNull('scheduled_publish_event_id')
    .first(['comment_id', 'ticket_id', 'user_id', 'contact_id', 'note', 'is_internal', 'author_type', 'thread_id', 'parent_comment_id']);
  if (!comment) return;

  await dispatchScheduledResponseStateEvent(knex, data.tenantId, comment.comment_id);
  await dispatchScheduledCommentNotification(knex, data.tenantId, comment.comment_id);
}

/** Re-arms persisted future schedules and immediately catches up overdue rows. */
export async function reconcileScheduledCommentPublications(rearmFutureSchedules = true, tenantId?: string): Promise<void> {
  const root = await getConnection(null);
  try {
    await reconcileConversationMessageEvents(root, tenantId);
  } catch {
    console.error('Conversation workflow event recovery failed', { tenantId });
  }
  try {
    const { reconcileConversationNotifications } = await import('../../notifications/conversationNotificationDelivery');
    await reconcileConversationNotifications(root, tenantId);
  } catch {
    console.error('Conversation notification recovery failed', { tenantId });
  }
  try {
    const { recoverEmailConversationSends } = await import('@enterprise/lib/conversations/recoverEmailConversationSends');
    await recoverEmailConversationSends(root, tenantId);
  } catch {
    console.error('Email conversation send recovery failed', { tenantId });
  }
  const scope = (query: any) => { if (tenantId) query.where('tenant', tenantId); };
  const rows = await root('comments').modify(scope).where({ publish_state: 'scheduled' }).whereNull('deleted_at')
    .select('tenant', 'comment_id', 'ticket_id', 'scheduled_publish_at', 'schedule_job_id');
  const [ticketDraftTenants, taskDraftTenants] = await Promise.all([
    root('ticket_comment_attachments').modify(scope).distinct('tenant').whereNull('comment_id').whereNull('cleanup_completed_at').where('expires_at', '<=', new Date()).limit(100),
    root('comment_attachment_drafts').modify(scope).distinct('tenant').where({ entity_type: 'project_task' }).whereNull('comment_id').whereNull('cleanup_completed_at').where('expires_at', '<=', new Date()).limit(100),
  ]);
  const draftTenants = [...new Set([...ticketDraftTenants, ...taskDraftTenants].map(row => row.tenant))];
  for (const tenant of draftTenants) await cleanupCommentAttachmentDrafts(root, tenant);
  const runner = await getJobRunner();
  for (const row of rows) {
    try {
      if (new Date(row.scheduled_publish_at).getTime() <= Date.now()) {
        await publishScheduledCommentHandler({ tenantId: row.tenant, ticketId: row.ticket_id, commentId: row.comment_id });
      } else {
        if (!rearmFutureSchedules && row.schedule_job_id) continue;
        const scheduled = await runner.scheduleJobAt(
          PUBLISH_SCHEDULED_COMMENT_JOB,
          { tenantId: row.tenant, ticketId: row.ticket_id, commentId: row.comment_id },
          new Date(row.scheduled_publish_at),
          { singletonKey: `publish-comment:${row.comment_id}` },
        );
        await tenantDb(root, row.tenant).table('comments').where({ comment_id: row.comment_id, publish_state: 'scheduled' })
          .update({ schedule_job_id: scheduled.jobId });
      }
    } catch (error) { console.error('Scheduled comment recovery failed', { tenant: row.tenant, commentId: row.comment_id, error }); }
  }
  const pending = await root('comments').modify(scope).where({ publish_state: 'published' }).whereNull('deleted_at').whereNotNull('scheduled_publish_event_id').whereNull('scheduled_publish_dispatched_at').limit(100).select('tenant', 'comment_id');
  for (const row of pending) {
    try {
      await dispatchScheduledResponseStateEvent(root, row.tenant, row.comment_id);
      await dispatchScheduledCommentNotification(root, row.tenant, row.comment_id);
    } catch (error) { console.error("Pending comment publication failed", { tenant: row.tenant, commentId: row.comment_id, error }); }
  }
  const pendingResponses = await root('comments').modify(scope).where({ publish_state: 'published' })
    .whereNotNull('scheduled_response_event_id').whereNull('scheduled_response_dispatched_at')
    .select('tenant', 'comment_id');
  for (const row of pendingResponses) await dispatchScheduledResponseStateEvent(root, row.tenant, row.comment_id);
}
