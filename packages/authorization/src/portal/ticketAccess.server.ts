import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';
import {
  authorizeTicketRecordAccess,
  authorizeTicketRecordMutation,
  resolveClientVisibility,
  toTicketAuthorizationRecord,
} from '../ticketRecordAuthorization';
import {
  createServiceRequestReadScope,
  projectReadableServiceRequestRows,
  selectReadableServiceRequests,
} from '../serviceRequestReadAuthorization';
import { hasPermission } from '../rbac';
import { applyTicketVisibilityFilter, ticketMatchesVisibility } from './visibility';
import { getClientContactVisibilityContext } from './visibility.server';

type Conn = Knex | Knex.Transaction;
interface TicketAccessOptions { allowServiceRequestSubmissionLink?: boolean }
interface TicketWriteOptions extends TicketAccessOptions {
  serviceRequestSubmissionId?: string;
  requireUpdatePermission?: boolean;
}

const submissionColumns = [
  'submission.submission_id', 'submission.created_ticket_id', 'submission.client_id',
  'submission.contact_id', 'submission.requester_user_id', 'submission.submitted_by_user_id',
];

function linkedSubmissions(conn: Conn, tenant: string, ticketId: string, clientId: string) {
  return tenantDb(conn, tenant).table('service_request_submissions as submission').where({
    'submission.created_ticket_id': ticketId,
    'submission.client_id': clientId,
  });
}

/** Record-only eligibility. Callers retain their own document/ticket RBAC checks. */
export async function canReadTicket(conn: Conn, tenant: string, userId: string, ticketId: string, options?: TicketAccessOptions): Promise<boolean> {
  try {
    const db = tenantDb(conn, tenant);
    const [user, ticket] = await Promise.all([
      db.table('users').where({ user_id: userId, is_inactive: false }).first(),
      db.table('tickets').where({ ticket_id: ticketId }).first(
        'ticket_id', 'assigned_to', 'entered_by', 'client_id', 'board_id', 'assigned_team_id',
        'contact_name_id', 'contact_group_id', 'billing_profile_id', 'attributes',
      ),
    ]);
    if (!user || !ticket) return false;
    if (isClientUserType(user.user_type)) {
      const visibility = await resolveClientVisibility(conn, tenant, user);
      if (!visibility) return false;
      if (ticketMatchesVisibility(toTicketAuthorizationRecord(ticket), visibility)) return true;
      if (!options?.allowServiceRequestSubmissionLink || !ticket.client_id ||
          ticket.client_id !== visibility.clientId) return false;

      const scope = await createServiceRequestReadScope(conn, tenant, { ...user, clientId: visibility.clientId }, {
        contactVisibility: visibility,
      });
      if (!scope.subject) return false;
      const submissions = await selectReadableServiceRequests(
        conn, scope, linkedSubmissions(conn, tenant, ticketId, ticket.client_id), { columns: submissionColumns },
      );
      return submissions.some(row => row.created_ticket_id === ticketId);
    }
    if (user.user_type !== 'internal') return false;
    await authorizeTicketRecordAccess({ trx: conn, tenant, user, ticketId, ticketRow: ticket, action: 'read' });
    return true;
  } catch {
    return false;
  }
}

/** A standalone check is preflight. A write passes its transaction and retains the locks through commit. */
export async function canWriteTicket(conn: Conn, tenant: string, userId: string, ticketId: string, options?: TicketWriteOptions): Promise<boolean> {
  try {
    const authorize = async (trx: Knex.Transaction) => {
      const user = await tenantDb(trx, tenant).table('users').where({ user_id: userId, is_inactive: false }).first();
      if (!user || (user.user_type !== 'internal' && !isClientUserType(user.user_type))) return false;
      await authorizeTicketRecordMutation({
        trx, tenant, principal: { user }, ticketId, action: 'update',
        requireUpdatePermission: options?.requireUpdatePermission,
        requireSubmissionLink: !!options?.serviceRequestSubmissionId,
        resolveSubmissionLink: options?.allowServiceRequestSubmissionLink ? async (ticket, context) => {
          const visibility = context.contactVisibility;
          if (!visibility || !ticket.client_id || ticket.client_id !== visibility.clientId) return false;
          if (!options.serviceRequestSubmissionId &&
              ticketMatchesVisibility(toTicketAuthorizationRecord(ticket), visibility)) return false;

          const linked = linkedSubmissions(trx, tenant, ticketId, ticket.client_id);
          if (options.serviceRequestSubmissionId) {
            linked.where('submission.submission_id', options.serviceRequestSubmissionId);
          }
          const rows = await linked.select(submissionColumns).forShare();
          const readable = await projectReadableServiceRequestRows(trx, {
            tenant,
            subject: context.authorizationSubject,
            rules: context.ticketReadBundleNarrowingRules,
            contactVisibility: visibility,
            requestCache: context.requestCache,
          }, rows);
          return readable.some(row => row.created_ticket_id === ticketId);
        } : undefined,
      });
      return true;
    };
    return conn.isTransaction ? await authorize(conn as Knex.Transaction) : await conn.transaction(authorize);
  } catch {
    return false;
  }
}

/** The same client, board, contact and shared-workspace restrictions as portal ticket detail. */
export async function readablePortalTicketLinkIds(
  conn: Conn, tenant: string, userId: string, ticketIds: string[],
): Promise<Set<string>> {
  if (!ticketIds.length) return new Set();
  try {
    const db = tenantDb(conn, tenant);
    const user = await db.table('users').where({ user_id: userId, is_inactive: false }).first();
    if (!user?.contact_id || !isClientUserType(user.user_type) ||
        !await hasPermission(user, 'ticket', 'read', conn)) return new Set();

    const visibility = await getClientContactVisibilityContext(conn as Knex.Transaction, tenant, user.contact_id);
    const query = db.table('tickets as t')
      .where('t.client_id', visibility.clientId).whereIn('t.ticket_id', ticketIds);
    applyTicketVisibilityFilter(query, visibility, {
      boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id',
      watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id',
      sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' },
    });
    const ids: string[] = await query.pluck('t.ticket_id');
    return new Set(ids);
  } catch {
    return new Set();
  }
}

export async function canOpenTicketInPortalTicketsSurface(
  conn: Conn, tenant: string, userId: string, ticketId: string,
): Promise<boolean> {
  return (await readablePortalTicketLinkIds(conn, tenant, userId, [ticketId])).has(ticketId);
}
