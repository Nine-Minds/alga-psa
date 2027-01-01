import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';
import {
  authorizeTicketRecordAccess,
  authorizeTicketRecordMutation,
  resolveClientVisibility,
  toTicketAuthorizationRecord,
} from '../ticketRecordAuthorization';
import { ticketMatchesVisibility } from './visibility';

type Conn = Knex | Knex.Transaction;

/** Record-only eligibility. Callers retain their own document/ticket RBAC checks. */
export async function canReadTicket(conn: Conn, tenant: string, userId: string, ticketId: string): Promise<boolean> {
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
      return Boolean(visibility && ticketMatchesVisibility(toTicketAuthorizationRecord(ticket), visibility));
    }
    if (user.user_type !== 'internal') return false;
    await authorizeTicketRecordAccess({ trx: conn, tenant, user, ticketId, ticketRow: ticket, action: 'read' });
    return true;
  } catch {
    return false;
  }
}

/** A standalone check is preflight. A write passes its transaction and retains the locks through commit. */
export async function canWriteTicket(conn: Conn, tenant: string, userId: string, ticketId: string): Promise<boolean> {
  try {
    const authorize = async (trx: Knex.Transaction) => {
      const user = await tenantDb(trx, tenant).table('users').where({ user_id: userId, is_inactive: false }).first();
      if (!user || (user.user_type !== 'internal' && !isClientUserType(user.user_type))) return false;
      await authorizeTicketRecordMutation({ trx, tenant, principal: { user }, ticketId, action: 'update' });
      return true;
    };
    return conn.isTransaction ? await authorize(conn as Knex.Transaction) : await conn.transaction(authorize);
  } catch {
    return false;
  }
}
