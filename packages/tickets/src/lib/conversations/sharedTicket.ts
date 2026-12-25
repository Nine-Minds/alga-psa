import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Whether a ticket is shared with another tenant right now.
 *
 * The definition is co-managed's (`loadCoManagedGrantFacts` + `effectiveCoManagedGrant` over a live
 * relationship): an unrevoked escalation grant in either visibility mode, or a board scope while the
 * relationship is in `board_scope`. `@alga-psa/co-managed` depends on this package, so the three
 * tables are read here; `ticketConversationsEngine.integration.test.ts` checks the two agree.
 *
 * With `sponsorTenant`, only a share with that tenant counts. Errors propagate: the caller treats
 * "could not tell" as not supported.
 */
export async function isTicketSharedAcrossTenants(
  db: Knex | Knex.Transaction,
  input: { tenant: string; ticketId: string; boardId: string | null; sponsorTenant?: string },
): Promise<boolean> {
  const owner = tenantDb(db, input.tenant);
  const query = owner.table('co_management_relationships').where('state', 'active').whereNull('ended_at');
  if (input.sponsorTenant) query.where('sponsor_tenant', input.sponsorTenant);
  const relationships: Array<{ relationship_id: string; visibility_mode: string }> =
    await query.select('relationship_id', 'visibility_mode');
  // An ordinary tenant stops here, after one statement.
  if (relationships.length === 0) return false;

  const escalated = await owner.table('co_management_ticket_work')
    .whereIn('relationship_id', relationships.map((row) => row.relationship_id))
    .where('ticket_id', input.ticketId)
    .whereNull('grant_revoked_at').whereNotNull('first_escalated_at')
    .first('ticket_id');
  if (escalated) return true;

  const boardScoped = relationships.filter((row) => row.visibility_mode === 'board_scope').map((row) => row.relationship_id);
  if (!input.boardId || boardScoped.length === 0) return false;
  return Boolean(await owner.table('co_management_board_scopes')
    .whereIn('relationship_id', boardScoped).where('board_id', input.boardId).first('board_id'));
}
