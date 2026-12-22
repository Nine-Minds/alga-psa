import type { ContactPhoneNumberInput } from '@alga-psa/types';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { queueContactCreated, trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import type { Knex } from 'knex';
import { queueAmbiguousEntraMatch, queueEntraEmailConflict } from '../reconciliationQueueService';
import { isEmailOwnershipError, resolveContactEmailOwnership, type ContactEmailOwner } from '@alga-psa/shared/models/contactEmailOwnership';
import { findContactMatchesByEmail } from './contactMatcher';
import { upsertEntraContactLinkActive } from './contactLinkRepository';
import type { EntraSyncUser } from './types';
import { shouldReactivateInactiveMatch } from './inactiveMatchPolicy';
import type { EntraContactMatchCandidate } from './contactMatcher';
import { buildContactFieldSyncPatch, buildEntraContactPhoneNumbers } from './contactFieldSync';

export interface EntraLinkedContactResult {
  action: 'linked';
  /** True when the enabled field-sync rules actually changed a contact value. */
  fieldsUpdated: boolean;
  recovered: boolean;
  contactNameId: string;
  linkIdentity: {
    entraTenantId: string;
    entraObjectId: string;
  };
}

export interface EntraCreatedContactResult {
  action: 'created' | 'linked';
  /** Present so the result unions narrow cleanly on `action`; creation never counts as an update. */
  fieldsUpdated?: boolean;
  recovered?: boolean;
  /**
   * The identity is linked (by an operator's "link anyway", or because the contact was
   * moved) to a contact at another client, or at none. The link was refreshed; the
   * contact was not touched, and nothing else in this client's sync may touch it.
   */
  outsideSyncedClient?: boolean;
  contactNameId: string;
  linkIdentity: {
    entraTenantId: string;
    entraObjectId: string;
  };
}

export interface EntraAmbiguousContactResult {
  action: 'ambiguous';
  queueItemId: string;
  /** An operator already dismissed this identity's review item; it is not waiting for review. */
  dismissed: boolean;
}

/**
 * The identity's email already belongs to a contact at another client (or at none).
 * It was queued for an operator and skipped; nothing was linked or created.
 */
export interface EntraConflictContactResult {
  action: 'conflict';
  queueItemId: string;
  owner: ContactEmailOwner;
  /** An operator already dismissed this identity's review item; it is not waiting for review. */
  dismissed: boolean;
}

export type EntraReconcileContactResult =
  | EntraLinkedContactResult
  | EntraCreatedContactResult
  | EntraAmbiguousContactResult
  | EntraConflictContactResult;

export interface ReconcileEntraUserInput {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  user: EntraSyncUser;
  fieldSyncConfig?: Record<string, unknown>;
  allowDestructiveOperations?: boolean;
}

function fallbackDisplayName(user: EntraSyncUser): string {
  if (user.displayName && user.displayName.trim()) {
    return user.displayName.trim();
  }

  const givenName = user.givenName?.trim() || '';
  const surname = user.surname?.trim() || '';
  const fullName = `${givenName} ${surname}`.trim();
  if (fullName) {
    return fullName;
  }

  const emailIdentity = user.email || user.userPrincipalName || 'Entra Contact';
  return emailIdentity.split('@')[0] || emailIdentity;
}

/**
 * Whether the enabled field-sync rules would actually change the contact.
 * The caller reports this as the run's `updated` count, so it has to mean
 * "a value on this contact changed", not "a field-sync rule is enabled".
 */
async function detectContactFieldChanges(
  trx: Knex.Transaction,
  tenantId: string,
  contactNameId: string,
  directContactPatch: Record<string, unknown>,
  phoneNumbers: ContactPhoneNumberInput[] | undefined
): Promise<boolean> {
  const patchColumns = Object.keys(directContactPatch);

  if (patchColumns.length > 0) {
    const existing = await tenantDb(trx, tenantId).table('contacts')
      .where({ contact_name_id: contactNameId })
      .first(patchColumns);

    const changed = patchColumns.some((column) => {
      const nextValue = directContactPatch[column] ?? null;
      const currentValue = (existing as Record<string, unknown> | undefined)?.[column] ?? null;
      return nextValue !== currentValue;
    });

    if (changed) {
      return true;
    }
  }

  if (phoneNumbers === undefined) {
    return false;
  }

  const existingPhones = await tenantDb(trx, tenantId).table('contact_phone_numbers')
    .where({ contact_name_id: contactNameId })
    .orderBy('display_order')
    .select(['phone_number', 'canonical_type']);

  const describe = (rows: Array<{ phone_number?: unknown; canonical_type?: unknown }>): string =>
    JSON.stringify(rows.map((row) => [String(row.phone_number ?? ''), String(row.canonical_type ?? '')]));

  return describe(existingPhones) !== describe(phoneNumbers);
}

/** Public contact columns the Entra link/sync can change; Entra bookkeeping columns are intentionally excluded. */
function entraContactEventKeys(user: EntraSyncUser, fieldSyncConfig?: Record<string, unknown>): string[] {
  return Array.from(new Set([
    ...Object.keys(buildContactFieldSyncPatch(user, fieldSyncConfig || {})),
    'is_inactive',
    'contact_kind',
  ]));
}

async function upsertContactLink(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  contactNameId: string,
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>
): Promise<boolean> {
  const now = trx.fn.now();
  await upsertEntraContactLinkActive(trx, {
    tenantId,
    clientId,
    contactNameId,
    user,
  });

  const syncedFieldPatch = buildContactFieldSyncPatch(user, fieldSyncConfig || {});
  const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
    phone_numbers?: unknown;
  };

  const fieldsUpdated = await detectContactFieldChanges(
    trx,
    tenantId,
    contactNameId,
    directContactPatch,
    phone_numbers as ContactPhoneNumberInput[] | undefined
  );

  if (phone_numbers !== undefined) {
    await ContactModel.updateContact(
      contactNameId,
      {
        phone_numbers: phone_numbers as ReturnType<typeof buildEntraContactPhoneNumbers>,
      },
      tenantId,
      trx
    );
  }

  await tenantDb(trx, tenantId).table('contacts')
    .where({
      contact_name_id: contactNameId,
    })
    .update({
      ...(user.mailboxKind === 'shared' ? { contact_kind: 'shared_mailbox' } : {}),
      entra_object_id: user.entraObjectId,
      entra_sync_source: 'entra_sync',
      last_entra_sync_at: now,
      entra_user_principal_name: user.userPrincipalName,
      entra_account_enabled: user.accountEnabled,
      ...directContactPatch,
      updated_at: now,
    });

  return fieldsUpdated;
}

