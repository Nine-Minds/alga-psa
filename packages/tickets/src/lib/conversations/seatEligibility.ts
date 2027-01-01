import type { Knex } from 'knex';
import { liveSeatArrangement, tenantDb } from '@alga-psa/db';
import type { ConversationOwnerRef } from '@alga-psa/conversations/server';

export async function hasLiveTicketSeatArrangement(
  db: Knex | Knex.Transaction, owner: ConversationOwnerRef, clientId: string | null, lock = false,
): Promise<boolean> {
  if (!clientId) return false;
  const scoped = tenantDb(db, owner.tenant);
  if (lock) {
    // Keep the client used by ticket authorization fixed through creation.
    const ticket = await scoped.table('tickets')
      .where({ ticket_id: owner.ownerId, client_id: clientId }).forShare().first('ticket_id');
    if (!ticket) return false;
  }

  const arrangement = await liveSeatArrangement(scoped, clientId, lock);
  if (!arrangement) return false;

  // A hosted trial can expire before its arrangement is ended. The funding and
  // access views carry the same deadline and sponsor checks used by seat authorization.
  const allocation = scoped.table('co_managed_seat_arrangements')
    .where('arrangement_id', arrangement.arrangement_id).select('allocation_id');
  const expiredTrial = await scoped.table('co_managed_trial_funding as funding')
    .whereIn('funding.allocation_id', allocation)
    .whereNotExists(scoped.table('co_managed_trial_access as access')
      .whereRaw('?? = ??', ['access.allocation_id', 'funding.allocation_id']).select('access.assignment_id'))
    .first('funding.allocation_id');
  return !expiredTrial;
}
