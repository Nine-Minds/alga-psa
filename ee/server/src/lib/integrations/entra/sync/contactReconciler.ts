import type { ContactPhoneNumberInput } from '@alga-psa/types';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import {
  isEmailOwnershipError,
  resolveContactEmailOwnership,
  type ContactEmailOwner,
} from '@alga-psa/shared/models/contactEmailOwnership';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { queueContactCreated, trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import type { Knex } from 'knex';
import {
  queueAmbiguousEntraMatch,
  queueEntraEmailConflict,
  readEntraEmailConflictStandingWithDb,
} from '../reconciliationQueueService';
import {
  findContactMatchesByEmail,
  findExistingLinkedContactForClient,
  type EntraContactMatchCandidate,
} from './contactMatcher';
import {
  EntraContactLinkGuardError,
  upsertEntraContactLinkActive,
  type EntraContactLinkWriteGuard,
} from './contactLinkRepository';
import {
  acquireEntraIdentityTransitionLock,
  isKnexTransaction,
  lockAndValidateManagedDirectoryMappings,
} from './transitionCommitGuards';
import type { EntraSyncUser } from './types';
import { buildContactFieldSyncPatch, buildEntraContactPhoneNumbers } from './contactFieldSync';
import { canReactivateEntraContactOnSync } from './contactTransitionHistory';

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
  contactNameId: string;
  linkIdentity: {
    entraTenantId: string;
    entraObjectId: string;
  };
}

export interface EntraAmbiguousContactResult {
  action: 'ambiguous';
  queueItemId: string;
}

