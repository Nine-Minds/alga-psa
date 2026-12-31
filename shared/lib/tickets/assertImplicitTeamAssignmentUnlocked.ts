import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export class TicketBundleAssignmentLockedError extends Error {
  readonly code = 'TICKET_BUNDLE_ASSIGNMENT_LOCKED';

  constructor() {
    super('This ticket is bundled; workflow fields are locked (assigned_to). Update the master ticket instead.');
    this.name = 'TicketBundleAssignmentLockedError';
  }
}

/** A team-only patch can change the principal just as an explicit assignment does. */
export async function assertImplicitTeamAssignmentUnlocked(
  trx: Knex.Transaction,
  tenant: string,
  currentTicket: { master_ticket_id?: string | null; assigned_to?: string | null },
  nextTeamId: string | null | undefined,
): Promise<void> {
  if (!nextTeamId || currentTicket.assigned_to || !currentTicket.master_ticket_id) return;

  const masterSettings = await tenantDb(trx, tenant).table('ticket_bundle_settings')
    .where({ master_ticket_id: currentTicket.master_ticket_id })
    .first();
  // `shared` may not import `@alga-psa/tickets` (that direction is a dependency
  // cycle), so the row is known to be a child here and only the mode half of
  // `isChildWorkflowLocked` is repeated. ticketService.bundleParity.contract.test.ts
  // keeps this literal in step with that module.
  if (masterSettings?.mode === 'sync_updates') {
    throw new TicketBundleAssignmentLockedError();
  }
}
