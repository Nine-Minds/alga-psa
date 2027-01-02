import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AppSurface } from '@alga-psa/shared/core/portalDomainSurface';
import { getActiveWatchListEmails } from '@shared/lib/tickets/watchList';
import { readCommentEmailRecipients } from '@shared/lib/tickets/commentEmailRecipients';
import { listTicketContactGroupRecipients } from '@shared/lib/tickets/ticketContactGroupRecipients';
import { isPublicAttachmentComment } from '@shared/lib/ticketCommentAttachments';
import { admitInternalReaderAudienceSql } from '@alga-psa/shared/lib/commentAudience';
import {
  resolveBoardNotificationAudience,
  type BoardNotificationTicketContext,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';

type Connection = Knex | Knex.Transaction;

/**
 * Being in the resolved audience of a message is the grant for that message's files: whoever is
 * sent the comment is sent its images and attachments. Decided here once for email preparation,
 * for a queued retry and for a signed download link, always from current rows — a watcher who was
 * paused or removed loses the files, on a retry and on a link that is already in their inbox.
 */
export interface CommentEmailAudienceDecision {
  /** The address belongs to this comment's audience as it stands now. */
  admitted: boolean;
  /**
   * An active internal user holds this address, can read the ticket, and the comment's audience
   * admits them. The one way an internal note's files go out; never true for an external address.
   */
  internalReader: boolean;
  /** Surface of the current tenant's active mailbox identity, when unambiguous. */
  recipientSurface?: AppSurface;
}

const REFUSED: CommentEmailAudienceDecision = { admitted: false, internalReader: false };

const normalize = (email: string | null | undefined): string => (typeof email === 'string' ? email.trim().toLowerCase() : '');

/** Whether the client's default active location is the address ticket mail falls back to. */
async function clientDefaultAddressMatches(
  db: ReturnType<typeof tenantDb>,
  clientIds: Array<string | null | undefined>,
  address: string,
): Promise<boolean> {
  const ids = clientIds.filter((id): id is string => Boolean(id));
  if (!ids.length) return false;
  return Boolean(await db.table('client_locations')
    .whereIn('client_id', ids).where({ is_default: true, is_active: true })
    .whereRaw('lower(email) = ?', [address]).first('location_id'));
}

/**
 * A board notification rule that fires for this ticket names the address, as a user or a plain
 * address. Only the two triggers whose emails quote a comment are asked, and only for a client's
 * comment, which is what they fire on: a rule that notifies on creation or on a status, or one
 * this ticket's priority, category or origin filters out, addresses no message quoting this
 * comment and so grants nothing. The rules' own filters decide, from current rows.
 */
async function boardRuleRecipient(
  conn: Connection, tenant: string, ticket: Record<string, any>, comment: Record<string, any>, address: string,
): Promise<boolean> {
  if (!ticket.board_id || comment.author_type !== 'client') return false;
  const ticketContext: BoardNotificationTicketContext = {
    assignedTo: ticket.assigned_to ?? null,
    priorityId: ticket.priority_id ?? null,
    categoryId: ticket.category_id ?? null,
    ticketOrigin: ticket.ticket_origin ?? null,
    source: ticket.source ?? null,
    emailMetadata: ticket.email_metadata ?? null,
  };
  for (const kind of ['customer_reply', 'client_reply_unassigned'] as const) {
    const audience = await resolveBoardNotificationAudience(conn, tenant, { kind, boardId: ticket.board_id }, { ticketContext });
    if ([...audience.emailUsers, ...audience.emailAddresses].some((recipient) => normalize(recipient.email) === address)) return true;
  }
  return false;
}

/** The address is a current member of the contact group of one of these tickets. */
async function contactGroupMember(
  conn: Connection, tenant: string, tickets: Array<Record<string, any>>, address: string,
): Promise<boolean> {
  const shared = tickets.filter((ticket) => ticket.contact_group_id).map((ticket) => ticket.ticket_id);
  const groups = await listTicketContactGroupRecipients(conn, tenant, shared);
  return [...groups.values()].some((group) => group.members.some((member) => normalize(member.email) === address));
}

/** The recipients a ticket email of this comment is addressed to, read from the rows that build them. */
async function addressInTicketAudience(
  conn: Connection,
  tenant: string,
  ticket: Record<string, any>,
  comment: Record<string, any>,
  address: string,
): Promise<boolean> {
  const db = tenantDb(conn, tenant);
  // The requester, and the client address a ticket without a contact is mailed at.
  if (ticket.contact_name_id) {
    const contact = await db.table('contacts').where({ contact_name_id: ticket.contact_name_id, client_id: ticket.client_id }).first('email');
    if (normalize(contact?.email) === address) return true;
  }
  if (await clientDefaultAddressMatches(db, [ticket.client_id], address)) return true;
  if (await contactGroupMember(conn, tenant, [ticket], address)) return true;
  // The watch list as it stands now: a paused or removed watcher is out of the audience.
  if (getActiveWatchListEmails(ticket.attributes).some((email) => normalize(email) === address)) return true;
  // The one-off Cc/Bcc stored on this very comment.
  const oneOff = readCommentEmailRecipients(comment.metadata);
  if ([...(oneOff?.cc ?? []), ...(oneOff?.bcc ?? [])].some((entry) => normalize(entry.email) === address)) return true;
  // The agents who work the ticket: its assignee and its additional agents.
  if (ticket.assigned_to) {
    const assigned = await db.table('users').where({ user_id: ticket.assigned_to }).first('email');
    if (normalize(assigned?.email) === address) return true;
  }
  const resourceQuery = db.table('ticket_resources as tr').where({ 'tr.ticket_id': ticket.ticket_id });
  db.tenantJoin(resourceQuery, 'users as u', 'tr.additional_user_id', 'u.user_id');
  if (await resourceQuery.whereRaw('lower(u.email) = ?', [address]).first('tr.ticket_id')) return true;
  if (await boardRuleRecipient(conn, tenant, ticket, comment, address)) return true;
  // A bundle child's requester and contact group receive the master's public comment, so its files
  // are theirs too — on the master's own client, where those contacts already stand. Bundling shares public updates,
  // not document permissions, so a child of another client is still decided by its own standing.
  const children = await db.table('tickets').where({ master_ticket_id: ticket.ticket_id, client_id: ticket.client_id })
    .select('ticket_id', 'client_id', 'contact_name_id', 'contact_group_id');
  if (!children.length) return false;
  if (await contactGroupMember(conn, tenant, children, address)) return true;
  const childContactIds = children.map((child) => child.contact_name_id).filter(Boolean);
  if (childContactIds.length && await db.table('contacts').where('client_id', ticket.client_id).whereIn('contact_name_id', childContactIds)
    .whereRaw('lower(email) = ?', [address]).first('contact_name_id')) return true;
  return clientDefaultAddressMatches(db, children.map((child) => child.client_id), address);
}

/** An internal user of this address the comment's own audience admits (staff, or a live seat technician). */
async function admitsInternalReader(
  conn: Connection,
  tenant: string,
  ticketId: string,
  commentId: string,
  users: Array<{ user_id: string; user_type?: string | null; is_inactive?: boolean | null; seat_reader?: boolean | null }>,
): Promise<boolean> {
  for (const user of users) {
    if (user.is_inactive || user.user_type !== 'internal') continue;
    if (!await canReadTicket(conn, tenant, user.user_id, ticketId)) continue;
    // `null` means the row says no seat assignment binds them: MSP staff read every audience.
    const audience = admitInternalReaderAudienceSql(conn, tenant, user);
    if (!audience) return true;
    const row = await tenantDb(conn, tenant).table('comments')
      .where({ comment_id: commentId, ticket_id: ticketId })
      .whereRaw('?', [mainStreamCommentSql(conn, 'comments')])
      .first('comment_id', conn.raw('(?) as audience_visible', [audience.commentVisible('comments.comment_id')]));
    if (row?.audience_visible === true) return true;
  }
  return false;
}

/**
 * One audience check for a comment's files. Grants when the comment is still visible to that
 * audience AND the address is one of: the requester contact or the client's default address, a
 * member of the ticket's contact group, an active watcher, a one-off Cc/Bcc of that comment, the
 * assigned or an additional agent, a recipient of a board notification rule that fires for this
 * client reply, or a bundle child's requester or contact group member.
 *
 * An active client account that cannot open the ticket in the portal still receives the files of a
 * message it is in the audience of — the text already goes out. A deactivated account is refused,
 * and an internal note goes to no external address at all.
 */
export async function resolveCommentEmailAudience(
  conn: Connection,
  tenant: string,
  ticketId: string,
  commentId: string,
  recipient: string,
): Promise<CommentEmailAudienceDecision> {
  const address = normalize(recipient);
  if (!address || !tenant || !ticketId || !commentId) return REFUSED;
  const db = tenantDb(conn, tenant);
  const ticket = await db.table('tickets').where({ ticket_id: ticketId })
    .first('ticket_id', 'client_id', 'board_id', 'attributes', 'contact_name_id', 'contact_group_id', 'assigned_to',
      'priority_id', 'category_id', 'ticket_origin', 'source', 'email_metadata');
  if (!ticket) return REFUSED;
  const comment = await db.table('comments').where({ comment_id: commentId, ticket_id: ticketId })
    .whereRaw('?', [mainStreamCommentSql(conn, 'comments')]).first();
  if (!comment || comment.deleted_at || comment.publish_state === 'canceled') return REFUSED;

  const users = await db.table('users').whereRaw('lower(email) = ?', [address]);
  // A deactivated account is refused, even where the same mailbox is also a contact or a watcher.
  if (users.length && users.every((user) => user.is_inactive)) return REFUSED;
  const activeTypes = new Set(users.filter((user) => !user.is_inactive).map((user) => user.user_type));
  const recipientSurface = activeTypes.size === 1
    ? activeTypes.has('internal') ? 'msp' : activeTypes.has('client') ? 'client_portal' : undefined
    : undefined;
  const internalReader = await admitsInternalReader(conn, tenant, ticketId, commentId, users);
  if (internalReader) return { admitted: true, internalReader: true, recipientSurface };
  // Nothing non-public reaches anyone but an internal reader.
  if (!await isPublicAttachmentComment(conn, tenant, commentId, ticketId)) return REFUSED;
  return { admitted: await addressInTicketAudience(conn, tenant, ticket, comment, address), internalReader: false, recipientSurface };
}
