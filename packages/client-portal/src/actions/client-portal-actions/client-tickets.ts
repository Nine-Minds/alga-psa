'use server'

import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { publishCommentEvent } from '@alga-psa/db/commentEventRegistry';
import { buildTicketCommentAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { publishTicketTransitionsAfterCommit } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { loadPortalTicketExternalLinks } from '../../lib/portalTicketExternalLinks';
import { commentAudienceVisibleSql, mainStreamCommentSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import { isBoardFieldRuleError } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { persistCommentPublication } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { applyCommentResponseState } from '@alga-psa/shared/lib/tickets/responseState';
import { ticketStatusClockPatch } from '@alga-psa/shared/lib/ticketStatusClock';
import { mailboxOwnerReplyAuthorName } from '@alga-psa/shared/lib/tickets/mailboxOwnerReply';
import { restrictTicketCallDocuments } from '@alga-psa/shared/lib/ticketCallArtifacts';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal ticket actions intentionally compose ticketing feature APIs for client-facing workflows. */

import { registerAfterCommit } from '@alga-psa/db';
import Comment from '@alga-psa/tickets/models/comment';
import { canWriteAttachmentTicket, reconcileCommentAttachments, filterReadableCommentAttachments, withdrawCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import { redactCommentForClient, tombstoneCommentForClient } from '@alga-psa/tickets/lib/commentVisibility';
import { isUuidShaped, validateData } from '@alga-psa/validation';
import { COMMENT_RESPONSE_SOURCES, IComment, IStatus, ITicket, TICKET_ORIGINS } from '@alga-psa/types';
import { isClientUserType, isInteractiveUserType } from '@alga-psa/types';
import { IUser } from '@alga-psa/types';
import { z } from 'zod';
import { Knex } from 'knex';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { TicketModel, CreateTicketInput } from '@shared/models/ticketModel';
import { ServerEventPublisher } from '@alga-psa/event-bus';
import { ServerAnalyticsTracker } from '@alga-psa/analytics';
import { createTenantKnex, getConnection, tenantDb, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent, publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildPortalTicketReopenedPayload,
  buildTicketClosedPayload,
  buildTicketUpdatedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { actionError, actionErrorFromValidationIssue, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionMessageParams, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { enforceTicketCloseRules } from '@alga-psa/tickets/lib/validateTicketClosure';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@shared/lib/ticketActivity';
import { maybeReopenBundleMasterFromChildReply, revertBundlePropagationForChild } from '@alga-psa/tickets/actions/ticketBundleUtils';
import {
  applyTicketVisibilityFilter,
  getTicketOrigin,
  parseTicketStatusFilterValue,
} from '@alga-psa/tickets/lib';
import { getClientContactVisibilityContext } from '@alga-psa/tickets/lib/clientPortalVisibility.server';
import {
  applyAssetVisibilityFilter,
  extractActiveWatcherContactIds,
  ticketMatchesVisibility,
} from '@alga-psa/authorization/portal/visibility';
import { resolveAssetBillingProfileId } from '@shared/models/assetBillingProfileModel';
import { publishTicketUpdate } from '@alga-psa/tickets/lib/liveUpdates';
import { getUserAvatarUrlsBatchAction, getContactAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { coManagedRefusalMessageKey, isCoManagedLifecycleError } from '@alga-psa/licensing/lifecycle-error';
import { projectClientTicketDetail, projectClientTicketDocument, projectClientTicketList, type ClientTicketDetailResponse, type ClientTicketDocument, type ClientTicketListResponse } from './clientTicketProjection';

const clientTicketSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  priority_id: z.string(),
  board_id: z.string().optional(),
  asset_id: z.string().guid().optional(),
});

// Pasted description images can only be uploaded once the ticket exists, so the
// rewritten description comes back in a second call validated the same way.
const clientTicketDescriptionSchema = clientTicketSchema.pick({ description: true });

const VISIBILITY_NOT_FOUND_ERROR =
  'Visibility group assignment is invalid for this contact.';

async function loadUserAvatarUrls(userIds: Array<string | null | undefined>, tenant: string): Promise<Map<string, string | null>> {
  const uniqueIds = [...new Set(userIds.filter((userId): userId is string => Boolean(userId)))];
  if (uniqueIds.length === 0) return new Map();

  try {
    return await getUserAvatarUrlsBatchAction(uniqueIds, tenant);
  } catch {
    return new Map(uniqueIds.map((userId) => [userId, null]));
  }
}

function ticketAvatarUserIds(ticket: Record<string, any>): string[] {
  return [ticket.assigned_to, ...(ticket.additional_agents ?? []).map((agent: any) => agent.user_id)]
    .filter((userId): userId is string => typeof userId === 'string' && userId.length > 0);
}

function avatarUrlFromJoinedUser(user: Record<string, any>): string | null {
  if (typeof user.avatar_file_id !== 'string' || !user.avatar_mime_type?.startsWith('image/')) return null;
  const timestamp = user.avatar_updated_at ? new Date(user.avatar_updated_at).getTime() : 0;
  return `/api/documents/view/${user.avatar_file_id}?t=${timestamp}`;
}

export type ClientTicketActionError = ActionMessageError | ActionPermissionError;
export type ClientTicketActionResult<T> = T | ClientTicketActionError;

class ExpectedClientTicketActionError extends Error {
  constructor(
    message: string,
    readonly kind: 'action' | 'permission' = 'action',
    /** Carried through to the returned payload so the boundary can localize it. */
    readonly messageKey?: string,
    readonly messageParams?: ActionMessageParams,
  ) {
    super(message);
    this.name = 'ExpectedClientTicketActionError';
  }
}

function expectedClientTicketActionError(
  message: string,
  messageKey?: string,
  messageParams?: ActionMessageParams,
): ExpectedClientTicketActionError {
  return new ExpectedClientTicketActionError(message, 'action', messageKey, messageParams);
}

function zodErrorMessage(error: z.ZodError): {
  message: string;
  messageKey?: string;
  messageParams?: ActionMessageParams;
} {
  const firstIssue = error.issues[0];
  if (!firstIssue) {
    return { message: 'Invalid ticket data', messageKey: 'client-portal:errors.tickets.invalidData' };
  }

  const localized = actionErrorFromValidationIssue(firstIssue) as unknown as {
    actionError: string;
    messageKey?: string;
    messageParams?: ActionMessageParams;
  };
  return {
    message: localized.actionError,
    messageKey: localized.messageKey,
    messageParams: localized.messageParams,
  };
}

function toClientTicketActionError(error: unknown): ClientTicketActionError | null {
  if (error instanceof ExpectedClientTicketActionError) {
    return error.kind === 'permission'
      ? permissionError(error.message, error.messageKey, error.messageParams)
      : actionError(error.message, error.messageKey, error.messageParams);
  }

  // R6: the create funnel refused a priority that does not fit the requested board. The requester
  // chose the value, so the refusal is theirs to see and correct.
  if (isBoardFieldRuleError(error)) {
    return actionError(error.message, error.messageKey, error.messageParams);
  }

  // By name, not `instanceof`: the shared ownership module can be bundled more than once.
  if ((error as { name?: unknown } | null)?.name === 'TicketContactClientMismatchError') {
    return actionError(
      'The selected contact does not belong to the ticket client',
      'client-portal:errors.tickets.contactClientMismatch',
    );
  }

  // Write admission refused a co-managed workspace's write: an expected outcome, not a server fault.
  if (isCoManagedLifecycleError(error)) {
    return actionError(error.message, coManagedRefusalMessageKey(error));
  }

  return null;
}

function ticketNotFoundError(): ClientTicketActionError {
  return actionError('Ticket not found or access denied', 'client-portal:errors.tickets.notFoundOrDenied');
}

function expectedOrThrow(error: unknown, logMessage: string): ClientTicketActionError {
  const expected = toClientTicketActionError(error);
  if (expected) {
    return expected;
  }

  console.error(logMessage, error);
  throw error;
}

function clientPortalUserIdOrError(user: { user_id?: string | null; user_type?: string | null }): string | ClientTicketActionError {
  if (!user.user_id) {
    return permissionError('User ID not found in session', 'common:errors.auth.userIdNotFound');
  }

  if (!isClientUserType(user.user_type)) {
    return permissionError('Access denied: Client portal actions are restricted to client users', 'common:errors.auth.clientPortalOnly');
  }

  return user.user_id;
}

async function resolvePortalVisibility(
  trx: Knex.Transaction,
  tenant: string,
  userId: string
) {
  const userRecord = await tenantDb(trx, tenant).table('users')
    .where({
      user_id: userId
    })
    .first();

  if (!userRecord?.contact_id) {
    throw expectedClientTicketActionError('User not associated with a contact');
  }

  const visibility = await getClientContactVisibilityContext(trx, tenant, userRecord.contact_id);
  return { userRecord, visibility };
}

function isSharedWithMyGroups(
  ticket: { contact_group_id?: string | null },
  visibility: { visibilityGroupIds: string[] }
): boolean {
  return Boolean(ticket.contact_group_id && visibility.visibilityGroupIds.includes(ticket.contact_group_id));
}

async function resolveVisibleTicket(
  trx: Knex.Transaction,
  tenant: string,
  userContactId: string,
  ticketId: string
) {
  const visibility = await getClientContactVisibilityContext(trx, tenant, userContactId);

  const ticket = await tenantDb(trx, tenant).table('tickets as t')
    .select(
      't.ticket_id', 't.client_id', 't.board_id', 't.contact_name_id', 't.billing_profile_id',
      't.attributes', 't.is_closed', 't.category_id', 't.subcategory_id', 't.priority_id',
      't.assigned_to', 't.status_id', 't.response_state', 't.tenant', 't.master_ticket_id',
    )
    .where({
      't.ticket_id': ticketId,
      't.client_id': visibility.clientId
    })
    .modify((queryBuilder: Knex.QueryBuilder) => {
      // FR-E7b: deliberately WITHOUT `sharedWorkspaceTickets`. This is the gate
      // for commenting, editing, deleting and status changes; a shared-workspace
      // colleague reads those tickets but may not touch them unless they are the
      // requester, a watcher or in the ticket's contact group, which this filter
      // still admits.
      applyTicketVisibilityFilter(queryBuilder, visibility, { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id' });
    })
    .first();

  if (!ticket) {
    throw expectedClientTicketActionError(
      'Ticket not found or access denied',
      'client-portal:errors.tickets.notFoundOrDenied',
    );
  }

  return ticket;
}

export const getClientTickets = withAuth(async (user, { tenant }, status: string): Promise<ClientTicketActionResult<ClientTicketListResponse[]>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canRead = await hasPermission(userForPermission, 'ticket', 'read', db);
    if (!canRead) {
      return permissionError('Insufficient permissions to view tickets', 'common:errors.permissions.tickets.read');
    }

    const parsedStatusFilter = parseTicketStatusFilterValue(status);

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      const { visibility } = await resolvePortalVisibility(trx, tenant, userId);
      const scopedDb = tenantDb(trx, tenant);
      const additionalAgentCountSubquery = scopedDb
        .table('ticket_resources as tr')
        .whereRaw('tr.ticket_id = t.ticket_id')
        .whereNotNull('tr.additional_user_id')
        .select(trx.raw('COUNT(*)::int'))
        .as('additional_agent_count');
      const additionalAgentsSubquery = scopedDb.table('ticket_resources as tr2');
      scopedDb.tenantJoin(additionalAgentsSubquery, 'users as uu', 'tr2.additional_user_id', 'uu.user_id');
      additionalAgentsSubquery
        .whereRaw('tr2.ticket_id = t.ticket_id')
        .select(trx.raw("COALESCE(json_agg(json_build_object('user_id', uu.user_id, 'name', CONCAT(uu.first_name, ' ', uu.last_name), 'role', 'staff')), '[]'::json)"))
        .as('additional_agents');

      const canReadOrigins = await canSearchTicketOrigins(trx, tenant, userForPermission);
      const sourceNumber = canReadOrigins ? scopedDb.table('external_entity_links as origin')
        .select('origin.external_id')
        .whereRaw('origin.tenant = t.tenant')
        .whereRaw('origin.entity_id = t.ticket_id')
        .where({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin', 'origin.portal_visible': true })
        .as('source_ticket_number') : trx.raw('NULL as source_ticket_number');
      let query = scopedDb.table('tickets as t');
      scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'boards as c', 't.board_id', 'c.board_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'users as u', 't.entered_by', 'u.user_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'teams as tm', 't.assigned_team_id', 'tm.team_id', { type: 'left' });
      scopedDb.tenantJoin(query, 'client_portal_visibility_groups as cg', 't.contact_group_id', 'cg.group_id', {
        type: 'left', on: (join) => join.andOn('cg.client_id', '=', 't.client_id'),
      });

      query = query.select(
        't.ticket_id',
        't.ticket_number',
        't.title',
        't.url',
        't.board_id',
        't.client_id',
        't.contact_name_id',
        't.status_id',
        't.category_id',
        't.subcategory_id',
        't.assigned_to',
        't.assigned_team_id',
        't.tenant',
        't.entered_at',
        't.updated_at',
        't.closed_at',
        't.due_date',
        't.priority_id',
        't.response_state',
        's.name as status_name',
        'p.priority_name',
        'p.color as priority_color',
        'c.board_name',
        'cat.category_name',
        db.raw("CONCAT(u.first_name, ' ', u.last_name) as entered_by_name"),
        db.raw("CONCAT(au.first_name, ' ', au.last_name) as assigned_to_name"),
        'tm.team_name as assigned_team_name',
        't.contact_group_id',
        'cg.name as contact_group_name',
        sourceNumber,
        additionalAgentCountSubquery,
        additionalAgentsSubquery.as('additional_agents')
      )
      .where({
        't.client_id': visibility.clientId
      });

      applyTicketVisibilityFilter(query, visibility, { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' } });

    // Filter by status
    if (parsedStatusFilter.kind === 'all') {
      // No filter, show all tickets
    } else if (parsedStatusFilter.kind === 'open') {
      query = query.where('s.is_closed', false);
    } else if (parsedStatusFilter.kind === 'closed') {
      query = query.where('s.is_closed', true);
    } else if (parsedStatusFilter.kind === 'name') {
      query = query.where('s.name', parsedStatusFilter.statusName);
    } else if (parsedStatusFilter.kind === 'id') {
      query = query.where('t.status_id', parsedStatusFilter.statusId);
    }

      const tickets = await query.orderBy('t.entered_at', 'desc') as any[];

      return tickets.map((ticket) => ({ ...ticket, shared_with_my_groups: isSharedWithMyGroups(ticket, visibility) }));
    }) as any[];

    const avatarUrls = await loadUserAvatarUrls(result.flatMap((ticket: any) => ticketAvatarUserIds(ticket)), tenant);
    return result.map((ticket: any) => {
      const agents = (ticket.additional_agents ?? []).map((agent: any) => ({
        name: agent.name,
        role: 'staff' as const,
        avatar_url: avatarUrls.get(agent.user_id) ?? null,
      }));
      const assignedAvatar = ticket.assigned_to ? avatarUrls.get(ticket.assigned_to) ?? null : null;
      return projectClientTicketList({ ...ticket, additional_agents: agents, assigned_to_avatar_url: assignedAvatar });
    });
  } catch (error) {
    return expectedOrThrow(error, 'Failed to fetch client tickets:');
  }
});

/** Whether the signed-in contact is in any contact group; the ticket list offers its group filter only then. */
export const isInClientContactGroup = withAuth(async (user, { tenant }): Promise<ClientTicketActionResult<boolean>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    const db = await getConnection(tenant);
    if (!await hasPermission(user, 'ticket', 'read', db)) {
      return permissionError('Insufficient permissions to view tickets', 'common:errors.permissions.tickets.read');
    }

    const scopedDb = tenantDb(db, tenant);
    const query = scopedDb.table('users as u');
    scopedDb.tenantJoin(query, 'contacts as ct', 'u.contact_id', 'ct.contact_name_id');
    scopedDb.tenantJoin(query, 'client_portal_visibility_group_contacts as cgc', 'ct.contact_name_id', 'cgc.contact_name_id');
    scopedDb.tenantJoin(query, 'client_portal_visibility_groups as cg', 'cgc.group_id', 'cg.group_id', {
      on: (join) => join.andOn('cg.client_id', '=', 'ct.client_id'),
    });
    return Boolean(await query.where('u.user_id', userId).first('cg.group_id'));
  } catch (error) {
    return expectedOrThrow(error, 'Failed to check contact group membership:');
  }
});

export const getClientTicketDetails = withAuth(async (user, { tenant }, ticketId: string): Promise<ClientTicketActionResult<ClientTicketDetailResponse>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canRead = await hasPermission(userForPermission, 'ticket', 'read', db);
    if (!canRead) {
      return permissionError('Insufficient permissions to view ticket details', 'common:errors.permissions.tickets.readDetails');
    }
    const canUpdateComments = await hasPermission(userForPermission, 'ticket', 'update', db);

    // A malformed id gets the same response as a hidden ticket, and never reaches the database.
    if (!isUuidShaped(ticketId)) {
      return ticketNotFoundError();
    }

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      const { visibility } = await resolvePortalVisibility(trx, tenant, userId);
      const scopedDb = tenantDb(trx, tenant);

      // Get ticket details with related data
      const ticketAdditionalAgentsSubquery = scopedDb.table('ticket_resources as tr2');
      scopedDb.tenantJoin(ticketAdditionalAgentsSubquery, 'users as uu', 'tr2.additional_user_id', 'uu.user_id');
      ticketAdditionalAgentsSubquery
        .whereRaw('tr2.ticket_id = t.ticket_id')
        .select(trx.raw("COALESCE(json_agg(json_build_object('user_id', uu.user_id, 'name', CONCAT(uu.first_name, ' ', uu.last_name), 'role', 'staff')), '[]'::json)"));

      const ticketQuery = scopedDb.table('tickets as t');
      scopedDb.tenantJoin(ticketQuery, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      scopedDb.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      scopedDb.tenantJoin(ticketQuery, 'users as u_creator', 't.entered_by', 'u_creator.user_id', { type: 'left' });
      scopedDb.tenantJoin(ticketQuery, 'users as u_assignee', 't.assigned_to', 'u_assignee.user_id', { type: 'left' });
      scopedDb.tenantJoin(ticketQuery, 'teams as tm', 't.assigned_team_id', 'tm.team_id', { type: 'left' });
      scopedDb.tenantJoin(ticketQuery, 'client_portal_visibility_groups as cg', 't.contact_group_id', 'cg.group_id', {
        type: 'left', on: (join) => join.andOn('cg.client_id', '=', 't.client_id'),
      });
      ticketQuery
        .select(
          't.ticket_id', 't.ticket_number', 't.title', 't.url', 't.board_id', 't.client_id',
          't.contact_name_id', 't.status_id', 't.category_id', 't.subcategory_id',
          't.entered_at', 't.updated_at', 't.closed_at', 't.due_date', 't.response_state',
          't.priority_id', 't.assigned_to', 't.assigned_team_id', 't.tenant', 't.billing_profile_id', 't.attributes',
          't.is_closed', 't.email_metadata', 't.source', 't.ticket_origin',
          's.name as status_name',
          'p.priority_name',
          'p.color as priority_color',
          'u_creator.user_type as entered_by_user_type',
          db.raw("CONCAT(u_assignee.first_name, ' ', u_assignee.last_name) as assigned_to_name"),
          'tm.team_name as assigned_team_name',
          't.contact_group_id',
          'cg.name as contact_group_name',
          ticketAdditionalAgentsSubquery.as('additional_agents')
        )
        .where({
          't.ticket_id': ticketId,
          't.client_id': visibility.clientId
        })
        .modify((ticketQuery: Knex.QueryBuilder) => {
          applyTicketVisibilityFilter(ticketQuery, visibility, { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' } });
        })
        .first();

      const documentsQuery = scopedDb.table('documents as d').select(
        'd.document_id', 'd.document_name', 'd.type_id', 'da.entity_id as ticket_id',
        'd.order_number', 'd.entered_at', 'd.updated_at', 'd.file_id', 'd.mime_type',
        'd.file_size', 'd.folder_path', 'd.is_client_visible',
      );
      scopedDb.tenantJoin(documentsQuery, 'document_associations as da', 'd.document_id', 'da.document_id');
      await restrictTicketCallDocuments(documentsQuery, scopedDb, ticketId);
      documentsQuery.where({
        'da.entity_id': ticketId,
        'da.entity_type': 'ticket',
        'd.is_client_visible': true,
      });

      // Only derive involved-user ids from comments the contact can actually
      // see — internal-only commenters must not be enumerated here. Comment
      // visibility mirrors the thread root (Comment model enforces replies
      // match thread visibility), so the comment flag alone is sufficient.
      const commentUserIdsSubquery = scopedDb.table('comments as c');
      scopedDb.tenantJoin(commentUserIdsSubquery, 'comment_threads as cut', 'c.thread_id', 'cut.thread_id', { type: 'left' });
      scopedDb.tenantJoin(commentUserIdsSubquery, 'comments as cur', 'cur.comment_id', 'cut.root_comment_id', { type: 'left' });
      commentUserIdsSubquery
        .select('c.user_id')
        .where('c.ticket_id', ticketId)
        .where('c.is_internal', false)
        // Named conversations are not part of the portal's stream, nor are their authors.
        .whereRaw('?', [mainStreamThreadSql(trx, 'cut')])
        // Same audience predicate as the conversation read below: only requester-audience authors.
        .whereRaw('?', [commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, { thread: 'cut', root: 'cur', comment: 'c', ownerTenant: 'c.tenant' })])
        // Do not enumerate authors of scheduled/canceled comments before
        // publication — mirror the conversations query's publish_state gate.
        .where('c.publish_state', 'published');
      const assignedUserIdSubquery = scopedDb.table('tickets as assigned_ticket')
        .select('assigned_ticket.assigned_to')
        .where('assigned_ticket.ticket_id', ticketId);
      const additionalUserIdsSubquery = scopedDb.table('ticket_resources as tr')
        .select('tr.additional_user_id')
        .where('tr.ticket_id', ticketId);

      const usersQuery = scopedDb.table('users as u')
        .distinct(
          'u.user_id',
          'u.first_name',
          'u.last_name',
          'u.contact_id',
          'u.user_type',
          'd.file_id as avatar_file_id',
          'ef.mime_type as avatar_mime_type',
          'd.updated_at as avatar_updated_at'
        );
      scopedDb.tenantJoin(usersQuery, 'document_associations as da', 'da.entity_id', 'u.user_id', {
        type: 'left',
        on: (join) => {
          join.andOn('da.entity_type', '=', trx.raw('?', ['user']));
          join.andOn('da.is_entity_logo', '=', trx.raw('?', [true]));
        },
      });
      scopedDb.tenantJoin(usersQuery, 'documents as d', 'd.document_id', 'da.document_id', { type: 'left' });
      scopedDb.tenantJoin(usersQuery, 'external_files as ef', 'd.file_id', 'ef.file_id', { type: 'left' });
      usersQuery.where(function(this: Knex.QueryBuilder) {
        this.whereIn('u.user_id', commentUserIdsSubquery)
          .orWhereIn('u.user_id', assignedUserIdSubquery)
          .orWhereIn('u.user_id', additionalUserIdsSubquery);
      });

      const linkedAssetsQuery = scopedDb.table('asset_associations as aa');
      scopedDb.tenantJoin(linkedAssetsQuery, 'assets as a', 'aa.asset_id', 'a.asset_id');
      linkedAssetsQuery
        .where({
          'aa.entity_id': ticketId,
          'aa.entity_type': 'ticket',
          'a.client_id': visibility.clientId,
        })
        .select<Array<{
          asset_id: string;
          name: string;
          asset_tag: string | null;
          asset_type: string | null;
          relationship_type: string | null;
        }>>(
          'a.asset_id',
          'a.name',
          'a.asset_tag',
          'a.asset_type',
          'aa.relationship_type',
        );

      // Portal contacts must never receive MSP-internal notes. A comment is
      // hidden when its own is_internal flag is set or when it belongs to an
      // internal thread (comment_threads.is_internal carries the thread root's
      // flag — the same "internal thread" definition the MSP thread tabs use
      // in buildTicketThreadTabState).
      const conversationsQuery = scopedDb.table('comments');
      scopedDb.tenantJoin(conversationsQuery, 'comment_threads as ct', 'comments.thread_id', 'ct.thread_id', { type: 'left' });
      scopedDb.tenantJoin(conversationsQuery, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
      // Read-time bundle provenance. Only the source comment id is selected:
      // a bundle can span clients, so the portal must never learn (or be able
      // to follow a link to) the master ticket.
      scopedDb.tenantJoin(conversationsQuery, 'ticket_bundle_mirrors as bm', 'comments.comment_id', 'bm.child_comment_id', { type: 'left' });
      conversationsQuery
        .select('comments.*',
          // Keep microseconds when the conversation reorders historical comments;
          // a distinct alias avoids duplicating `created_at` alongside `comments.*` under Citus.
          trx.raw(`to_char(?? AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ??`, ['comments.created_at', 'created_at_iso']),
          'bm.source_comment_id as bundle_mirror_source_comment_id')
        .where({
          'comments.ticket_id': ticketId,
          'comments.is_internal': false,
          // Scheduled comments are an MSP-only draft state.  Keep this in the
          // query (rather than the UI) so portal callers cannot infer them.
          'comments.publish_state': 'published',
        })
        .where(function (this: Knex.QueryBuilder) {
          this.whereNull('ct.is_internal')
            .orWhere('ct.is_internal', false);
        })
        .whereRaw('?', [mainStreamThreadSql(trx, 'ct')])
        // Audience is an additional restriction (never a grant): thread, root and comment flags must
        // agree on `requester`, so a damaged or relabelled row can only narrow what the portal sees.
        .whereRaw('?', [commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, { thread: 'ct', root: 'rc', comment: 'comments', ownerTenant: 'comments.tenant' })])
        .orderBy('comments.created_at', 'asc');

      const [ticket, conversations, documents, users, linkedAssets] = await Promise.all([
        ticketQuery,

        // Get conversations (client-visible comments only)
        conversationsQuery,

        // Get client-visible documents only
        documentsQuery,

        // Get all users involved in the ticket, including avatar file_id
        // This includes users who have commented OR are assigned to the ticket
        usersQuery,

        // Linked assets (asset_associations -> assets) scoped to the requester's client.
        linkedAssetsQuery
      ]);

      // Never fetch link data until the existing client/board/contact ticket scope succeeds.
      const portalExternalLinks = ticket ? await loadPortalTicketExternalLinks(trx, tenant, ticketId, userForPermission) : [];
      /**
       * FR-E7b: a shared-workspace colleague may read an open ticket about the
       * hot desk, but it is not theirs to comment on or close — the write
       * paths resolve the ticket without the workspace clause and would refuse
       * them with "Ticket not found". The read says so up front.
       */
      const ticketRow = ticket as unknown as Record<string, any> | undefined;
      const canInteract = ticketRow
        ? ticketMatchesVisibility(
            {
              clientId: ticketRow.client_id,
              boardId: ticketRow.board_id,
              contactId: ticketRow.contact_name_id,
              billingProfileId: ticketRow.billing_profile_id ?? null,
              watcherContactIds: extractActiveWatcherContactIds(ticketRow.attributes),
              contactGroupId: ticketRow.contact_group_id ?? null,
            },
            visibility
          )
        : false;
      return {
        ticket: ticketRow ? { ...ticketRow, shared_with_my_groups: isSharedWithMyGroups(ticketRow, visibility) } : undefined,
        canInteract,
        portalExternalLinks,
        conversations,
        // documents has no client_id after associations were normalized. The
        // ticket relationship comes from document_associations; client_id is
        // inherited only from the already-authorized ticket row.
        documents: await filterReadableCommentAttachments(trx, tenant, user, documents),
        users,
        linkedAssets,
      };
    }) as any;

    if (!result.ticket) {
      return ticketNotFoundError();
    }

    // `usersQuery` already joins the avatar document for every commenter,
    // assignee and additional agent. Use that row rather than issuing another
    // association lookup for each ticket view.
    const userAvatarUrls = new Map<string, string | null>(result.users.map((u: any) => [
      u.user_id,
      u.user_type === 'internal' ? avatarUrlFromJoinedUser(u) : null,
    ]));
    const contactIds: string[] = [...new Set<string>(result.users
      .filter((u: any) => u.user_type === 'client' && typeof u.contact_id === 'string')
      .map((u: any) => u.contact_id as string))];
    let contactAvatarUrls = new Map<string, string | null>();
    if (contactIds.length > 0) {
      try {
        contactAvatarUrls = await getContactAvatarUrlsBatchAction(contactIds, tenant);
      } catch {
        contactAvatarUrls = new Map<string, string | null>(contactIds.map((contactId) => [contactId, null]));
      }
    }

    // Create user map, including avatar URLs
    const usersWithAvatars = await Promise.all(result.users.map(async (userRecord: any) => {
      let avatarUrl: string | null = userAvatarUrls.get(userRecord.user_id) ?? null;

      // For client users, get their contact avatar
      if (userRecord.user_type === 'client') {
        avatarUrl = contactAvatarUrls.get(userRecord.contact_id) ?? null;
      }

      const userData = { ...userRecord };
      delete userData.avatar_file_id;
      delete userData.avatar_mime_type;
      delete userData.avatar_updated_at;
      delete userData.contact_id;
      return {
        ...userData,
        avatarUrl,
      };
    }));

    const userMap = usersWithAvatars.reduce((acc, userRecord) => ({
      ...acc,
      [userRecord.user_id]: {
        first_name: userRecord.first_name,
        last_name: userRecord.last_name,
        user_id: userRecord.user_id,
        user_type: userRecord.user_type,
        avatarUrl: userRecord.avatarUrl
      }
    }), {} as Record<string, { user_id: string; first_name: string; last_name: string; user_type: string; avatarUrl: string | null }>);

    const commentContactIds = Array.from(
      new Set(
        (result.conversations as Array<{ contact_id?: string | null }>)
          .map((comment) => comment.contact_id)
          .filter((contactId): contactId is string => Boolean(contactId))
      )
    );

    const commentContacts = commentContactIds.length > 0
      ? await tenantDb(db, tenant).table('contacts')
        .select('contact_name_id', 'full_name')
        .whereIn('contact_name_id', commentContactIds)
      : [];

    const contactMap = commentContacts.reduce((acc, contactRecord) => ({
      ...acc,
      [contactRecord.contact_name_id]: {
        contact_id: contactRecord.contact_name_id,
        full_name: contactRecord.full_name || '',
        avatarUrl: null as string | null,
      }
    }), {} as Record<string, { contact_id: string; full_name: string; avatarUrl: string | null }>);

    const ticketRow = result.ticket as any;
    const agentsWithAvatars = (ticketRow.additional_agents ?? []).map((agent: any) => ({ name: agent.name, role: 'staff' as const, avatar_url: userAvatarUrls.get(agent.user_id) ?? null }));
    const assignedAvatar = ticketRow.assigned_to ? userAvatarUrls.get(ticketRow.assigned_to) ?? null : null;
    const safeTicket = projectClientTicketDetail({ ...ticketRow, additional_agents: agentsWithAvatars, assigned_to_avatar_url: assignedAvatar, ticket_origin: getTicketOrigin(ticketRow), has_original_email: Boolean(ticketRow.email_metadata?.messageId || ticketRow.email_metadata?.originalEmailId) });

    // Every portal comment goes through the shared client projection: deleted rows become an
    // allowlisted tombstone, all others are redacted (scheduling columns, Bcc, metadata.email).
    // Parent masking runs on the projected objects: a reply never points at a parent the portal
    // was not served.
    const rawConversations = result.conversations as Array<Record<string, any>>;
    const servedIds = new Set(rawConversations.map((c) => c.comment_id));
    const conversationsWithProvenance = rawConversations.map((comment) => {
      const { bundle_mirror_source_comment_id, created_at_iso, ...commentRow } = comment;
      if (created_at_iso !== undefined) {
        commentRow.created_at = created_at_iso;
      }
      const projected: Record<string, any> = commentRow.deleted_at
        ? tombstoneCommentForClient(commentRow as any)
        : redactCommentForClient(commentRow as any);
      if (projected.parent_comment_id && !servedIds.has(projected.parent_comment_id)) {
        projected.parent_comment_id = null;
      }
      const authorUser = commentRow.user_id ? userMap[commentRow.user_id] : undefined;
      const authorContact = commentRow.contact_id ? contactMap[commentRow.contact_id] : undefined;
      // A shared mailbox's reply has no user; it is named after the mailbox the client got it from.
      const mailboxAuthorName = !commentRow.user_id && !commentRow.contact_id ? mailboxOwnerReplyAuthorName(commentRow.metadata) : null;
      const safeAuthor = projected.actor_display_name && projected.actor_organization_name
        ? { name: `${projected.actor_display_name} (${projected.actor_organization_name})`, role: 'collaborator' as const, avatarUrl: null }
        : authorUser
        ? { name: `${authorUser.first_name} ${authorUser.last_name}`.trim(), role: authorUser.user_type === 'internal' ? 'staff' as const : isInteractiveUserType(authorUser.user_type) ? 'client' as const : 'service' as const, avatarUrl: authorUser.avatarUrl }
        : authorContact
          ? { name: authorContact.full_name, role: 'contact' as const, avatarUrl: authorContact.avatarUrl }
          : mailboxAuthorName
          ? { name: mailboxAuthorName, role: 'staff' as const, avatarUrl: null }
          : projected.is_system_generated ? { name: 'System', role: 'system' as const, avatarUrl: null } : null;
      const commentWithoutPrivateIdentity = { ...projected };
      delete commentWithoutPrivateIdentity.user_id;
      delete commentWithoutPrivateIdentity.contact_id;
      delete commentWithoutPrivateIdentity.actor_reference_id;
      return {
        ...commentWithoutPrivateIdentity,
        ...(safeAuthor ? { portal_author: safeAuthor } : {}),
        ...(!projected.deleted_at ? {
          portal_can_edit: Boolean(canUpdateComments && result.canInteract && !projected.is_system_generated && !projected.actor_display_name && commentRow.user_id === userId),
          portal_can_delete: Boolean(canUpdateComments && result.canInteract && !projected.is_system_generated && !projected.actor_display_name && commentRow.user_id === userId),
        } : {}),
        bundle_mirror_source: bundle_mirror_source_comment_id
          ? { source_comment_id: bundle_mirror_source_comment_id }
          : null,
      } as IComment & { portal_author?: { name: string; role: 'staff' | 'client' | 'contact' | 'service' | 'collaborator' | 'system'; avatarUrl?: string | null }; portal_can_edit?: boolean; portal_can_delete?: boolean; bundle_mirror_source: { source_comment_id: string } | null };
    });

    return {
      ...safeTicket,
      /** False for a ticket visible only through a shared workspace. */
      can_interact: result.canInteract,
      conversations: conversationsWithProvenance,
      documents: result.documents.map((document: any) => projectClientTicketDocument({
        ...document,
        client_id: ticketRow.client_id,
      })),
      // Linked assets joined from asset_associations; the type is broadened on
      // the consumer side via a small augmentation since ITicketWithDetails
      // doesn't model this today.
      linkedAssets: result.linkedAssets,
      portalExternalLinks: result.portalExternalLinks,
    };
  } catch (error) {
    return expectedOrThrow(error, 'Failed to fetch ticket details:');
  }
});

export const addClientTicketComment = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  content: string,
  isInternal: boolean = false,
  isResolution: boolean = false,
  parentCommentId?: string
): Promise<ClientTicketActionResult<boolean>> => {
  // Client portal contacts can never create internal notes/threads. Force the
  // flag server-side — the portal UI always passes false, but server actions
  // are directly invocable and the caller-supplied value must not be trusted.
  isInternal = false;
  // Marking a resolution is MSP-only; portal callers can never set it.
  isResolution = false;
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canUpdate = await hasPermission(userForPermission, 'ticket', 'update', db);
    if (!canUpdate) {
      return permissionError('Insufficient permissions to add comments', 'common:errors.permissions.tickets.addComments');
    }

    // A malformed id gets the same response as a hidden ticket, and never reaches the database.
    if (!isUuidShaped(ticketId) || (parentCommentId !== undefined && parentCommentId !== null && !isUuidShaped(parentCommentId))) {
      return ticketNotFoundError();
    }

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const userRecord = await tenantDb(trx, tenant).table('users')
        .where({
          user_id: userId
        })
        .first();

      if (!userRecord?.contact_id) {
        throw expectedClientTicketActionError('User not associated with a contact');
      }

      await resolveVisibleTicket(trx, tenant, userRecord.contact_id, ticketId);

      let markdownContent = "";
      try {
        markdownContent = await convertBlockNoteToMarkdown(content);
        console.log("Converted markdown content for client comment:", markdownContent);
      } catch (e) {
        console.error("Error converting client comment to markdown:", e);
        markdownContent = "[Error converting content to markdown]";
      }

      if (parentCommentId) {
        const scopedDb = tenantDb(trx, tenant);
        const parentQuery = scopedDb.table('comments')
          .where({
            'comments.comment_id': parentCommentId,
            'comments.ticket_id': ticketId,
            'comments.is_internal': false,
            'comments.publish_state': 'published',
          })
          .whereNull('comments.deleted_at');
        scopedDb.tenantJoin(parentQuery, 'comment_threads as thread', 'comments.thread_id', 'thread.thread_id', { type: 'left' });
        // Lock the parent comment only, never its thread.
        const parent = await parentQuery.forUpdate('comments')
          .first('comments.comment_id', 'thread.conversation_id as conversation_id');
        // A named conversation's thread is refused as if the parent did not exist.
        if (!parent || parent.conversation_id) throw expectedClientTicketActionError('Parent comment not found');
      }
      const commentId = await Comment.insert(trx, tenant, {
        ticket_id: ticketId,
        parent_comment_id: parentCommentId,
        author_type: 'client',
        note: content,
        is_internal: false,
        is_resolution: isResolution,
        metadata: { responseSource: COMMENT_RESPONSE_SOURCES.CLIENT_PORTAL },
        user_id: userId,
        markdown_content: markdownContent,
      });
      const newComment = await tenantDb(trx, tenant).table('comments').where({ comment_id: commentId }).first();

      let responseStateChanged = false;
      if (!isInternal) {
        // Independent of the response-state tracking setting. Run before
        // applyCommentResponseState so a freshly reopened master receives
        // awaiting_internal in sync_updates mode.
        await maybeReopenBundleMasterFromChildReply(trx, tenant, ticketId, userId);

        const { previousState, newState } = await applyCommentResponseState(trx, {
          tenant,
          ticketId,
          authorType: 'client',
          isInternal: false,
          userId,
        });
        responseStateChanged = newState !== previousState;
      }

      // Publish comment added event
      await publishCommentEvent(trx, 'ticket', {
        tenantId: tenant,
        ticketId,
        commentId: newComment.comment_id,
        userId,
        eventType: 'TICKET_COMMENT_ADDED',
      }, async () => {
        await persistCommentPublication(trx, {
          eventType: 'TICKET_COMMENT_ADDED',
          payload: buildTicketCommentAddedPayload({
            tenantId: tenant,
            occurredAt: newComment.created_at ?? new Date().toISOString(),
            ticketId: ticketId,
            commentId: newComment.comment_id,
            userId,
            comment: {
              content: content,
              author: `${userRecord.first_name} ${userRecord.last_name}`,
              isInternal
            }
          })
        }, publishStoredWorkflowEvent);
      });

      await publishTicketUpdate({
        tenantId: tenant,
        ticketId,
        updatedFields: responseStateChanged ? ['comments', 'response_state'] : ['comments'],
        updatedBy: {
          userId,
          displayName: `${userRecord.first_name || ''} ${userRecord.last_name || ''}`.trim() || user.email || 'Client User',
        },
        updatedAt: newComment.created_at instanceof Date ? newComment.created_at.toISOString() : new Date().toISOString(),
      });
    });

    return true; // Return true to indicate success
  } catch (error) {
    return expectedOrThrow(error, 'Failed to add comment:');
  }
});

