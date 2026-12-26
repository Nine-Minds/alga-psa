import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export type ContactGroupScope = 'client' | 'contact';
/** 'group': also the requests of the group's other members. */
export type ContactGroupServiceRequestScope = ContactGroupScope | 'group';

export interface ContactGroupPayload {
  name: string;
  description?: string | null;
  /** Off: the group only names a set of people and does not touch what they see in the client portal. */
  limitsPortalVisibility?: boolean;
  boardIds?: string[];
  ticketScope?: ContactGroupScope;
  assetScope?: ContactGroupScope;
  projectScope?: ContactGroupScope;
  /** Whose service requests the members see. Applies whether or not the group limits the portal. */
  serviceRequestScope?: ContactGroupServiceRequestScope;
}

const isScope = (value: unknown): boolean => value === undefined || value === 'client' || value === 'contact';

export function hasValidContactGroupScopes(input: ContactGroupPayload): boolean {
  return isScope(input.ticketScope) && isScope(input.assetScope) && isScope(input.projectScope)
    && (input.serviceRequestScope === 'group' || isScope(input.serviceRequestScope));
}

/** Every board must be active, or already on the group so an inactive one survives an edit. */
export async function areContactGroupBoardsSelectable(
  trx: Knex.Transaction,
  tenant: string,
  boardIds: string[],
  groupId?: string
): Promise<boolean> {
  if (boardIds.length === 0) return true;
  const db = tenantDb(trx, tenant);
  const active: Array<{ board_id: string }> = await db.table('boards')
    .where('is_inactive', false)
    .whereIn('board_id', boardIds)
    .select('board_id');
  const stored: Array<{ board_id: string }> = groupId
    ? await db.table('client_portal_visibility_group_boards')
      .where({ group_id: groupId })
      .whereIn('board_id', boardIds)
      .select('board_id')
    : [];
  const allowed = new Set([...active, ...stored].map((row) => row.board_id));
  return boardIds.every((boardId) => allowed.has(boardId));
}
