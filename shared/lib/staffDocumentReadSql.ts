import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { joinCallClient, type MergedClients } from './callClients';
import { mainStreamThreadCondition } from './commentAudience';

/**
 * SQL twin of `authorizeAndRedactDocuments` for an internal reader whom no bundle rule or built-in
 * resolver narrows: the parent and attachment state that still denies such a reader a document. A
 * list that counts and pages in SQL uses it so it holds exactly the documents the record check
 * allows. A narrowed reader takes the record check itself.
 *
 * Pending task-description uploads (`deniedTaskDescriptionDrafts`) are not included.
 *
 * Keep it in step with `documentAuthorization`, `taskDocumentAuthorization` and
 * `canReadCommentAttachment`; searchRecordAuthorization.integration.test.ts compares them.
 */
export interface StaffDocumentReader {
  userId: string;
  ticketRead: boolean;
  projectRead: boolean;
  projectTaskRead: boolean;
  assetRead: boolean;
}

export interface StaffDocumentReadSqlInput {
  tenant: string;
  /** Alias of `documents` in the query being narrowed. */
  documentAlias: string;
  /** Every subject must be admitted: one, or two for act-as. */
  readers: readonly StaffDocumentReader[];
  /** From `loadMergedClients`, so calls made before a client merge stay readable after it. */
  mergedClients: MergedClients;
}

