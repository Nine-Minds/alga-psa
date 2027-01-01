import type { Knex } from 'knex';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { permitsContactRecordRead } from '@alga-psa/authorization/clientScopeAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import type { ContactEmailOwner } from '@alga-psa/shared/models/contactEmailOwnership';
import { isClientPortalUser } from './authHelpers';

export interface ContactEmailConflictCaller {
  tenant: string;
  user: IUserWithRoles;
  /** A client the caller is acting inside (a portal user's own client); an owner there is never "another client". */
  ownClientId?: string | null;
}

/**
 * The single visibility decision for a conflict's owning client: may this caller
 * read that client? It reuses the client read scope the contact and client lists
 * apply (permitsContactRecordRead: permission + bundle/portfolio narrowing), so a conflict message can
 * never name a client the caller could not open. Anything that cannot be decided
 * answers "no": the message then says "another client".
 */
export async function isConflictClientVisible(
  caller: ContactEmailConflictCaller | undefined,
  conflict: ContactEmailOwner,
  trx?: Knex.Transaction
): Promise<boolean> {
  if (!caller) return false;
  if (caller.ownClientId && conflict.clientId === caller.ownClientId) return true;
  if (isClientPortalUser(caller.user)) return false;

  const record = { contactNameId: conflict.contactNameId, clientId: conflict.clientId };
  try {
    if (trx) return await permitsContactRecordRead(trx, caller.tenant, caller.user, record);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, (conn: Knex.Transaction) =>
      permitsContactRecordRead(conn, caller.tenant, caller.user, record)
    );
  } catch {
    return false;
  }
}
