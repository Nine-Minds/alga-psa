import type { Knex } from 'knex';
import { registerAfterCommit, runWithTenant, tenantDb } from '@alga-psa/db';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import {
  authorizeRecordMutation,
  RecordMutationNotFoundError,
} from '@alga-psa/authorization/recordMutationAuthorization';
import { peekTenantAuthorizationScope } from '@alga-psa/authorization/subject';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { canonicalUuid, type IContact } from '@alga-psa/types';
import { queueContactArchived, queueContactUpdated } from '../lib/contacts/contactEvents';
import { ContactModel, deleteContactCascade, type UpdateContactInput } from './contactModel';
import { getContactLocations } from './contactLocation';

type MutationUser = Parameters<typeof authorizeRecordMutation>[1]['user'];

interface ContactActor {
  tenant: string;
  user: MutationUser;
  requestCache?: AuthorizationRequestCache;
}

interface ContactUpdate extends ContactActor {
  contactId: string;
  /** The write path, kept with the actor on the audit row of anything the change removes. */
  source: string;
  destination?: { clientId: string | null };
  expectedClientId?: string | null;
  prepare: (before: IContact) => UpdateContactInput | Promise<UpdateContactInput>;
  applyLocations?: () => Promise<unknown>;
  updatedFieldKeys: string[];
}

async function setPortalUsersInactive(
  trx: Knex.Transaction, tenant: string, contactIds: string[], inactive: boolean,
) {
  if (!contactIds.length) return;
  await tenantDb(trx, tenant).table('users')
    .where({ user_type: 'client' }).whereIn('contact_id', contactIds)
    .update({ is_inactive: inactive });
}

/** Coarse permission checks remain at the caller. All reads and effects here use its write transaction. */
export async function updateContactAs(trx: Knex.Transaction, command: ContactUpdate): Promise<IContact> {
  const { tenant, user, contactId, requestCache } = command;
  const destination = command.destination && { clientId: canonicalUuid(command.destination.clientId) };
  const expectedClientId = canonicalUuid(command.expectedClientId);
  const locked = await authorizeRecordMutation(trx, {
    tenant, user, resourceType: 'contact', action: 'update', recordId: contactId, destination, requestCache,
  });
  if (expectedClientId !== undefined && locked.client_id !== expectedClientId) {
    throw new RecordMutationNotFoundError('contact');
  }
  const before = await ContactModel.getContactById(contactId, tenant, trx);
  if (!before) throw new RecordMutationNotFoundError('contact');

  const prepared = await command.prepare(before);
  const data = { ...prepared, client_id: canonicalUuid(prepared.client_id) };
  if (data.client_id !== undefined && data.client_id !== locked.client_id
      && (!destination || destination.clientId !== data.client_id)) {
    throw new Error('Contact update requires an authorized destination');
  }
  const updated = await ContactModel.updateContact(contactId, data, tenant, trx, {
    actorUserId: user.user_id ?? undefined, source: command.source,
  });
  await command.applyLocations?.();
  const after = { ...updated, locations: await getContactLocations(trx, tenant, contactId) };

  if (data.is_inactive === true) await setPortalUsersInactive(trx, tenant, [contactId], true);
  queueContactUpdated(trx, tenant, before, after, command.updatedFieldKeys, { actorUserId: user.user_id ?? undefined });
  return after;
}

interface ClientContactLifecycle {
  inactive: boolean;
  includeAlreadyInactive?: boolean;
  /** The REST client archive historically emits only CONTACT_ARCHIVED for its contacts. */
  archiveEventAt?: string;
}

/** Shares the authorized client lock between a client write and its optional contact cascade. */
export async function authorizeClientContactLifecycle(
  trx: Knex.Transaction, actor: ContactActor & { clientId: string },
) {
  const { tenant, user, clientId } = actor;
  const requestCache = actor.requestCache ?? new RequestLocalAuthorizationCache();
  const client = await authorizeRecordMutation(trx, {
    tenant, user, resourceType: 'client', action: 'update', recordId: clientId, requestCache,
  });
  const lockedClientId: string = client.client_id;
  return {
    client,
    setContactsInactive: (lifecycle: ClientContactLifecycle) =>
      setLockedClientContactsInactive(trx, { ...lifecycle, tenant, user, clientId: lockedClientId, requestCache }),
  };
}

export async function setClientContactsInactiveAs(
  trx: Knex.Transaction, command: ContactActor & ClientContactLifecycle & { clientId: string },
): Promise<string[]> {
  const { setContactsInactive } = await authorizeClientContactLifecycle(trx, command);
  return setContactsInactive(command);
}