export function applyStaffDocumentReadSql(
  query: Knex.QueryBuilder,
  knex: Knex,
  { tenant, documentAlias: d, readers, mergedClients }: StaffDocumentReadSqlInput,
): void {
  const db = tenantDb(knex, tenant);
  /** `select 1` from a tenant-pinned relation. */
  const from = (table: string, alias: string) => db.table(`${table} as ${alias}`).select(knex.raw('1'));
  const join = (builder: Knex.QueryBuilder, table: string, alias: string, left: string, right: string, type?: 'left') => {
    db.tenantJoin(builder, `${table} as ${alias}`, `${alias}.${left}`, right, type ? { type } : {});
    // Citus plans the nested subqueries on one shard only when every relation names the tenant.
    if (!type) builder.where(`${alias}.tenant`, tenant);
  };
  const forDocument = (builder: Knex.QueryBuilder, alias: string) => builder
    .whereRaw('?? = ??', [`${alias}.tenant`, `${d}.tenant`])
    .whereRaw('?? = ??', [`${alias}.document_id`, `${d}.document_id`]);
  const links = (alias: string, ...types: string[]) =>
    forDocument(from('document_associations', alias), alias).whereIn(`${alias}.entity_type`, types);
  const templateImage = () => forDocument(from('project_template_task_images', 'sd_tpl'), 'sd_tpl');

  for (const reader of readers) {
    /** `canReadTicket` admits an active internal user only, whatever their roles grant. */
    const activeInternalUser = () => from('users', 'sd_actor')
      .where({ 'sd_actor.user_id': reader.userId, 'sd_actor.user_type': 'internal', 'sd_actor.is_inactive': false });
    const ownLiveDraft = (builder: Knex.QueryBuilder, alias: string) => {
      builder.where(`${alias}.state`, 'draft').where(`${alias}.created_by`, reader.userId)
        .whereRaw('?? > now()', [`${alias}.expires_at`]);
    };

    // Every linked asset must be readable, whatever else the document is attached to.
    const unreadableAsset = links('sd_asset', 'asset');
    if (reader.assetRead) {
      unreadableAsset.whereNotExists(from('assets', 'sd_asset_row').whereRaw('?? = ??', ['sd_asset_row.asset_id', 'sd_asset.entity_id']));
    }
    query.whereNotExists(unreadableAsset);

    // Ticket, task and template-image links narrow access; any one readable parent clears it.
    query.where((parents) => {
      parents.where((unlinked) => {
        unlinked.whereNotExists(links('sd_parent', 'ticket', 'project_task')).whereNotExists(templateImage());
      });
      if (reader.ticketRead) {
        const ticketParent = links('sd_ticket', 'ticket');
        join(ticketParent, 'tickets', 'sd_ticket_row', 'ticket_id', 'sd_ticket.entity_id');
        parents.orWhere((viaTicket) => {
          viaTicket.whereExists(activeInternalUser()).whereExists(ticketParent);
        });
      }
      if (reader.projectRead) {
        const taskParent = links('sd_task', 'project_task');
        join(taskParent, 'project_tasks', 'sd_task_row', 'task_id', 'sd_task.entity_id');
        join(taskParent, 'project_phases', 'sd_phase', 'phase_id', 'sd_task_row.phase_id');
        join(taskParent, 'projects', 'sd_project', 'project_id', 'sd_phase.project_id');
        parents.orWhereExists(templateImage()).orWhereExists(taskParent);
      }
    });

    // Call media on a ticket stays with the call's client: a readable ticket of that client is required.
    const foreignCall = forDocument(from('telephony_call_artifacts', 'sd_media'), 'sd_media');
    join(foreignCall, 'telephony_call_records', 'sd_call', 'call_record_id', 'sd_media.call_record_id');
    foreignCall.whereExists(links('sd_call_link', 'ticket'));
    const client = joinCallClient(foreignCall, 'sd_call', mergedClients, tenant);
    if (reader.ticketRead) {
      const sameClientTicket = links('sd_call_ticket', 'ticket');
      join(sameClientTicket, 'tickets', 'sd_call_ticket_row', 'ticket_id', 'sd_call_ticket.entity_id');
      sameClientTicket
        .whereRaw(`sd_call_ticket_row.client_id = ${client.sql}`, client.bindings)
        .whereExists(activeInternalUser());
      foreignCall.whereNotExists(sameClientTicket);
    }
    query.whereNotExists(foreignCall);

    // Comment attachments follow their draft or their comment (`canReadCommentAttachment`).
    const taskDraft = () => forDocument(from('comment_attachment_drafts', 'sd_draft'), 'sd_draft')
      .where('sd_draft.entity_type', 'project_task');

    const publishedTaskComment = from('project_task_comments', 'sd_ptc');
    join(publishedTaskComment, 'comment_threads', 'sd_ptc_thread', 'thread_id', 'sd_ptc.thread_id');
    publishedTaskComment
      .whereRaw('?? = ??', ['sd_ptc.task_comment_id', 'sd_draft.comment_id'])
      .whereRaw('?? = ??', ['sd_ptc.task_id', 'sd_draft.entity_id'])
      .whereRaw('?? = ??', ['sd_ptc_thread.project_task_id', 'sd_draft.entity_id'])
      .whereNull('sd_ptc_thread.ticket_id')
      .whereNull('sd_ptc.deleted_at');
    const draftTask = from('project_tasks', 'sd_dt');
    join(draftTask, 'project_phases', 'sd_dt_phase', 'phase_id', 'sd_dt.phase_id');
    join(draftTask, 'projects', 'sd_dt_project', 'project_id', 'sd_dt_phase.project_id');
    draftTask.whereRaw('?? = ??', ['sd_dt.task_id', 'sd_draft.entity_id']);

    const readableTaskAttachment = taskDraft().where((state) => {
      state.where((pending) => ownLiveDraft(pending, 'sd_draft'));
      if (reader.projectTaskRead) {
        state.orWhere((attached) => {
          // Staff read every stored comment audience of their tenant, so none is tested here.
          attached.where('sd_draft.state', 'attached')
            .whereExists(publishedTaskComment)
            .whereExists(draftTask)
            .whereExists(from('users', 'sd_draft_user').where('sd_draft_user.user_id', reader.userId));
        });
      }
    });

    const attachment = () => forDocument(from('ticket_comment_attachments', 'sd_tca'), 'sd_tca');
    const liveComment = from('comments', 'sd_comment');
    join(liveComment, 'comment_threads', 'sd_thread', 'thread_id', 'sd_comment.thread_id', 'left');
    liveComment
      .whereRaw('?? = ??', ['sd_comment.comment_id', 'sd_tca.comment_id'])
      .whereRaw('?? = ??', ['sd_comment.ticket_id', 'sd_tca.ticket_id'])
      .whereRaw(`(sd_thread.thread_id IS NULL OR (${mainStreamThreadCondition('sd_thread')}))`)
      .whereNull('sd_comment.deleted_at')
      .whereRaw(`sd_comment.publish_state IS DISTINCT FROM 'canceled'`);
    const readableAttachment = attachment()
      .whereExists(activeInternalUser())
      .whereExists(from('tickets', 'sd_tca_ticket').whereRaw('?? = ??', ['sd_tca_ticket.ticket_id', 'sd_tca.ticket_id']))
      .where((state) => {
        state.where((pending) => ownLiveDraft(pending, 'sd_tca'))
          .orWhere((attached) => {
            attached.where('sd_tca.state', 'attached').whereExists(liveComment);
          });
      });

    query.where((lifecycle) => {
      lifecycle.whereExists(readableTaskAttachment).orWhere((ticketSide) => {
        ticketSide.whereNotExists(taskDraft()).where((ticketAttachment) => {
          ticketAttachment.whereNotExists(attachment()).orWhereExists(readableAttachment);
        });
      });
    });
  }
}