export const updateClientTicketComment = withAuth(async (
  user,
  { tenant },
  commentId: string,
  updates: Partial<IComment>
): Promise<ClientTicketActionResult<void>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canUpdate = await hasPermission(userForPermission, 'ticket', 'update', db);
    if (!canUpdate) {
      return permissionError('Insufficient permissions to update comments', 'common:errors.permissions.tickets.updateComments');
    }

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const userRecord = await tenantDb(trx, tenant).table('users')
        .where({
          user_id: userId
        })
        .first();

      if (!userRecord?.contact_id) {
        throw expectedClientTicketActionError('User not associated with a contact');
      }

      // Verify the comment belongs to this user
      const comment = await tenantDb(trx, tenant).table('comments')
        .where({
          comment_id: commentId,
          user_id: userId,
          is_internal: false,
          is_system_generated: false,
        })
        .whereNull('deleted_at')
        .whereNull('actor_display_name')
        .whereRaw('?', [mainStreamCommentSql(trx, 'comments')])
        .first();

      if (!comment) {
        throw expectedClientTicketActionError('Comment not found or not authorized to edit');
      }

      await resolveVisibleTicket(trx, tenant, userRecord.contact_id, comment.ticket_id);

      // Whitelist the editable fields: portal contacts may only revise the
      // note body. Everything else on IComment (ticket_id, user_id,
      // author_type, is_internal, is_resolution, ...) is caller-controlled and
      // must be dropped to prevent mass assignment.
      const updatesWithMarkdown: { note?: string; markdown_content?: string } = {};
      if (updates.note) {
        updatesWithMarkdown.note = updates.note;
        try {
          const markdownContent = await convertBlockNoteToMarkdown(updates.note);
          console.log("Converted markdown content for updated client comment:", markdownContent);
          updatesWithMarkdown.markdown_content = markdownContent;
        } catch (e) {
          console.error("Error converting updated client comment to markdown:", e);
          updatesWithMarkdown.markdown_content = "[Error converting content to markdown]";
        }
      }

      await tenantDb(trx, tenant).table('comments')
        .where({
          comment_id: commentId
        })
        .update({
          ...updatesWithMarkdown,
          updated_at: new Date().toISOString()
          // Removed updated_by as it doesn't exist in the comments table
        });
      await reconcileCommentAttachments(trx, tenant, commentId, userId);

      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: comment.ticket_id,
        updatedFields: ['comments'],
        updatedBy: {
          userId,
          displayName: `${userRecord.first_name || ''} ${userRecord.last_name || ''}`.trim() || user.email || 'Client User',
        },
        updatedAt: new Date().toISOString(),
      });
    });
  } catch (error) {
    return expectedOrThrow(error, 'Failed to update comment:');
  }
});