async function setLockedClientContactsInactive(
  trx: Knex.Transaction,
  command: ContactActor & ClientContactLifecycle & { clientId: string; requestCache: AuthorizationRequestCache },
): Promise<string[]> {
  const { tenant, user, clientId, inactive, requestCache } = command;
  const db = tenantDb(trx, tenant);
  const contacts = db.table('contacts').where({ client_id: clientId }).orderBy('contact_name_id');
  if (!command.includeAlreadyInactive) {
    if (inactive) {
      contacts.where((active) => active.where({ is_inactive: false }).orWhereNull('is_inactive'));
    } else {
      contacts.where({ is_inactive: true });
    }
  }
  const tenantScope = peekTenantAuthorizationScope(requestCache, tenant);
  const unscoped = tenantScope?.publishedAssignments === false && tenantScope.resolverSubjects === false;
  let locked: Array<Pick<IContact, 'contact_name_id' | 'client_id'> & { is_inactive: boolean | null }>;
  if (unscoped) {
    // PostgreSQL rechecks the lifecycle predicate if a concurrent update wins the row lock.
    locked = await contacts.select('contact_name_id', 'client_id', 'is_inactive').forUpdate();
  } else {
    locked = [];
    for (const { contact_name_id } of await contacts.select('contact_name_id')) {
      const before = await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'contact', action: 'update', recordId: contact_name_id, requestCache,
      });
      if (before.client_id !== clientId) throw new RecordMutationNotFoundError('contact');
      locked.push(before);
    }
  }

  const changed: string[] = [];
  for (const before of locked) {
    if (Boolean(before.is_inactive) === inactive) continue;
    const contactId = before.contact_name_id;
    changed.push(contactId);
    const options = { actorUserId: user.user_id ?? undefined };
    if (inactive && command.archiveEventAt) {
      queueContactArchived(trx, tenant, { contactId, clientId }, options, command.archiveEventAt);
    } else {
      queueContactUpdated(trx, tenant, before, { ...before, is_inactive: inactive }, ['is_inactive'], options);
    }
  }
  if (changed.length) {
    await db.table('contacts').whereIn('contact_name_id', changed).update({ is_inactive: inactive });
  }
  // Archive can also repair active users linked to contacts already inactive.
  // Reactivation only restores users whose contact transitioned under our lock.
  const portalContactIds = inactive ? locked.map(({ contact_name_id }) => contact_name_id) : changed;
  await setPortalUsersInactive(trx, tenant, portalContactIds, inactive);
  return changed;
}

/**
 * A client merge moves ownership of the parent records together with their
 * contacts. The caller has locked and authorized both client rows.
 */
export async function authorizeContactReparenting(
  trx: Knex.Transaction,
  command: ContactActor & { sourceClientId: string; targetClientId: string },
): Promise<void> {
  const { tenant, user, requestCache } = command;
  const sourceClientId = canonicalUuid(command.sourceClientId);
  const targetClientId = canonicalUuid(command.targetClientId);
  const contacts = await tenantDb(trx, tenant).table('contacts')
    .where({ client_id: sourceClientId }).orderBy('contact_name_id').select('contact_name_id');
  for (const { contact_name_id } of contacts) {
    const locked = await authorizeRecordMutation(trx, {
      tenant, user, resourceType: 'contact', action: 'update', recordId: contact_name_id,
      destination: { clientId: targetClientId }, requestCache,
    });
    if (locked.client_id !== sourceClientId) throw new RecordMutationNotFoundError('contact');
  }
}

export async function deleteContactAs(trx: Knex.Transaction, command: ContactActor & {
  contactId: string;
  /** Passed in by the caller: the tags package depends on shared, so shared cannot import it. */
  deleteTags: (trx: Knex.Transaction, contactId: string) => Promise<unknown>;
}) {
  const { tenant, user, contactId } = command;
  const contact = await authorizeRecordMutation(trx, {
    tenant, user, resourceType: 'contact', action: 'delete', recordId: contactId,
    requestCache: command.requestCache,
  });
  const result = await runWithTenant(tenant, () =>
    deleteEntityWithValidation('contact', contactId, trx, tenant, async (conn, tenantId) => {
      const deleted = await deleteContactCascade(conn, tenantId, contactId, {
        deleteTags: command.deleteTags,
      });
      if (!deleted) throw new RecordMutationNotFoundError('contact');
    }, { reuseTransaction: true })
  );
  if (result.deleted) {
    const occurredAt = new Date().toISOString();
    const userId = user.user_id ?? undefined;
    registerAfterCommit(trx, () => publishNonCatalogWorkflowEvent({
      eventType: 'CONTACT_DELETED',
      payload: {
        contactId,
        clientId: contact.client_id ?? undefined,
        deletedByUserId: userId,
        deletedAt: occurredAt,
      },
      ctx: { tenantId: tenant, occurredAt, actor: userId ? { actorType: 'USER', actorUserId: userId } : undefined },
      idempotencyKey: `contact_deleted:${contactId}:${occurredAt}`,
    }), `CONTACT_DELETED contact=${contactId}`);
  }
  return result;
}
