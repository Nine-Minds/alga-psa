import type { Knex } from 'knex';

import { resolveSeatAssigneeAudience } from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';

/**
 * Whether an internal reader may see the MSP's own SLA record on a ticket: alerts, recorded outcomes and
 * corrections, including a correction's reason and author. MSP staff may; a co-managed seat technician,
 * whose own client is the subject of the SLA, may not.
 *
 * The one rule for every surface that shows that record (ticket history and the SLA detail dialog), so the
 * surfaces cannot drift apart. Callers refuse client users before asking. Staff whose loaded row says so
 * cost no statement.
 */
export async function canReadTicketSlaRecord(
  db: Knex | Knex.Transaction,
  tenant: string,
  reader: Parameters<typeof resolveSeatAssigneeAudience>[2],
): Promise<boolean> {
  return (await resolveSeatAssigneeAudience(db, tenant, reader)) === null;
}