interface LinkedIdentityContact {
  contactNameId: string;
  clientId: string | null;
}

async function findExistingLinkedContact(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  user: EntraSyncUser
): Promise<LinkedIdentityContact | null> {
  const link = await tenantDb(conn, tenantId).table('entra_contact_links')
    .where({
      entra_tenant_id: user.entraTenantId,
      entra_object_id: user.entraObjectId,
    })
    .orderBy('updated_at', 'desc')
    .first(['contact_name_id']);
  if (!link?.contact_name_id) return null;

  const contactNameId = String(link.contact_name_id);
  const contact = await tenantDb(conn, tenantId).table('contacts')
    .where({ contact_name_id: contactNameId })
    .first(['client_id']);
  return { contactNameId, clientId: contact?.client_id ? String(contact.client_id) : null };
}

async function findExistingLinkedContactId(
  trx: Knex | Knex.Transaction,
  tenantId: string,
  user: EntraSyncUser
): Promise<string | null> {
  return (await findExistingLinkedContact(trx, tenantId, user))?.contactNameId ?? null;
}

/**
 * What the sync does with an identity that has no email match at the synced client.
 * One read-only decision, applied by the real run and reported by the preview, so the
 * two cannot disagree. The order matters: an identity already linked to a contact is
 * that contact, whatever its address says now.
 *
 * The sync of a client only ever writes to contacts at that client. An identity linked
 * to a contact elsewhere (an operator's "link anyway", or a contact moved to another
 * client) stays linked and accounted for, and nothing more.
 */
export type UnmatchedEntraUserDecision =
  | { kind: 'linked_identity'; contactNameId: string; outsideSyncedClient: boolean }
  | { kind: 'same_client_owner'; owner: ContactEmailOwner }
  | { kind: 'conflict'; owner: ContactEmailOwner }
  | { kind: 'free' };