/**
 * Portal-facing ticket status read. Returns only the statuses a client portal
 * user is allowed to SET for the given board, preserving the board's ordering.
 *
 * Kept separate from the shared `getTicketStatuses` (15 MSP call sites) so MSP
 * behavior cannot change based on caller identity. `currentStatusId` is always
 * included even when it is not selectable, so a ticket parked in a restricted
 * status still renders its current value instead of a blank picker.
 */
export const getClientPortalTicketStatuses = withAuth(async (
  user,
  { tenant },
  boardId: string,
  currentStatusId?: string | null
): Promise<ClientTicketActionResult<IStatus[]>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    const db = await getConnection(tenant);

    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canRead = await hasPermission(userForPermission, 'ticket', 'read', db);
    if (!canRead) {
      return permissionError('Insufficient permissions to view ticket statuses', 'common:errors.permissions.tickets.read');
    }

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const userRecord = await tenantDb(trx, tenant).table('users')
        .where({
          user_id: userId
        })
        .first();

      if (!userRecord?.contact_id) {
        throw expectedClientTicketActionError('User not associated with a contact');
      }

      const visibility = await getClientContactVisibilityContext(trx, tenant, userRecord.contact_id);
      if (visibility.visibleBoardIds !== null && !visibility.visibleBoardIds.includes(boardId)) {
        throw expectedClientTicketActionError(
          'Ticket not found or access denied',
          'client-portal:errors.tickets.notFoundOrDenied',
        );
      }

      const query = tenantDb(trx, tenant).table<IStatus>('statuses')
        .where({
          board_id: boardId,
          status_type: 'ticket',
        })
        .select('*')
        .orderBy('order_number', 'asc')
        .orderBy('name', 'asc');

      if (currentStatusId) {
        query.where((builder: Knex.QueryBuilder) => {
          builder.where('portal_selectable', true).orWhere('status_id', currentStatusId);
        });
      } else {
        query.where('portal_selectable', true);
      }

      return await query as IStatus[];
    });
  } catch (error) {
    return expectedOrThrow(error, 'Failed to fetch client portal ticket statuses:');
  }
});