/**
 * The identity's email already belongs to a contact at another client (or at none). It was
 * queued for review and skipped: no contact, link or portal user was created.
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

export interface ReconcileEntraUserInput extends EntraContactLinkWriteGuard {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  user: EntraSyncUser;
  fieldSyncConfig?: Record<string, unknown>;
  allowDestructiveOperations?: boolean;
}

function requireClientId(clientId: string, context: string): string {
  const trimmed = typeof clientId === 'string' ? clientId.trim() : '';
  if (!trimmed) {
    throw new EntraContactLinkGuardError(
      'MISSING_CLIENT_ID',
      `A valid owning clientId is required to ${context}.`
    );
  }
  return trimmed;
}

function assertMatchedContactClient(
  clientId: string,
  matchedContact: EntraContactMatchCandidate
): void {
  if (!matchedContact.clientId || matchedContact.clientId !== clientId) {
    throw new EntraContactLinkGuardError(
      'CONTACT_CLIENT_MISMATCH',
      `Matched contact ${matchedContact.contactNameId} belongs to client ${matchedContact.clientId ?? 'none'}, not ${clientId}.`,
      {
        clientId,
        contactClientId: matchedContact.clientId,
        contactNameId: matchedContact.contactNameId,
      }
    );
  }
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
  clientId: string,
  contactNameId: string,
  directContactPatch: Record<string, unknown>,
  phoneNumbers: ContactPhoneNumberInput[] | undefined
): Promise<boolean> {
  const patchColumns = Object.keys(directContactPatch);

  if (patchColumns.length > 0) {
    const existing = await tenantDb(trx, tenantId).table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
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
    .select(['phone_number', 'canonical_type', 'extension']);

  const describe = (
    rows: Array<{ phone_number?: unknown; canonical_type?: unknown; extension?: unknown }>
  ): string =>
    JSON.stringify(
      rows.map((row) => [
        String(row.phone_number ?? ''),
        String(row.canonical_type ?? ''),
        String(row.extension ?? ''),
      ])
    );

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
  fieldSyncConfig?: Record<string, unknown>,
  linkGuard?: EntraContactLinkWriteGuard
): Promise<boolean> {
  const now = trx.fn.now();
  await upsertEntraContactLinkActive(trx, {
    tenantId,
    clientId,
    contactNameId,
    user,
    ...(linkGuard ?? {}),
  });

  const syncedFieldPatch = buildContactFieldSyncPatch(user, fieldSyncConfig || {});
  const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
    phone_numbers?: unknown;
  };

  const fieldsUpdated = await detectContactFieldChanges(
    trx,
    tenantId,
    clientId,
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

  let shouldPromoteSharedMailboxKind = false;
  if (user.mailboxKind === 'shared') {
    const currentContact = await tenantDb(trx, tenantId)
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first(['is_inactive']);
    shouldPromoteSharedMailboxKind = Boolean(currentContact && !currentContact.is_inactive);
  }

  await tenantDb(trx, tenantId).table('contacts')
    .where({
      contact_name_id: contactNameId,
      client_id: clientId,
    })
    .update({
      ...(shouldPromoteSharedMailboxKind ? { contact_kind: 'shared_mailbox' } : {}),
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

async function findExistingLinkedContactId(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<string | null> {
  const existing = await tenantDb(trx, tenantId).table('entra_contact_links')
    .where({
      client_id: clientId,
      entra_tenant_id: user.entraTenantId,
      entra_object_id: user.entraObjectId,
    })
    .orderBy('updated_at', 'desc')
    .first(['contact_name_id']);

  return existing?.contact_name_id ? String(existing.contact_name_id) : null;
}

async function findExistingClientContactByEmail(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  email: string
): Promise<string | null> {
  const existing = await tenantDb(trx, tenantId).table('contacts')
    .where({
      client_id: clientId,
    })
    .andWhereRaw('lower(email) = ?', [email.trim().toLowerCase()])
    .orderBy('updated_at', 'desc')
    .first(['contact_name_id']);

  return existing?.contact_name_id ? String(existing.contact_name_id) : null;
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
  clientId: string,
  matchedContact: EntraContactMatchCandidate,
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>
): Promise<{ alreadyLinked: boolean; fieldsWouldChange: boolean }> {
  const scopedClientId = requireClientId(clientId, 'preview an Entra contact link');
  assertMatchedContactClient(scopedClientId, matchedContact);

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    // Reads only: a preflight that opened a write transaction would be one
    // careless edit away from writing during a preview.
    const readConn = knex as unknown as Knex.Transaction;

    const linkedContactId = await findExistingLinkedContactId(readConn, tenantId, scopedClientId, user);

    const syncedFieldPatch = buildContactFieldSyncPatch(user, fieldSyncConfig || {});
    const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
      phone_numbers?: unknown;
    };

    const fieldsWouldChange = await detectContactFieldChanges(
      readConn,
      tenantId,
      scopedClientId,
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
  fieldSyncConfig?: Record<string, unknown>,
  linkGuard?: EntraContactLinkWriteGuard
): Promise<EntraLinkedContactResult> {
  const scopedClientId = requireClientId(clientId, 'link an Entra contact');
  assertMatchedContactClient(scopedClientId, matchedContact);

  const result = await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx) => {
      // Strict total lock order: Steps 1 & 2 (directory + sorted mappings) before Step 3 (advisory lock).
      if (isKnexTransaction(trx) || linkGuard?.expectedSiblingMappings !== undefined) {
        await lockAndValidateManagedDirectoryMappings(trx, {
          tenantId,
          managedTenantId: linkGuard?.managedTenantId,
          entraTenantId: user.entraTenantId,
          expectedSiblingMappings: linkGuard?.expectedSiblingMappings,
        });
      }
      await acquireEntraIdentityTransitionLock(trx, {
        tenantId,
        entraTenantId: user.entraTenantId,
        entraObjectId: user.entraObjectId,
      });
      return trackContactUpdates(
        trx,
        tenantId,
        [matchedContact.contactNameId],
        entraContactEventKeys(user, fieldSyncConfig),
        async () => {
          const recovered = user.mailboxKind === 'shared'
            ? await reactivateDisabledSharedMailboxContactInTransaction(
                trx,
                tenantId,
                scopedClientId,
                matchedContact.contactNameId
              )
            : false;
          const changed = await upsertContactLink(
            trx,
            tenantId,
            scopedClientId,
            matchedContact.contactNameId,
            user,
            fieldSyncConfig,
            linkGuard
          );
          return { fieldsUpdated: changed, recovered };
        }
      );
    });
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
export async function reactivateExcludedEntraContact(
  tenantId: string,
  clientId: string,
  contactNameId: string,
  dryRun: boolean,
  user: Pick<EntraSyncUser, 'accountEnabled' | 'mailboxKind'>
): Promise<boolean> {
  const scopedClientId = requireClientId(clientId, 'reactivate an excluded Entra contact');
  const filterWhere = {
    contact_name_id: contactNameId,
    client_id: scopedClientId,
    is_inactive: true,
    entra_sync_status_reason: 'excluded_by_filter',
  };
  const selectColumns = [
    'contact_name_id',
    'client_id',
    'is_inactive',
    'entra_sync_status_reason',
    'contact_kind',
  ];
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    if (dryRun) {
      const contact = await tenantDb(knex, tenantId)
        .table('contacts')
        .where(filterWhere)
        .first(selectColumns);
      if (!contact) return false;
      return canReactivateEntraContactOnSync(
        {
          isInactive: Boolean(contact.is_inactive),
          entraSyncStatusReason: contact.entra_sync_status_reason ?? null,
          contactKind: contact.contact_kind ?? null,
        },
        user
      );
    }
    return withTransaction(knex, (trx) =>
      trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], async () => {
        const db = tenantDb(trx, tenantId);
        const contact = await db.table('contacts').where(filterWhere).first(selectColumns);
        if (
          !contact ||
          !canReactivateEntraContactOnSync(
            {
              isInactive: Boolean(contact.is_inactive),
              entraSyncStatusReason: contact.entra_sync_status_reason ?? null,
              contactKind: contact.contact_kind ?? null,
            },
            user
          )
        ) {
          return false;
        }
        const changed = await db
          .table('contacts')
          .where(filterWhere)
          .update({
            is_inactive: false,
            entra_account_enabled: true,
            entra_sync_status: 'active',
            entra_sync_status_reason: null,
            updated_at: trx.fn.now(),
          });
        return Number(changed) > 0;
      })
    );
  });
}

/** Reactivate only a previously imported shared mailbox disabled upstream. */
export async function reactivateDisabledSharedMailboxContact(
  tenantId: string,
  clientId: string,
  contactNameId: string,
  dryRun: boolean
): Promise<boolean> {
  const scopedClientId = requireClientId(clientId, 'reactivate a shared mailbox contact');
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    if (dryRun) {
      const db = tenantDb(knex, tenantId);
      return Boolean(await db.table('contacts').where({
        contact_name_id: contactNameId,
        client_id: scopedClientId,
        is_inactive: true,
        contact_kind: 'shared_mailbox',
        entra_sync_status_reason: 'disabled_upstream',
      }).first('contact_name_id'));
    }
    return withTransaction(knex, (trx) =>
      trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
        reactivateDisabledSharedMailboxContactInTransaction(trx, tenantId, scopedClientId, contactNameId)
      )
    );
  });
}

