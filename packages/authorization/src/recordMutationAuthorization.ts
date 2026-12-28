import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { canonicalUuid, isClientUserType } from '@alga-psa/types';
import { createClientScopeContext } from './clientScopeAuthorization';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from './kernel';
import { authorizeRecordCreate } from './recordCreateAuthorization';
import type { SubjectUserInput } from './subject/assemble';

interface RecordMutationInput {
  tenant: string;
  user: SubjectUserInput;
  resourceType: 'client' | 'contact';
  action: 'update' | 'delete';
  recordId: string;
  destination?: { clientId: string | null };
  requestCache?: AuthorizationRequestCache;
}

export class RecordMutationNotFoundError extends Error {
  constructor(readonly resourceType: RecordMutationInput['resourceType']) {
    super(resourceType === 'client' ? 'Client not found' : 'Contact not found');
    this.name = 'RecordMutationNotFoundError';
  }
}

/**
 * Acquire the target lock before reading its scope. The caller must perform
 * the write on this transaction and enforce coarse permissions before entry.
 * Portal callers must enforce their own-client permission before entry.
 */
export async function authorizeRecordMutation(trx: Knex.Transaction, input: RecordMutationInput) {
  const { tenant, user, resourceType, action } = input;
  // Postgres matches a UUID in either case; the scope and client comparisons below are on strings.
  const recordId = canonicalUuid(input.recordId);
  const destination = input.destination && { clientId: canonicalUuid(input.destination.clientId) };
  if (!tenant || !user.user_id) throw new Error('Record mutation requires tenant and user identity');
  const notFound = () => new RecordMutationNotFoundError(resourceType);
  const db = tenantDb(trx, tenant);
  const row = resourceType === 'client'
    ? await db.table('clients').where({ client_id: recordId }).forUpdate().first()
    : await db.table('contacts').where({ contact_name_id: recordId }).forUpdate().first();
  if (!row) throw notFound();

  const moving = resourceType === 'contact' && destination && destination.clientId !== row.client_id;
  if (isClientUserType(user.user_type)) return row;

  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const scope = await createClientScopeContext(trx, tenant, user, requestCache);
  if (!await scope.permits(resourceType, recordId)) throw notFound();

  const decide = (clientId: string | null) => authorizeRecordCreate(trx, {
    tenant, user, resourceType, requestCache,
    record: { id: recordId, clientId },
  }, action);

  if (!(await decide(row.client_id)).allowed) throw notFound();
  if (moving && destination.clientId !== null) {
    const target = await db.table('clients').where({ client_id: destination.clientId }).forKeyShare().first('client_id');
    if (!target) throw notFound();
  }

  if (moving) {
    if (destination.clientId !== null && !await scope.permits('client', destination.clientId)) throw notFound();
    if (!(await decide(destination.clientId)).allowed) throw notFound();
  }
  return row;
}