export const updateTicketStatus = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  newStatusId: string
): Promise<ClientTicketActionResult<void>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canUpdate = await hasPermission(userForPermission, 'ticket', 'update', db);
    if (!canUpdate) {
      return permissionError('Insufficient permissions to update ticket status', 'common:errors.permissions.tickets.updateStatus');
    }

    // A malformed id gets the same response as a hidden ticket, and never reaches the database.
    if (!isUuidShaped(ticketId)) {
      return ticketNotFoundError();
    }

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const userRecord = await tenantDb(trx, tenant).table('users')
        .where({
          user_id: userId
        })
        .first();

      if (!userRecord?.contact_id) {
        throw expectedClientTicketActionError('User not associated with a contact');
      }

      const ticket = await resolveVisibleTicket(
        trx,
        tenant,
        userRecord.contact_id,
        ticketId
      );

      if (!ticket.board_id) {
        throw expectedClientTicketActionError('Ticket does not have a board');
      }

      const statusForBoard = await tenantDb(trx, tenant).table('statuses')
        .where({
          status_id: newStatusId,
          status_type: 'ticket',
          board_id: ticket.board_id,
        })
        .first('status_id', 'is_closed', 'name', 'portal_selectable');

      if (!statusForBoard) {
        throw expectedClientTicketActionError('Selected status is not valid for the ticket board');
      }

      if (statusForBoard.portal_selectable === false) {
        // Checked in the same lookup that proves board membership: there is one
        // place a target status can be admitted from, and the rejection happens
        // before any ticket mutation or event publication.
        throw expectedClientTicketActionError(
          'This status cannot be selected from the client portal',
          'client-portal:errors.tickets.statusNotPortalSelectable',
        );
      }

      // Get old status for change tracking
      const oldStatusId = ticket.status_id;
      const oldStatus = await tenantDb(trx, tenant).table('statuses')
        .where({ status_id: oldStatusId })
        .first('status_id', 'is_closed');

      const isClosing = !!statusForBoard.is_closed && !oldStatus?.is_closed;
      const isReopening = !statusForBoard.is_closed && !!oldStatus?.is_closed;
      const occurredAt = new Date().toISOString();
      const actorDisplayName =
        `${userRecord.first_name || ''} ${userRecord.last_name || ''}`.trim() || user.email || 'Client User';

      // Close rules deliberately do NOT block portal users — customers can't
      // satisfy internal-hygiene gates (time entries, internal checklists).
      // The exemption is recorded as an audited bypass on gated boards.
      if (isClosing) {
        await enforceTicketCloseRules(trx, tenant, {
          ticket: {
            ticket_id: ticketId,
            board_id: ticket.board_id,
            category_id: ticket.category_id ?? null,
            subcategory_id: ticket.subcategory_id ?? null,
            priority_id: ticket.priority_id ?? null,
            assigned_to: ticket.assigned_to ?? null,
          },
          bypass: { source: 'client_portal' },
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId,
            displayName: actorDisplayName,
          },
          source: TICKET_ACTIVITY_SOURCE.CLIENT_PORTAL,
        });
      }

      // Update the ticket status with full closure semantics: the denormalized
      // is_closed flag and closed_at/closed_by transitions mirror the MSP-side
      // update paths.
      await tenantDb(trx, tenant).table('tickets')
        .where({
          ticket_id: ticketId
        })
        // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
        .update({
          status_id: newStatusId,
          ...ticketStatusClockPatch(trx, newStatusId),
          is_closed: !!statusForBoard.is_closed,
          ...(isClosing ? { closed_at: occurredAt, closed_by: userId } : {}),
          ...(isReopening ? { closed_at: null, closed_by: null } : {}),
          ...(isClosing && ticket.response_state ? { response_state: null } : {}),
          updated_at: occurredAt,
          updated_by: userId
        });

      // TICKET_STATUS_CHANGED is the event board notification rules (and
      // workflows) key on; TICKET_CLOSED / TICKET_REOPENED / TICKET_UPDATED
      // below already cover their own subscribers.
      await publishTicketTransitionsAfterCommit(trx, {
        tenant,
        before: {
          ticketId,
          statusId: oldStatusId,
          priorityId: ticket.priority_id ?? null,
          assignedTo: ticket.assigned_to ?? null,
          boardId: ticket.board_id,
        },
        after: {
          ticketId,
          statusId: newStatusId,
          priorityId: ticket.priority_id ?? null,
          assignedTo: ticket.assigned_to ?? null,
          boardId: ticket.board_id,
        },
        actorUserId: userId,
        only: ['TICKET_STATUS_CHANGED'],
      });

      // A bundled child reopened from the portal has left the "closed by
      // master" state. Revert its active propagation row in the same
      // transaction so the ledger agrees with tickets.is_closed and a later
      // master close cannot collide with a stale row on the per-child unique
      // index. No-op when the child holds no active row.
      if (isReopening && ticket.master_ticket_id) {
        await revertBundlePropagationForChild(trx, tenant, ticketId, userId);
      }

      const statusChanges = {
        status_id: {
          old: oldStatusId,
          previous: oldStatusId,
          new: newStatusId
        }
      };

      if (isClosing) {
        await publishWorkflowEvent({
          eventType: 'TICKET_CLOSED',
          payload: buildTicketClosedPayload({
            ticketId: ticketId,
            userId,
            closedByUserId: userId,
            closedAt: occurredAt,
            changes: statusChanges,
          }),
          ctx: {
            tenantId: tenant,
            actor: { actorType: 'USER' as const, actorUserId: userId },
            occurredAt,
          },
          eventName: 'Ticket Closed',
          fromState: oldStatusId,
          toState: newStatusId,
        });
      } else if (isReopening) {
        await publishWorkflowEvent({
          eventType: 'TICKET_REOPENED',
          payload: buildPortalTicketReopenedPayload({
            ticketId: ticketId,
            userId,
            previousStatusId: oldStatusId,
            newStatusId,
            reopenedAt: occurredAt,
            changes: statusChanges,
          }),
          ctx: {
            tenantId: tenant,
            actor: { actorType: 'USER' as const, actorUserId: userId },
            occurredAt,
          },
          eventName: 'Ticket Reopened',
          fromState: oldStatusId,
          toState: newStatusId,
        });
      } else {
        // Publish ticket updated event
        await publishWorkflowEvent({
          eventType: 'TICKET_UPDATED',
          payload: buildTicketUpdatedPayload({
            ticketId: ticketId,
            userId,
            changes: statusChanges,
          }),
          ctx: {
            tenantId: tenant,
            actor: { actorType: 'USER' as const, actorUserId: userId },
            occurredAt,
          },
        });
      }

      // Activity-timeline row so portal-driven transitions are attributable.
      await writeTicketActivity(trx, {
        tenant,
        ticketId,
        eventType: isClosing
          ? TICKET_ACTIVITY_EVENT.CLOSED
          : isReopening
            ? TICKET_ACTIVITY_EVENT.REOPENED
            : TICKET_ACTIVITY_EVENT.STATUS_CHANGED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        entityId: ticketId,
        actor: {
          actorType: TICKET_ACTIVITY_ACTOR.USER,
          userId,
          displayName: actorDisplayName,
        },
        source: TICKET_ACTIVITY_SOURCE.CLIENT_PORTAL,
        occurredAt,
        changes: statusChanges,
      });
    });

  } catch (error) {
    return expectedOrThrow(error, 'Failed to update ticket status:');
  }
});

