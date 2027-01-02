'use server';

import { canWriteTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { writeClientTicketComment } from '@alga-psa/client-portal/lib/clientTicketCommentWriter.server';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { isUuidShaped } from '@alga-psa/validation';
import {
  loadServiceRequestLinkedTicketPublicView,
  resolveServiceRequestLinkedTicket,
} from '../../../../lib/service-requests/clientLinkedTicket.server';
import { createServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import {
  listClientServiceRequestSubmissions,
  getClientServiceRequestSubmissionDetail,
  type ServiceRequestClientSubmissionListRow,
  type ServiceRequestClientSubmissionDetail,
} from '../../../../lib/service-requests';

export const listMyServiceRequestSubmissionsAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext
): Promise<ServiceRequestClientSubmissionListRow[]> => {
  if (!isClientUserType(currentUser.user_type)) {
    return [];
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const readScope = await createServiceRequestReadScope(trx, tenant, currentUser);
    return listClientServiceRequestSubmissions(trx, tenant, readScope);
  });
});

export const getMyServiceRequestSubmissionDetailAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  submissionId: string
): Promise<ServiceRequestClientSubmissionDetail | null> => {
  if (!isClientUserType(currentUser.user_type) || !isUuidShaped(submissionId)) {
    return null;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const readScope = await createServiceRequestReadScope(trx, tenant, currentUser);
    return getClientServiceRequestSubmissionDetail(trx, tenant, readScope, submissionId);
  });
});

export const getMyServiceRequestLinkedTicketAction = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  submissionId: string,
) => {
  if (!isClientUserType(user.user_type) || !isUuidShaped(submissionId)) return null;
  try {
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, trx => loadServiceRequestLinkedTicketPublicView(trx, tenant, user, submissionId));
  } catch (error) {
    console.error('Failed to load Service Request conversation', error);
    return null;
  }
});

function hasSerializedReplyContent(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  try {
    const blocks: unknown = JSON.parse(content);
    return Array.isArray(blocks) && hasEditorContent(blocks);
  } catch {
    return false;
  }
}

export const addMyServiceRequestCommentAction = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  submissionId: string,
  content: string,
  parentCommentId?: string,
) => {
  const unavailable = () => actionError(
    'This request conversation is unavailable.',
    'client-portal/service-requests:submissionDetail.conversationUnavailable',
  );
  if (!isClientUserType(user.user_type) || !isUuidShaped(submissionId)) return unavailable();
  if (parentCommentId !== undefined && !isUuidShaped(parentCommentId)) return unavailable();
  if (!hasSerializedReplyContent(content)) {
    return actionError('Enter a reply.', 'client-portal/service-requests:submissionDetail.replyEmpty');
  }

  try {
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async trx => {
      const ticket = await resolveServiceRequestLinkedTicket(trx, tenant, user, submissionId, true);
      if (!ticket) return unavailable();
      if (!await hasPermission(user, 'ticket', 'update', trx)) {
        return permissionError('Insufficient permissions to add comments', 'common:errors.permissions.tickets.addComments');
      }
      if (!await canWriteTicket(trx, tenant, user.user_id, ticket.ticket_id, {
        allowServiceRequestSubmissionLink: true,
        serviceRequestSubmissionId: submissionId,
        requireUpdatePermission: true,
      })) return unavailable();
      const written = await writeClientTicketComment(trx, tenant, user, ticket.ticket_id, content, parentCommentId, {
        requireServedParent: true,
      });
      if (!written) return unavailable();
      await tenantDb(trx, tenant).table('tickets').where({ ticket_id: ticket.ticket_id })
        .update({ updated_at: trx.fn.now(), updated_by: user.user_id });
      return true as const;
    });
  } catch (error) {
    console.error('Failed to post Service Request reply', error);
    return actionError('Could not post your reply.', 'client-portal/service-requests:submissionDetail.replyFailed');
  }
});
