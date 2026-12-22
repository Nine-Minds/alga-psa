import type { Knex } from 'knex';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { permitsContactRecordRead } from '@alga-psa/authorization/clientScopeAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  describeContactEmailConflict,
  resolveContactEmailOwnership,
  type ContactEmailConflictTranslate,
  type ContactEmailOwner,
} from '@alga-psa/shared/models/contactEmailOwnership';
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

/** Resolve who owns `email` and say so in the caller's terms; null when nobody owns it. */
export async function describeOwnedEmail(
  trx: Knex.Transaction,
  caller: ContactEmailConflictCaller,
  email: string,
  t: ContactEmailConflictTranslate,
  options: { excludeContactId?: string } = {}
): Promise<{ conflict: ContactEmailOwner; message: string } | null> {
  const conflict = await resolveContactEmailOwnership(caller.tenant, email, trx);
  if (!conflict || conflict.contactNameId === options.excludeContactId) return null;
  const visible = await isConflictClientVisible(caller, conflict, trx);
  return { conflict, message: describeContactEmailConflict(conflict, visible, t) };
}