export const deleteClientTicketComment = withAuth(async (user, { tenant }, commentId: string): Promise<ClientTicketActionResult<void>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canUpdate = await hasPermission(userForPermission, 'ticket', 'update', db);
    if (!canUpdate) {
      return permissionError('Insufficient permissions to delete comments', 'common:errors.permissions.tickets.updateComments');
    }

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const userRecord = await tenantDb(trx, tenant).table('users')
        .where({
          user_id: userId
        })
        .first();

      if (!userRecord?.contact_id) {
        throw expectedClientTicketActionError('User not associated with a contact');
      }

      // Verify the comment belongs to this user
      const comment = await tenantDb(trx, tenant).table('comments')
        .where({
          comment_id: commentId,
          user_id: userId,
          is_internal: false,
          is_system_generated: false,
        })
        .whereNull('deleted_at')
        .whereNull('actor_display_name')
        .whereRaw('?', [mainStreamCommentSql(trx, 'comments')])
        .first();

      if (!comment) {
        throw expectedClientTicketActionError('Comment not found or not authorized to delete');
      }

      await resolveVisibleTicket(trx, tenant, userRecord.contact_id, comment.ticket_id);

      await withdrawCommentAttachments(trx, tenant, commentId);
      // email_reply_tokens has a non-cascading FK to comments. Preserve valid
      // reply tokens while detaching them from a comment the client removed.
      await tenantDb(trx, tenant).table('email_reply_tokens')
        .where({ comment_id: commentId })
        .update({ comment_id: null });
      await tenantDb(trx, tenant).table('comments')
        .where({
          comment_id: commentId
        })
        .del();

      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: comment.ticket_id,
        updatedFields: ['comments'],
        updatedBy: {
          userId,
          displayName: `${userRecord.first_name || ''} ${userRecord.last_name || ''}`.trim() || user.email || 'Client User',
        },
        updatedAt: new Date().toISOString(),
      });
    });
  } catch (error) {
    return expectedOrThrow(error, 'Failed to delete comment:');
  }
});