export async function decideUnmatchedEntraUser(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<UnmatchedEntraUserDecision> {
  const linked = await findExistingLinkedContact(conn, tenantId, user);
  if (linked) {
    return { kind: 'linked_identity', contactNameId: linked.contactNameId, outsideSyncedClient: linked.clientId !== clientId };
  }
  const email = (user.email || user.userPrincipalName || '').trim().toLowerCase();
  if (!email) return { kind: 'free' };
  const owner = await resolveContactEmailOwnership(tenantId, email, conn as Knex.Transaction);
  if (!owner) return { kind: 'free' };
  return owner.clientId === clientId ? { kind: 'same_client_owner', owner } : { kind: 'conflict', owner };
}

/** The decision above, read-only, for the preflight. */
export async function previewUnmatchedEntraUser(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<UnmatchedEntraUserDecision> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return decideUnmatchedEntraUser(knex, tenantId, clientId, user);
  });
}

/** Record that the identity was seen, without writing to its contact or moving the link's client. */
async function touchEntraContactLink(
  trx: Knex.Transaction,
  tenantId: string,
  contactNameId: string,
  user: EntraSyncUser
): Promise<void> {
  const now = trx.fn.now();
  await tenantDb(trx, tenantId).table('entra_contact_links')
    .where({
      entra_tenant_id: user.entraTenantId,
      entra_object_id: user.entraObjectId,
      contact_name_id: contactNameId,
    })
    .update({ last_seen_at: now, last_synced_at: now, updated_at: now });
}

/**
 * What linking this match would change, computed without writing anything.
 *
 * The preflight has to answer "would this do anything?" with exactly the rule
 * the real sync applies, or the preview lies. It reuses the same patch builder
 * and the same change detector as upsertContactLink; the only difference is
 * that nothing is persisted afterwards.
 */
export async function previewLinkedContactChange(
  tenantId: string,
  matchedContact: EntraContactMatchCandidate,
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>
): Promise<{ alreadyLinked: boolean; fieldsWouldChange: boolean }> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    // Reads only: a preflight that opened a write transaction would be one
    // careless edit away from writing during a preview.
    const readConn = knex as unknown as Knex.Transaction;

    const linkedContactId = await findExistingLinkedContactId(readConn, tenantId, user);

    const syncedFieldPatch = buildContactFieldSyncPatch(user, fieldSyncConfig || {});
    const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
      phone_numbers?: unknown;
    };

    const fieldsWouldChange = await detectContactFieldChanges(
      readConn,
      tenantId,
      matchedContact.contactNameId,
      directContactPatch,
      phone_numbers as ContactPhoneNumberInput[] | undefined
    );

    return {
      alreadyLinked: linkedContactId === matchedContact.contactNameId,
      fieldsWouldChange,
    };
  });
}

export async function linkExistingMatchedContact(
  tenantId: string,
  clientId: string,
  matchedContact: EntraContactMatchCandidate,
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>
): Promise<EntraLinkedContactResult> {
  const result = await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx) =>
      trackContactUpdates(
        trx,
        tenantId,
        [matchedContact.contactNameId],
        entraContactEventKeys(user, fieldSyncConfig),
        async () => {
          const recoveredShared = user.mailboxKind === 'shared'
            ? await reactivateDisabledSharedMailboxContactInTransaction(trx, tenantId, matchedContact.contactNameId)
            : false;
          // Same rule as an ownership match in createContactForEntraUser: an inactive
          // contact at the synced client is that person, so it is linked and reactivated.
          const recoveredInactive = shouldReactivateInactiveMatch(matchedContact.isInactive, user)
            ? await reactivateInactiveContactInTransaction(trx, tenantId, matchedContact.contactNameId)
            : false;
          const recovered = recoveredShared || recoveredInactive;
          const changed = await upsertContactLink(
            trx,
            tenantId,
            clientId,
            matchedContact.contactNameId,
            user,
            fieldSyncConfig
          );
          return { fieldsUpdated: changed, recovered };
        }
      )
    );
  });

  return {
    action: 'linked',
    fieldsUpdated: result.fieldsUpdated,
    recovered: result.recovered,
    contactNameId: matchedContact.contactNameId,
    linkIdentity: {
      entraTenantId: user.entraTenantId,
      entraObjectId: user.entraObjectId,
    },
  };
}

/** Reactivate only contacts this filter previously deactivated. Dry runs report the change without writing. */
export async function reactivateExcludedEntraContact(tenantId: string, contactNameId: string, dryRun: boolean): Promise<boolean> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const query = db.table('contacts').where({ contact_name_id: contactNameId, entra_sync_status_reason: 'excluded_by_filter' });
    if (dryRun) return Boolean(await query.first('contact_name_id'));
    return withTransaction(knex, (trx) =>
      trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], async () => {
        const changed = await tenantDb(trx, tenantId)
          .table('contacts')
          .where({ contact_name_id: contactNameId, entra_sync_status_reason: 'excluded_by_filter' })
          .update({ is_inactive: false, entra_account_enabled: true, entra_sync_status: 'active', entra_sync_status_reason: null, updated_at: trx.fn.now() });
        return Number(changed) > 0;
      })
    );
  });
}

