/**
 * Where a client-facing ticket notice should link, decided for the people who
 * will read that one message.
 *
 * A ticket raised from a Service Request may sit on a board the client portal
 * hides, so its portal ticket page refuses the very person being told about it.
 * That person is sent to the request instead, which shows the same public
 * conversation. Everyone else keeps the ticket link.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { canOpenTicketInPortalTicketsSurface } from '@alga-psa/authorization/portal/ticketAccess.server';
import {
  createServiceRequestReadScope,
  selectReadableServiceRequests,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';

/** One reader of a message. A portal user id is used as is; otherwise the contact, then the address. */
export interface TicketNoticeRecipient {
  userId?: string | null;
  contactId?: string | null;
  email?: string | null;
}

/** The one active client portal user behind a recipient; anything ambiguous is nobody. */
async function findPortalUser(trx: Knex.Transaction, tenant: string, recipient: TicketNoticeRecipient) {
  const db = tenantDb(trx, tenant);
  const portalUsers = () => db.table('users').where({ 'users.user_type': 'client', 'users.is_inactive': false });
  let matches: any[] = [];
  if (recipient.userId) {
    matches = await portalUsers().where('users.user_id', recipient.userId).select('users.*');
  } else if (recipient.contactId) {
    matches = await portalUsers().where('users.contact_id', recipient.contactId).select('users.*').limit(2);
  } else if (recipient.email?.trim()) {
    const email = recipient.email.trim().toLowerCase();
    const byLogin = await portalUsers().whereRaw('lower(users.email) = ?', [email]).select('users.*').limit(2);
    const byContactQuery = portalUsers().whereRaw('lower(contact.email) = ?', [email]);
    db.tenantJoin(byContactQuery, 'contacts as contact', 'contact.contact_name_id', 'users.contact_id');
    const byContact = await byContactQuery.select('users.*').limit(2);
    matches = [...new Map([...byLogin, ...byContact].map((user: any) => [user.user_id, user])).values()];
  }
  return matches.length === 1 && matches[0].contact_id ? matches[0] : null;
}

/** Newest first. A bundle that redacts the ticket link makes the request unreadable for this purpose. */
async function readableRequestIds(
  trx: Knex.Transaction, tenant: string, user: any, ticketId: string, clientId: string,
): Promise<string[]> {
  const scope = await createServiceRequestReadScope(trx, tenant, user);
  if (!scope.contactVisibility) return [];
  const rows = await selectReadableServiceRequests(trx, scope,
    tenantDb(trx, tenant).table('service_request_submissions as submission').where({
      'submission.created_ticket_id': ticketId,
      'submission.client_id': clientId,
    }), {
      columns: ['submission.submission_id', 'submission.created_ticket_id', 'submission.client_id',
        'submission.contact_id', 'submission.requester_user_id', 'submission.submitted_by_user_id'],
      newestFirst: true,
    });
  return rows.filter(row => row.created_ticket_id === ticketId).map(row => row.submission_id);
}

/** The request every recipient can read, when none of them can open the ticket. */
async function requestForAll(
  trx: Knex.Transaction, tenant: string, ticketId: string, recipients: TicketNoticeRecipient[],
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  const ticket = await db.table('tickets').where({ ticket_id: ticketId }).first('client_id');
  if (!ticket?.client_id) return null;
  // Most tickets come from no request; they cost these two lookups and no more.
  const linked = await db.table('service_request_submissions')
    .where({ created_ticket_id: ticketId, client_id: ticket.client_id }).first('submission_id');
  if (!linked) return null;

  let shared: string[] | null = null;
  for (const recipient of recipients) {
    const user = await findPortalUser(trx, tenant, recipient);
    if (!user || await canOpenTicketInPortalTicketsSurface(trx, tenant, user.user_id, ticketId)) return null;
    const readable = await readableRequestIds(trx, tenant, user, ticketId, ticket.client_id);
    shared = shared ? shared.filter(id => readable.includes(id)) : readable;
    if (!shared.length) return null;
  }
  return shared?.[0] ?? null;
}

/**
 * `ticketUrl` with its path swapped for the request's, or unchanged. Host and
 * query stay as the caller built them. `recipients` is everyone who receives
 * this one message: one unqualified reader keeps the ticket link for all.
 * Never throws; a failed lookup keeps the ticket link.
 */
export async function resolveTicketNoticeUrl(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
  ticketUrl: string,
  recipients: TicketNoticeRecipient[],
): Promise<string> {
  const ticketPath = `/client-portal/tickets/${ticketId}`;
  if (!recipients.length || !ticketUrl.includes(ticketPath)) return ticketUrl;
  try {
    // A savepoint when the caller already holds a transaction, so a failed lookup cannot abort it.
    const submissionId = await conn.transaction(async (trx) => {
      const found = await requestForAll(trx, tenant, ticketId, recipients);
      // The authorization helpers answer "no" on their own errors; this fails if a statement did.
      await trx.raw('select 1');
      return found;
    });
    if (!submissionId) return ticketUrl;
    return ticketUrl.split('#')[0].replace(ticketPath, `/client-portal/request-services/my-requests/${submissionId}`);
  } catch (error) {
    logger.warn('[ServiceRequestNoticeLink] Keeping the ticket link', {
      tenant,
      ticketId,
      error: error instanceof Error ? error.message : String(error),
    });
    return ticketUrl;
  }
}