export const getClientTicketDocuments = withAuth(async (user, { tenant }, ticketId: string): Promise<ClientTicketActionResult<ClientTicketDocument[]>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    const db = await getConnection(tenant);

    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canRead = await hasPermission(userForPermission, 'ticket', 'read', db);
    if (!canRead) {
      return permissionError('Insufficient permissions to view ticket documents', 'common:errors.permissions.tickets.viewDocuments');
    }

    // A malformed id gets the same response as a hidden ticket, and never reaches the database.
    if (!isUuidShaped(ticketId)) {
      return ticketNotFoundError();
    }

    const documents = await withTransaction(db, async (trx: Knex.Transaction) => {
      // Verify user has access to this ticket
      const { visibility } = await resolvePortalVisibility(trx, tenant, userId);

      // Verify ticket belongs to user's client
      const ticket = await tenantDb(trx, tenant).table('tickets')
        .where({
          ticket_id: ticketId,
          client_id: visibility.clientId
        })
        .modify((queryBuilder: Knex.QueryBuilder) => {
          applyTicketVisibilityFilter(queryBuilder, visibility, { boardColumn: 'tickets.board_id', contactColumn: 'tickets.contact_name_id', billingProfileColumn: 'tickets.billing_profile_id', watchListColumn: 'tickets.attributes', contactGroupColumn: 'tickets.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 'tickets.ticket_id', closedColumn: 'tickets.is_closed' } });
        })
        .first();

      if (!ticket) {
        throw expectedClientTicketActionError(
      'Ticket not found or access denied',
      'client-portal:errors.tickets.notFoundOrDenied',
    );
      }

      // Get client-visible documents for the ticket
      const scopedDb = tenantDb(trx, tenant);
      const documentsQuery = scopedDb.table('documents as d').select(
        'd.document_id', 'd.document_name', 'd.type_id', 'da.entity_id as ticket_id',
        'd.order_number', 'd.entered_at', 'd.updated_at', 'd.file_id', 'd.mime_type',
        'd.file_size', 'd.folder_path', 'd.is_client_visible',
      );
      scopedDb.tenantJoin(documentsQuery, 'document_associations as da', 'd.document_id', 'da.document_id');
      await restrictTicketCallDocuments(documentsQuery, scopedDb, ticketId);

      const rows = await documentsQuery
        .where({
          'da.entity_id': ticketId,
          'da.entity_type': 'ticket',
          'd.is_client_visible': true,
        });
      const readableRows = await filterReadableCommentAttachments(trx, tenant, user, rows);
      return readableRows.map((document) => projectClientTicketDocument({
        ...document,
        client_id: ticket.client_id,
      }));
    });

    return documents;
  } catch (error) {
    return expectedOrThrow(error, 'Failed to fetch ticket documents:');
  }
});

