import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  authorizeTicketRecordAccess, TicketRecordAccessDeniedError, TicketRecordNotFoundError, type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { isCoManagedLifecycleError } from '@alga-psa/licensing/lifecycle-error';
import { admitCommentAudienceReader } from '@alga-psa/shared/lib/commentAudience';
import type { ConversationAccessProvider, ConversationActor, ConversationOwnerRef } from '@alga-psa/conversations/server';
import { isTicketSharedAcrossTenants } from './sharedTicket';

const DENIED = { status: 'denied' } as const;
const UNSUPPORTED = { status: 'unsupported' } as const;

async function isSharedOrUnknown(db: Knex | Knex.Transaction, input: Parameters<typeof isTicketSharedAcrossTenants>[1]): Promise<boolean> {
  try {
    return await isTicketSharedAcrossTenants(db, input);
  } catch {
    return true;
  }
}

async function loadTicketRecord(db: Knex, owner: ConversationOwnerRef): Promise<TicketRecordRow | undefined> {
  return tenantDb(db, owner.tenant).table('tickets').where('ticket_id', owner.ownerId)
    .first('ticket_id', 'assigned_to', 'entered_by', 'client_id', 'board_id', 'assigned_team_id',
      'contact_name_id', 'contact_group_id', 'billing_profile_id', 'attributes');
}

/** The owner-local native ticket authority used by Entry and Grid. */
export async function getNativeTicketReadAccess(
  db: Knex, owner: ConversationOwnerRef, actor: ConversationActor, ticketRow?: TicketRecordRow,
) {
  if (owner.ownerType !== 'ticket' || actor.tenant.toLowerCase() !== owner.tenant.toLowerCase()) return null;

  const user = await tenantDb(db, actor.tenant).table('users').where('user_id', actor.userId)
    .first('user_id', 'user_type', 'contact_id', 'is_inactive', 'seat_reader');
  if (!user || user.is_inactive || user.user_type !== 'internal') return null;
  const principal = { ...user, tenant: owner.tenant, apiKeyId: actor.apiKeyId ?? null };

  const allows = async (action: 'read' | 'update'): Promise<boolean> => {
    if (!await hasPermission(principal, 'ticket', action, db)) return false;
    try {
      await authorizeTicketRecordAccess({ trx: db, tenant: owner.tenant, user: principal, ticketId: owner.ownerId, action, ticketRow });
      return true;
    } catch (error) {
      if (error instanceof TicketRecordAccessDeniedError || error instanceof TicketRecordNotFoundError) return false;
      // The update probe supplies canWrite after the read has already been authorized.
      if (action === 'update' && isCoManagedLifecycleError(error) && error.lifecycle.state === 'read_only') return false;
      throw error;
    }
  };
  if (!await allows('read')) return null;

  return {
    readAudience: () => admitCommentAudienceReader(db, owner.tenant,
      { userId: actor.userId, userType: 'internal', seatReader: user.seat_reader }),
    canUpdate: () => allows('update'),
  };
}

/**
 * A ticket shared between tenants is unsupported for named conversations.
 * Foreign users get that result only for tickets shared with their tenant.
 */
export const nativeTicketConversationAccess: ConversationAccessProvider = async (db, owner, actor, options) => {
  const ticketRow = await loadTicketRecord(db, owner);
  if (!ticketRow) return DENIED;
  const share = { tenant: owner.tenant, ticketId: owner.ownerId, boardId: ticketRow.board_id };
  if (actor.tenant.toLowerCase() !== owner.tenant.toLowerCase()) {
    return await isSharedOrUnknown(db, { ...share, sponsorTenant: actor.tenant }) ? UNSUPPORTED : DENIED;
  }

  const access = await getNativeTicketReadAccess(db, owner, actor, ticketRow);
  if (!access) return DENIED;
  // Asked after authority, so a user without access learns nothing about sharing.
  if (await isSharedOrUnknown(db, share)) return UNSUPPORTED;

  const reader = await access.readAudience();
  if (!reader) return DENIED;
  return { status: 'allowed', reader, ownerClientId: ticketRow.client_id, canWrite: !options?.readOnly && await access.canUpdate() };
};
