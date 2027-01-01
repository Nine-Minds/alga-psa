import 'server-only';

import { joinServiceRequestLinkedTicket, linkedTicketColumns, withLatestPublicReplyTimes } from './clientLinkedTicketQuery';

import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { canOpenTicketInPortalTicketsSurface } from '@alga-psa/authorization/portal/ticketAccess.server';
import {
  createServiceRequestReadScope,
  selectReadableServiceRequests,
  type ServiceRequestAuthorizationRow,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';
import {
  loadPortalPublicTicketComments,
  portalConversationUsers,
  projectPortalTicketConversation,
} from '@alga-psa/client-portal/lib/clientTicketConversation.server';
import { projectClientTicketDocument, type ClientTicketDocument } from '@alga-psa/client-portal/lib/clientTicketProjection';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType, type IComment, type IDocument, type IUser } from '@alga-psa/types';
import { isUuidShaped } from '@alga-psa/validation';
import { authorizeAndRedactDocuments } from '@shared/lib/documentAuthorization';

interface LinkedTicketFields {
  ticket_number: string | null;
  ticket_status_id: string | null;
  ticket_status_name: string | null;
  ticket_status_is_closed: boolean | null;
  ticket_updated_at: Date | string | null;
}

export interface ServiceRequestLinkedTicketPublicView {
  ticket: LinkedTicketFields & { ticket_id: string };
  conversations: IComment[];
  documents: ClientTicketDocument[];
  can_view_ticket_link: boolean;
  can_reply: boolean;
}

/** Resolve the linked ticket from the caller's submission. A redacted link is unavailable here too. */
export async function resolveServiceRequestLinkedTicket(
  trx: Knex.Transaction, tenant: string, user: IUser, submissionId: string, lockForReply = false,
): Promise<ServiceRequestLinkedTicketPublicView['ticket'] | null> {
  if (user.tenant !== tenant || user.is_inactive || !isClientUserType(user.user_type) || !isUuidShaped(submissionId)) {
    return null;
  }

  const scope = await createServiceRequestReadScope(trx, tenant, user);
  if (!scope.contactVisibility) return null;

  const db = tenantDb(trx, tenant);
  const query = db.table('service_request_submissions as submission').where('submission.submission_id', submissionId);
  joinServiceRequestLinkedTicket(db, query, 'inner');
  if (lockForReply) query.forUpdate('submission', 'ticket');
  const authorizedRows = await selectReadableServiceRequests<ServiceRequestAuthorizationRow & Partial<LinkedTicketFields>>(trx, scope, query, {
    columns: [
      'submission.submission_id', 'submission.contact_id', 'submission.client_id',
      'submission.requester_user_id', 'submission.submitted_by_user_id', ...linkedTicketColumns,
    ],
    limit: 1,
  });
  const [row] = await withLatestPublicReplyTimes(trx, tenant, authorizedRows);
  if (!isUuidShaped(row?.created_ticket_id)) return null;

  return {
    ticket_id: row.created_ticket_id,
    ticket_number: row.ticket_number ?? null,
    ticket_status_id: row.ticket_status_id ?? null,
    ticket_status_name: row.ticket_status_name ?? null,
    ticket_status_is_closed: row.ticket_status_is_closed ?? null,
    ticket_updated_at: row.ticket_updated_at ?? null,
  };
}

export async function loadServiceRequestLinkedTicketPublicView(
  trx: Knex.Transaction, tenant: string, user: IUser, submissionId: string,
): Promise<ServiceRequestLinkedTicketPublicView | null> {
  const ticket = await resolveServiceRequestLinkedTicket(trx, tenant, user, submissionId);
  if (!ticket) return null;

  const ticketId = ticket.ticket_id;
  const rows = await loadPortalPublicTicketComments(trx, tenant, ticketId);
  const liveComments = rows.filter(comment => !comment.deleted_at);
  const authorIds = [...new Set(liveComments.flatMap(comment => comment.user_id ? [comment.user_id] : []))];
  const commentIds = liveComments.flatMap(comment => comment.comment_id ? [comment.comment_id] : []);
  const db = tenantDb(trx, tenant);
  const attachments = db.table('ticket_comment_attachments as a')
    .where({ 'a.ticket_id': ticketId, 'a.state': 'attached', 'd.is_client_visible': true })
    .whereIn('a.comment_id', commentIds);
  db.tenantJoin(attachments, 'documents as d', 'd.document_id', 'a.document_id');
  const [users, documents, canViewTicketLink, canReply] = await Promise.all([
    authorIds.length ? portalConversationUsers(trx, tenant).whereIn('u.user_id', authorIds) : [],
    commentIds.length ? attachments.select<IDocument[]>('d.*').orderBy('d.document_name') : [],
    canOpenTicketInPortalTicketsSurface(trx, tenant, user.user_id, ticketId),
    hasPermission(user, 'ticket', 'update', trx),
  ]);
  const { conversations } = await projectPortalTicketConversation(trx, tenant, rows.map(row =>
    row.deleted_at ? { ...row, user_id: null, contact_id: null, metadata: null } : row
  ), users);
  const authorizedDocuments = await authorizeAndRedactDocuments(trx, tenant, user, documents, undefined, undefined, {
    allowServiceRequestCommentAttachments: true,
  });

  return {
    ticket,
    conversations: conversations.map(({ metadata: _metadata, bundle_mirror_source: _source, ...comment }) => comment),
    documents: authorizedDocuments.map(({
      document_id, document_name, file_id, mime_type, file_size, type_id, order_number,
    }) => projectClientTicketDocument({ document_id, document_name, file_id, mime_type, file_size, type_id, order_number })),
    can_view_ticket_link: canViewTicketLink,
    can_reply: canReply,
  };
}