export const createClientTicket = withAuth(async (user, { tenant }, data: FormData): Promise<ClientTicketActionResult<ITicket>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    // Get the database connection
    const db = await getConnection(tenant);

    // Check RBAC permission
    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canCreate = await hasPermission(userForPermission, 'ticket', 'create', db);
    if (!canCreate) {
      return permissionError('Insufficient permissions to create tickets', 'common:errors.permissions.tickets.create');
    }

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      const { visibility } = await resolvePortalVisibility(trx, tenant, userId);

      // Validate input data using shared validation approach
      const validatedData = (() => {
        try {
          return validateData(clientTicketSchema, {
            title: data.get('title'),
            description: data.get('description'),
            priority_id: data.get('priority_id'),
            board_id: data.get('board_id')
              ? data.get('board_id')?.toString()
              : undefined,
            asset_id: data.get('asset_id')
              ? data.get('asset_id')?.toString()
              : undefined,
          });
        } catch (error) {
          if (error instanceof z.ZodError) {
            const zodFailure = zodErrorMessage(error);
            throw expectedClientTicketActionError(
              zodFailure.message,
              zodFailure.messageKey,
              zodFailure.messageParams,
            );
          }
          throw error;
        }
      })();

      const requestedBoardId = validatedData.board_id?.trim() || null;

      if (visibility.visibleBoardIds !== null && visibility.visibleBoardIds.length === 0) {
        throw expectedClientTicketActionError('Selected visibility group does not allow any boards');
      }

      if (
        requestedBoardId &&
        visibility.visibleBoardIds !== null &&
        !visibility.visibleBoardIds.includes(requestedBoardId)
      ) {
        throw expectedClientTicketActionError(VISIBILITY_NOT_FOUND_ERROR);
      }

      // No board sent: prefer the tenant default when the contact may see it,
      // otherwise the first active board they may see. Hidden boards are
      // already subtracted from visibleBoardIds, so a hidden default never wins.
      const boardCandidates = tenantDb(trx, tenant).table('boards')
        .where({ is_inactive: false })
        .modify((query) => {
          if (requestedBoardId) {
            query.where({ board_id: requestedBoardId });
          } else if (visibility.visibleBoardIds !== null) {
            query.whereIn('board_id', visibility.visibleBoardIds);
          } else {
            query.where({ is_default: true });
          }
        })
        .orderBy([{ column: 'is_default', order: 'desc' }, 'display_order', 'board_name']);

      const resolvedBoard = await boardCandidates.first();

      if (!resolvedBoard) {
        throw expectedClientTicketActionError(
          requestedBoardId
            ? VISIBILITY_NOT_FOUND_ERROR
            : 'No default board configured for tickets'
        );
      }

      // Fetch default status for tickets
      const defaultStatusId = await TicketModel.getDefaultStatusId(
        tenant,
        trx,
        resolvedBoard.board_id
      );

      if (!defaultStatusId) {
        throw expectedClientTicketActionError('No default status configured for tickets');
      }

      // A contact associated with exactly one billing profile is working on
      // behalf of that segment, so the ticket is attributed to it. Two or more
      // associations is genuinely ambiguous — the model's location → client
      // default chain answers it instead of this guessing.
      const contactProfileQuery = tenantDb(trx, tenant).table('billing_profile_contacts as bpc');
      tenantDb(trx, tenant).tenantJoin(
        contactProfileQuery,
        'client_billing_profiles as p',
        'p.billing_profile_id',
        'bpc.billing_profile_id',
      );
      const contactProfiles = await contactProfileQuery
        .where({
          'bpc.contact_name_id': visibility.contactId,
          'p.client_id': visibility.clientId,
          'p.is_active': true,
        })
        .select('bpc.billing_profile_id');
      const contactBillingProfileId = contactProfiles.length === 1
        ? (contactProfiles[0].billing_profile_id as string)
        : undefined;

      // FR-F2: a ticket about a specific device bills where the device says.
      // That is a narrower statement than "this contact usually belongs to
      // segment X", so the asset's profile (or its location's default) wins
      // over the contact heuristic; both fall through to the client default.
      const assetBillingProfileId = validatedData.asset_id
        ? await resolveAssetBillingProfileId(trx, tenant, validatedData.asset_id)
        : null;

      // Convert to TicketModel input format
      const createTicketInput: CreateTicketInput = {
        title: validatedData.title,
        description: validatedData.description,
        priority_id: validatedData.priority_id,
        client_id: visibility.clientId,
        contact_id: visibility.contactId, // Maps to contact_name_id in database
        // Nothing here tells the person that colleagues would see the ticket, so the client's
        // default contact group does not apply.
        contact_group_id: null,
        // The portal never asks where the ticket is, so leave it unsaid: the model fills it from
        // the portal user's own contact (or the client default), and a remote worker gets none.
        location_id: undefined,
        billing_profile_id: assetBillingProfileId ?? contactBillingProfileId,
        entered_by: userId,
        source: 'client_portal',
        ticket_origin: TICKET_ORIGINS.CLIENT_PORTAL,
        board_id: resolvedBoard.board_id,
        status_id: defaultStatusId,
        // Auto-assign from the resolved board after visibility checks.
        assigned_to: resolvedBoard.default_assigned_to ?? undefined
      };

      // Create adapters for client portal context
      const eventPublisher = new ServerEventPublisher(trx);
      const analyticsTracker = new ServerAnalyticsTracker();

      // Use shared TicketModel with retry logic, events, and analytics
      const ticketResult = await TicketModel.createTicketWithRetry(
        createTicketInput,
        tenant,
        trx,
        {}, // validation options
        eventPublisher,
        analyticsTracker,
        userId,
        3 // max retries
      );

      // If an asset was selected, link it to the ticket. The asset must be one
      // the requester can see (their client's, narrowed by asset scope), so a
      // contact-scoped user cannot file against a device assigned to someone
      // else; we verify before inserting.
      if (validatedData.asset_id) {
        const asset = await applyAssetVisibilityFilter(
          tenantDb(trx, tenant).table('assets')
            .where({ asset_id: validatedData.asset_id }),
          visibility,
          {
            clientColumn: 'assets.client_id',
            contactColumn: 'assets.contact_name_id',
            // FR-E7b: a workspace user can raise a ticket on any workspace asset.
            sharedWorkspace: { sharedWorkspaceIdColumn: 'assets.asset_id' },
          }
        )
          .select('asset_id')
          .first();

        if (!asset) {
          throw expectedClientTicketActionError('Selected asset does not belong to this client');
        }

        await tenantDb(trx, tenant).table('asset_associations').insert({
          tenant,
          asset_id: validatedData.asset_id,
          entity_id: ticketResult.ticket_id,
          entity_type: 'ticket',
          relationship_type: 'affected',
          created_by: userId,
          created_at: new Date().toISOString(),
        });
      }

      // Publish TICKET_ASSIGNED event if a default agent was set
      if (createTicketInput.assigned_to) {
        await eventPublisher.publishTicketAssigned({
          tenantId: tenant,
          ticketId: ticketResult.ticket_id,
          userId: createTicketInput.assigned_to,
          assignedByUserId: userId,
        });
      }

      // Get the full ticket data for return
      const fullTicket = await tenantDb(trx, tenant).table('tickets')
        .where({ ticket_id: ticketResult.ticket_id })
        .first();

      if (!fullTicket) {
        throw new Error('Created client ticket could not be reloaded after insert.');
      }

      return fullTicket as ITicket;
    });

    return result;
  } catch (error) {
    return expectedOrThrow(error, 'Failed to create client ticket:');
  }
});