/** Reactivate only a previously imported shared mailbox disabled upstream. */
export async function reactivateDisabledSharedMailboxContact(
  tenantId: string,
  contactNameId: string,
  dryRun: boolean
): Promise<boolean> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    if (dryRun) {
      const db = tenantDb(knex, tenantId);
      return Boolean(await db.table('contacts').where({
        contact_name_id: contactNameId,
        is_inactive: true,
        contact_kind: 'shared_mailbox',
        entra_sync_status_reason: 'disabled_upstream',
      }).first('contact_name_id'));
    }
    return withTransaction(knex, (trx) =>
      trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
        reactivateDisabledSharedMailboxContactInTransaction(trx, tenantId, contactNameId)
      )
    );
  });
}

async function reactivateDisabledSharedMailboxContactInTransaction(
  trx: Knex.Transaction,
  tenantId: string,
  contactNameId: string
): Promise<boolean> {
  const db = tenantDb(trx, tenantId);
  const query = db.table('contacts').where({
    contact_name_id: contactNameId,
    is_inactive: true,
    contact_kind: 'shared_mailbox',
    entra_sync_status_reason: 'disabled_upstream',
  });
  const eligible = await query.first('contact_name_id');
  if (!eligible) return false;
  const changed = await db.table('contacts').where({
    contact_name_id: contactNameId,
    is_inactive: true,
    contact_kind: 'shared_mailbox',
    entra_sync_status_reason: 'disabled_upstream',
  }).update({
    is_inactive: false,
    entra_account_enabled: false,
    entra_sync_status: 'active',
    entra_sync_status_reason: null,
    updated_at: trx.fn.now(),
  });
  return Number(changed) > 0;
}

async function reactivateInactiveContactInTransaction(
  trx: Knex.Transaction,
  tenantId: string,
  contactNameId: string
): Promise<boolean> {
  const changed = await tenantDb(trx, tenantId).table('contacts')
    .where({ contact_name_id: contactNameId, is_inactive: true })
    .update({ is_inactive: false, updated_at: trx.fn.now() });
  return Number(changed) > 0;
}

