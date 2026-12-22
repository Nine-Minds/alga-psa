import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import {
  acquireEntraIdentityTransitionLock,
  assertNotPendingReconciliation,
  selectCanonicalEntraLinkForUpdate,
} from './transitionCommitGuards';

export interface EntraIdentityRef {
  entraTenantId: string;
  entraObjectId: string;
}

function requireClientId(clientId: string): string {
  const trimmed = typeof clientId === 'string' ? clientId.trim() : '';
  if (!trimmed) {
    throw new Error('clientId is required for Entra disable and exclusion operations.');
  }
  return trimmed;
}

async function markIdentityInactive(
  tenantId: string,
  clientId: string,
  identity: EntraIdentityRef,
  reason: string,
  accountEnabled = false,
  protectSharedMailboxes = false
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenantId);
      const now = trx.fn.now();

      // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
      await acquireEntraIdentityTransitionLock(trx, {
        tenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
      });

      // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
      const existingLink = await selectCanonicalEntraLinkForUpdate(
        trx,
        tenantId,
        identity.entraTenantId,
        identity.entraObjectId
      );

      if (!existingLink?.link_id) {
        return 0;
      }

      // Refuse legacy mutations while the identity is mid-recovery.
      await assertNotPendingReconciliation(trx, {
        tenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        existingLink,
      });

      if (String(existingLink.client_id ?? '') !== scopedClientId) {
        return 0;
      }

      const contactNameId = String(existingLink.contact_name_id);
      const contactQuery = db
        .table('contacts')
        .where({
          client_id: scopedClientId,
          contact_name_id: contactNameId,
        });
      if (protectSharedMailboxes) {
        contactQuery.whereRaw('contact_kind IS DISTINCT FROM ?', ['shared_mailbox']);
      }
      const eligibleContact = await contactQuery.first(['contact_name_id']);
      if (!eligibleContact?.contact_name_id) {
        return 0;
      }

      // Step 4 write before Step 5 write: update entra_contact_links before contacts.
      await db
        .table('entra_contact_links')
        .where({
          link_id: existingLink.link_id,
          client_id: scopedClientId,
          entra_tenant_id: identity.entraTenantId,
          entra_object_id: identity.entraObjectId,
          contact_name_id: contactNameId,
        })
        .update({
          is_active: false,
          link_status: 'inactive',
          last_synced_at: now,
          updated_at: now,
        });

      await trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
        db
          .table('contacts')
          .where({
            client_id: scopedClientId,
            contact_name_id: contactNameId,
          })
          .update({
            is_inactive: true,
            entra_account_enabled: accountEnabled,
            entra_sync_status: 'inactive',
            entra_sync_status_reason: reason,
            last_entra_sync_at: now,
            updated_at: now,
          })
      );

      return 1;
    });
  });
}

/**
 * How many contacts marking these identities inactive would touch, without
 * touching any of them.
 *
 * F8: markDisabledEntraUsersInactive runs outside executeEntraSync and was not
 * dry-run guarded, so a "preview" would have deactivated real contacts. The
 * preflight calls this instead — same query that decides which contacts the
 * real run updates, minus the update.
 */
export async function countEntraIdentityLinkedContacts(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  const linked = await selectLinkedEntraIdentities(tenantId, clientId, identities);
  return linked.reduce((total, entry) => total + entry.linkedContactCount, 0);
}

export interface LinkedEntraIdentity<T extends EntraIdentityRef = EntraIdentityRef> {
  identity: T;
  linkedContactCount: number;
}

/**
 * Which of these identities are actually linked to a contact, and to how many.
 *
 * The preview needs the *which*, not just the total: a disabled Microsoft
 * account that was never synced here has no contact to mark inactive, and
 * listing it under "Marked inactive" promises a change that will not happen.
 */
export async function selectLinkedEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<Array<LinkedEntraIdentity<T>>> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) {
    return [];
  }

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    const linked: Array<LinkedEntraIdentity<T>> = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const links = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
        })
        .whereRaw('contact.contact_kind IS DISTINCT FROM ?', ['shared_mailbox'])
        .select('link.contact_name_id');

      if (links.length > 0) {
        linked.push({ identity, linkedContactCount: links.length });
      }
    }

    return linked;
  });
}

/** Remove identities whose linked contact is a previously classified shared mailbox. */
export async function excludeSharedMailboxEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<T[]> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const safe: T[] = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const shared = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
        })
        .where({ 'contact.contact_kind': 'shared_mailbox' })
        .first('contact.contact_name_id');
      if (!shared) safe.push(identity);
    }
    return safe;
  });
}

/** Contacts an exclusion can actually deactivate; keep preview aligned with the write guard. */
export async function selectDeactivatableExcludedEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<Array<LinkedEntraIdentity<T>>> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const eligible: Array<LinkedEntraIdentity<T>> = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const links = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
          'link.is_active': true,
          'contact.is_inactive': false,
        })
        .whereNull('contact.entra_sync_status_reason')
        .select('link.contact_name_id');
      if (links.length > 0) eligible.push({ identity, linkedContactCount: links.length });
    }
    return eligible;
  });
}

export async function markDisabledEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await markIdentityInactive(tenantId, scopedClientId, identity, 'disabled_upstream', false, true);
  }
  return updated;
}

export async function markExcludedEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      return withTransaction(knex, async (trx) => {
        const db = tenantDb(trx, tenantId);

        // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
        await acquireEntraIdentityTransitionLock(trx, {
          tenantId,
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        });

        // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
        const existingLink = await selectCanonicalEntraLinkForUpdate(
          trx,
          tenantId,
          identity.entraTenantId,
          identity.entraObjectId
        );

        if (!existingLink?.link_id) {
          return 0;
        }

        // Refuse legacy mutations while the identity is mid-recovery.
        await assertNotPendingReconciliation(trx, {
          tenantId,
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
          existingLink,
        });

        if (
          String(existingLink.client_id ?? '') !== scopedClientId ||
          !Boolean(existingLink.is_active)
        ) {
          return 0;
        }

        const contactNameId = String(existingLink.contact_name_id);
        const eligibleContact = await db
          .table('contacts')
          .where({
            client_id: scopedClientId,
            contact_name_id: contactNameId,
            is_inactive: false,
          })
          .whereNull('entra_sync_status_reason')
          .first(['contact_name_id']);
        if (!eligibleContact?.contact_name_id) {
          return 0;
        }

        const now = trx.fn.now();

        // Step 4 write before Step 5 write: update entra_contact_links before contacts.
        await db
          .table('entra_contact_links')
          .where({
            link_id: existingLink.link_id,
            client_id: scopedClientId,
            entra_tenant_id: identity.entraTenantId,
            entra_object_id: identity.entraObjectId,
            contact_name_id: contactNameId,
            is_active: true,
          })
          .update({
            is_active: false,
            link_status: 'inactive',
            last_synced_at: now,
            updated_at: now,
          });

        await trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
          db
            .table('contacts')
            .where({
              client_id: scopedClientId,
              contact_name_id: contactNameId,
              is_inactive: false,
            })
            .whereNull('entra_sync_status_reason')
            .update({
              is_inactive: true,
              entra_account_enabled: true,
              entra_sync_status: 'inactive',
              entra_sync_status_reason: 'excluded_by_filter',
              last_entra_sync_at: now,
              updated_at: now,
            })
        );

        return 1;
      });
    });
  }
  return updated;
}

export async function markDeletedEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await markIdentityInactive(tenantId, scopedClientId, identity, 'deleted_upstream');
  }
  return updated;
}