/**
 * Second write of a portal-created ticket's description.
 *
 * An image pasted into the create dialog has nowhere to live until the ticket
 * exists, so createClientTicket is sent the description without those blocks and
 * the dialog replays it here once every image is uploaded against the new
 * ticket. The gate is the same one the uploads passed (`ticket:update` plus the
 * record-scope attachment write check), narrowed to the ticket this user filed:
 * finalizing is never a way to rewrite a colleague's description.
 *
 * Only attributes.description changes; the rest of the attributes document
 * (watch list, custom fields) is carried over untouched.
 */
export const finalizeClientTicketDescription = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  description: string
): Promise<ClientTicketActionResult<void>> => {
  try {
    const userId = clientPortalUserIdOrError(user);
    if (typeof userId !== 'string') {
      return userId;
    }

    const db = await getConnection(tenant);

    const userForPermission = {
      user_id: userId,
      email: user.email,
      user_type: 'client',
      is_inactive: false,
      tenant
    } as IUser;
    const canUpdate = await hasPermission(userForPermission, 'ticket', 'update', db);
    if (!canUpdate) {
      return permissionError('Insufficient permissions to update tickets', 'common:errors.permissions.tickets.update');
    }

    // A malformed id gets the same response as a hidden ticket, and never reaches the database.
    if (!isUuidShaped(ticketId)) {
      return ticketNotFoundError();
    }

    const validatedData = (() => {
      try {
        return validateData(clientTicketDescriptionSchema, { description });
      } catch (error) {
        if (error instanceof z.ZodError) {
          const zodFailure = zodErrorMessage(error);
          throw expectedClientTicketActionError(
            zodFailure.message,
            zodFailure.messageKey,
            zodFailure.messageParams,
          );
        }
        throw error;
      }
    })();

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const ticket = await tenantDb(trx, tenant).table('tickets')
        .where({ ticket_id: ticketId })
        .first('ticket_id', 'entered_by', 'attributes');

      if (
        !ticket ||
        ticket.entered_by !== userId ||
        !await canWriteAttachmentTicket(trx, tenant, userId, ticketId)
      ) {
        throw expectedClientTicketActionError(
          'Ticket not found or access denied',
          'client-portal:errors.tickets.notFoundOrDenied',
        );
      }

      await tenantDb(trx, tenant).table('tickets')
        .where({ ticket_id: ticketId })
        .update({
          attributes: {
            ...((ticket.attributes || {}) as Record<string, unknown>),
            description: validatedData.description,
          },
          updated_at: new Date().toISOString(),
          updated_by: userId,
        });
    });
  } catch (error) {
    return expectedOrThrow(error, 'Failed to finalize client ticket description:');
  }
});