async function reactivateDisabledSharedMailboxContactInTransaction(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  contactNameId: string
): Promise<boolean> {
  const db = tenantDb(trx, tenantId);
  const query = db.table('contacts').where({
    contact_name_id: contactNameId,
    client_id: clientId,
    is_inactive: true,
    contact_kind: 'shared_mailbox',
    entra_sync_status_reason: 'disabled_upstream',
  });
  const eligible = await query.first('contact_name_id');
  if (!eligible) return false;
  const changed = await db.table('contacts').where({
    contact_name_id: contactNameId,
    client_id: clientId,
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

export async function createContactForEntraUser(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>,
  linkGuard?: EntraContactLinkWriteGuard
): Promise<EntraCreatedContactResult | EntraConflictContactResult> {
  const scopedClientId = requireClientId(clientId, 'create an Entra contact');
  const email = user.email || user.userPrincipalName;
  if (!email) {
    throw new Error('Cannot create contact for Entra user without email/UPN.');
  }

  const createdContact = await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const normalizedEmail = email.trim().toLowerCase();

    return withTransaction(knex, async (trx) => {
      // Strict total lock order: Steps 1 & 2 (directory + sorted mappings) before Step 3 (advisory lock).
      if (isKnexTransaction(trx) || linkGuard?.expectedSiblingMappings !== undefined) {
        await lockAndValidateManagedDirectoryMappings(trx, {
          tenantId,
          managedTenantId: linkGuard?.managedTenantId,
          entraTenantId: user.entraTenantId,
          expectedSiblingMappings: linkGuard?.expectedSiblingMappings,
        });
      }
      await acquireEntraIdentityTransitionLock(trx, {
        tenantId,
        entraTenantId: user.entraTenantId,
        entraObjectId: user.entraObjectId,
      });
      const linkedContactId = await findExistingLinkedContactId(trx, tenantId, scopedClientId, user);
      if (linkedContactId) {
        const { fieldsUpdated, recovered } = await trackContactUpdates(
          trx,
          tenantId,
          [linkedContactId],
          entraContactEventKeys(user, fieldSyncConfig),
          async () => {
            const reactivated = user.mailboxKind === 'shared'
              ? await reactivateDisabledSharedMailboxContactInTransaction(
                  trx,
                  tenantId,
                  scopedClientId,
                  linkedContactId
                )
              : false;
            const changed = await upsertContactLink(
              trx,
              tenantId,
              scopedClientId,
              linkedContactId,
              user,
              fieldSyncConfig,
              linkGuard
            );
            return { fieldsUpdated: changed, recovered: reactivated };
          }
        );
        return { contactNameId: linkedContactId, action: 'linked' as const, fieldsUpdated, recovered };
      }

      let existingClientContactId = await findExistingClientContactByEmail(
        trx,
        tenantId,
        scopedClientId,
        normalizedEmail
      );
      // Who holds this address anywhere in the tenant (primary or additional)? Held at this
      // client (e.g. as an additional address): that is the contact to link. Held at another
      // client or at none: never link across that boundary, never create.
      let conflictOwner: ContactEmailOwner | null = null;
      if (!existingClientContactId) {
        const owner = await resolveContactEmailOwnership(tenantId, normalizedEmail, trx);
        if (owner?.clientId === scopedClientId) {
          existingClientContactId = owner.contactNameId;
        } else {
          conflictOwner = owner;
        }
      }
      if (conflictOwner) {
        return { action: 'conflict' as const, owner: conflictOwner };
      }
      if (existingClientContactId) {
        const { fieldsUpdated, recovered } = await trackContactUpdates(
          trx,
          tenantId,
          [existingClientContactId],
          entraContactEventKeys(user, fieldSyncConfig),
          async () => {
            const reactivated = user.mailboxKind === 'shared'
              ? await reactivateDisabledSharedMailboxContactInTransaction(
                  trx,
                  tenantId,
                  scopedClientId,
                  existingClientContactId
                )
              : false;
            const changed = await upsertContactLink(
              trx,
              tenantId,
              scopedClientId,
              existingClientContactId,
              user,
              fieldSyncConfig,
              linkGuard
            );
            return { fieldsUpdated: changed, recovered: reactivated };
          }
        );
        return {
          contactNameId: existingClientContactId,
          action: 'linked' as const,
          fieldsUpdated,
          recovered,
        };
      }

      let createdContactNameId: string | null = null;
      let created: Awaited<ReturnType<typeof ContactModel.createContact>>;
      try {
        created = await ContactModel.createContact(
          {
            full_name: fallbackDisplayName(user),
            email: normalizedEmail,
            client_id: scopedClientId,
            phone_numbers: buildEntraContactPhoneNumbers(user),
            role: user.jobTitle || undefined,
            is_inactive: false,
            ...(user.mailboxKind === 'shared' ? { contact_kind: 'shared_mailbox' } : {}),
          },
          tenantId,
          trx
        );
      } catch (error) {
        // Someone took the address between the check above and the insert: same outcome as
        // the check. Any other failure keeps the engine's per-user "failed" handling.
        if (!isEmailOwnershipError(error)) throw error;
        return { action: 'conflict' as const, owner: error.conflict };
      }
      createdContactNameId = String(created.contact_name_id);

      await upsertContactLink(trx, tenantId, scopedClientId, createdContactNameId, user, {}, linkGuard);
      // One contact.created describing the final row (link patch included), not created + updated.
      const finalRow = await ContactModel.getContactById(createdContactNameId, tenantId, trx);
      queueContactCreated(trx, tenantId, (finalRow ?? created) as any);
      return { contactNameId: createdContactNameId, action: 'created' as const };
    });
  });

  if (createdContact.action === 'conflict') {
    // Outside the transaction: nothing above wrote anything, and the queue write must survive.
    const queued = await queueEntraEmailConflict({
      tenantId,
      managedTenantId: linkGuard?.managedTenantId ?? null,
      clientId: scopedClientId,
      mappingId: linkGuard?.mappingId ?? null,
      ...(linkGuard?.expectedMappingRevision !== undefined
        ? { mappingRevision: linkGuard.expectedMappingRevision }
        : {}),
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
      ? { fieldsUpdated: createdContact.fieldsUpdated, recovered: createdContact.recovered }
      : {}),
    contactNameId: createdContact.contactNameId,
    linkIdentity: {
      entraTenantId: user.entraTenantId,
      entraObjectId: user.entraObjectId,
    },
  };
}

/**
 * What a create would run into, read-only, for the dry run. It asks the question the real
 * run asks (who holds this address in the tenant?), so the preview never promises a create
 * the run would refuse.
 */
export async function previewEmailOwnershipForCreate(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<
  | { kind: 'free' }
  | { kind: 'same_client_owner' }
  /** `dismissed`: an operator already dismissed this identity's review item, so the run skips it (as the real run does). */
  | { kind: 'conflict'; owner: ContactEmailOwner; dismissed: boolean }
> {
  const email = (user.email || user.userPrincipalName || '').trim().toLowerCase();
  if (!email) return { kind: 'free' };
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    // Reads only, like previewLinkedContactChange: a preview never opens a write transaction.
    const owner = await resolveContactEmailOwnership(tenantId, email, knex as unknown as Knex.Transaction);
    if (!owner) return { kind: 'free' as const };
    if (owner.clientId === clientId) return { kind: 'same_client_owner' as const };
    const standing = await readEntraEmailConflictStandingWithDb(knex, tenantId, user);
    return { kind: 'conflict' as const, owner, dismissed: standing?.status === 'dismissed' };
  });
}

export async function queueAmbiguousContactMatch(
  tenantId: string,
  clientId: string,
  managedTenantId: string | null,
  user: EntraSyncUser,
  candidates: EntraContactMatchCandidate[],
  options?: { mappingId?: string | null; mappingRevision?: number }
): Promise<EntraAmbiguousContactResult> {
  const queued = await queueAmbiguousEntraMatch({
    tenantId,
    clientId,
    managedTenantId,
    user,
    candidates,
    ...(options?.mappingId ? { mappingId: options.mappingId } : {}),
    ...(options?.mappingRevision !== undefined ? { mappingRevision: options.mappingRevision } : {}),
  });

  return {
    action: 'ambiguous',
    queueItemId: queued.queueItemId,
  };
}

export async function reconcileEntraUserToContact(
  input: ReconcileEntraUserInput
): Promise<EntraReconcileContactResult> {
  if (input.allowDestructiveOperations) {
    throw new Error('Entra sync is non-destructive: delete/purge operations are not allowed.');
  }

  const scopedClientId = requireClientId(input.clientId, 'reconcile an Entra contact');
  const linkGuard: EntraContactLinkWriteGuard = {
    managedTenantId: input.managedTenantId,
    mappingId: input.mappingId,
    expectedMappingRevision: input.expectedMappingRevision,
    expectedPriorClientId: input.expectedPriorClientId,
    expectedPriorContactNameId: input.expectedPriorContactNameId,
    expectedPriorLinkId: input.expectedPriorLinkId,
    expectedPriorIsActive: input.expectedPriorIsActive,
    expectedPriorLinkStatus: input.expectedPriorLinkStatus,
    expectedSiblingMappings: input.expectedSiblingMappings,
    snapshotFreshness: input.snapshotFreshness,
    transitionKind: input.transitionKind,
    effectRegistry: input.effectRegistry,
    syncRunId: input.syncRunId,
    checkPendingEffects: input.checkPendingEffects,
  };

  const existingLinked = await findExistingLinkedContactForClient(
    input.tenantId,
    scopedClientId,
    input.user
  );
  if (existingLinked) {
    return linkExistingMatchedContact(
      input.tenantId,
      scopedClientId,
      existingLinked,
      input.user,
      input.fieldSyncConfig,
      linkGuard
    );
  }

  const candidates = await findContactMatchesByEmail(input.tenantId, scopedClientId, input.user);
  if (candidates.length > 1) {
    return queueAmbiguousContactMatch(
      input.tenantId,
      scopedClientId,
      input.managedTenantId,
      input.user,
      candidates,
      {
        mappingId: input.mappingId,
        mappingRevision: input.expectedMappingRevision,
      }
    );
  }

  if (candidates.length === 1) {
    return linkExistingMatchedContact(
      input.tenantId,
      scopedClientId,
      candidates[0],
      input.user,
      input.fieldSyncConfig,
      linkGuard
    );
  }

  return createContactForEntraUser(
    input.tenantId,
    scopedClientId,
    input.user,
    input.fieldSyncConfig,
    linkGuard
  );
}