export async function createContactForEntraUser(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser,
  managedTenantId: string | null = null
): Promise<EntraCreatedContactResult | EntraConflictContactResult> {
  const email = user.email || user.userPrincipalName;
  if (!email) {
    throw new Error('Cannot create contact for Entra user without email/UPN.');
  }

  const createdContact = await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const normalizedEmail = email.trim().toLowerCase();

    return withTransaction(knex, async (trx) => {
      // Same client: a primary or an additional address both mean "this is that person".
      const linkToSameClientOwner = async (owner: ContactEmailOwner) => {
        const ownerContactId = owner.contactNameId;
        const recovered = await trackContactUpdates(trx, tenantId, [ownerContactId], entraContactEventKeys(user), async () => {
          const reactivatedShared = user.mailboxKind === 'shared'
            ? await reactivateDisabledSharedMailboxContactInTransaction(trx, tenantId, ownerContactId)
            : false;
          const reactivatedInactive = shouldReactivateInactiveMatch(owner.isInactive, user)
            ? await reactivateInactiveContactInTransaction(trx, tenantId, ownerContactId)
            : false;
          await upsertContactLink(trx, tenantId, clientId, ownerContactId, user, {});
          return reactivatedShared || reactivatedInactive;
        });
        return { contactNameId: ownerContactId, action: 'linked' as const, recovered, outsideSyncedClient: false };
      };

      // One question decides everything below: is this identity already somebody, and if
      // not, who owns its address in the tenant?
      const decision = await decideUnmatchedEntraUser(trx, tenantId, clientId, user);
      if (decision.kind === 'linked_identity') {
        const linkedContactId = decision.contactNameId;
        if (decision.outsideSyncedClient) {
          await touchEntraContactLink(trx, tenantId, linkedContactId, user);
          return { contactNameId: linkedContactId, action: 'linked' as const, recovered: false, outsideSyncedClient: true };
        }
        const recovered = await trackContactUpdates(trx, tenantId, [linkedContactId], entraContactEventKeys(user), async () => {
          const reactivated = user.mailboxKind === 'shared'
            ? await reactivateDisabledSharedMailboxContactInTransaction(trx, tenantId, linkedContactId)
            : false;
          await upsertContactLink(trx, tenantId, clientId, linkedContactId, user, {});
          return reactivated;
        });
        return { contactNameId: linkedContactId, action: 'linked' as const, recovered, outsideSyncedClient: false };
      }
      if (decision.kind === 'conflict') {
        // Another client's contact, or one with no client. Never link across that boundary
        // automatically: the operator decides. The caller queues it and carries on.
        return { action: 'conflict' as const, owner: decision.owner };
      }
      if (decision.kind === 'same_client_owner') {
        return linkToSameClientOwner(decision.owner);
      }

      let createdContactNameId: string | null = null;
      let created: Awaited<ReturnType<typeof ContactModel.createContact>>;
      try {
        created = await ContactModel.createContact(
          {
            full_name: fallbackDisplayName(user),
            email: normalizedEmail,
            client_id: clientId,
            phone_numbers: buildEntraContactPhoneNumbers(user),
            role: user.jobTitle || undefined,
            is_inactive: false,
            ...(user.mailboxKind === 'shared' ? { contact_kind: 'shared_mailbox' } : {}),
          },
          tenantId,
          trx
        );
      } catch (error) {
        // Someone took the address between the check above and the insert. The sync never
        // surfaces EMAIL_EXISTS: decide on the new owner exactly as above.
        if (!isEmailOwnershipError(error)) throw error;
        return error.conflict.clientId === clientId
          ? linkToSameClientOwner(error.conflict)
          : { action: 'conflict' as const, owner: error.conflict };
      }
      createdContactNameId = String(created.contact_name_id);

      await upsertContactLink(trx, tenantId, clientId, createdContactNameId, user, {});
      // One contact.created describing the final row (link patch included), not created + updated.
      const finalRow = await ContactModel.getContactById(createdContactNameId, tenantId, trx);
      queueContactCreated(trx, tenantId, (finalRow ?? created) as any);
      return { contactNameId: createdContactNameId, action: 'created' as const };
    });
  });

  if (createdContact.action === 'conflict') {
    // Outside the transaction: the queue write must survive, and nothing above wrote anything.
    const queued = await queueEntraEmailConflict({
      tenantId,
      managedTenantId,
      clientId,
      user,
      owner: createdContact.owner,
    });
    return {
      action: 'conflict',
      queueItemId: queued.queueItemId,
      owner: createdContact.owner,
      dismissed: queued.dismissed,
    };
  }

  return {
    action: createdContact.action,
    ...(createdContact.action === 'linked'
      ? { recovered: createdContact.recovered, outsideSyncedClient: createdContact.outsideSyncedClient }
      : {}),
    contactNameId: createdContact.contactNameId,
    linkIdentity: {
      entraTenantId: user.entraTenantId,
      entraObjectId: user.entraObjectId,
    },
  };
}

export async function queueAmbiguousContactMatch(
  tenantId: string,
  clientId: string,
  managedTenantId: string | null,
  user: EntraSyncUser,
  candidates: EntraContactMatchCandidate[]
): Promise<EntraAmbiguousContactResult> {
  const queued = await queueAmbiguousEntraMatch({
    tenantId,
    clientId,
    managedTenantId,
    user,
    candidates,
  });

  return {
    action: 'ambiguous',
    queueItemId: queued.queueItemId,
    dismissed: queued.dismissed,
  };
}

export async function reconcileEntraUserToContact(
  input: ReconcileEntraUserInput
): Promise<EntraReconcileContactResult> {
  if (input.allowDestructiveOperations) {
    throw new Error('Entra sync is non-destructive: delete/purge operations are not allowed.');
  }

  const candidates = await findContactMatchesByEmail(input.tenantId, input.clientId, input.user);
  if (candidates.length > 1) {
    return queueAmbiguousContactMatch(
      input.tenantId,
      input.clientId,
      input.managedTenantId,
      input.user,
      candidates
    );
  }

  if (candidates.length === 1) {
    return linkExistingMatchedContact(
      input.tenantId,
      input.clientId,
      candidates[0],
      input.user,
      input.fieldSyncConfig
    );
  }

  return createContactForEntraUser(input.tenantId, input.clientId, input.user, input.managedTenantId);
}
