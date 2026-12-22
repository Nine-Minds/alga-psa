import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import type { Knex } from 'knex';

export interface EntraIdentityRef {
  entraTenantId: string;
  entraObjectId: string;
}

/**
 * A client's sync changes contacts at that client only. When `clientId` is given, a link
 * to a contact elsewhere (an operator's cross-client "link anyway", or a contact since
 * moved to another client) is left alone. Omitted means every linked contact, which is
 * what tenant-wide lifecycle events (a deleted Microsoft account) want.
 */
type SyncedClientScope = string | undefined;

async function markIdentityInactive(
  tenantId: string,
  identity: EntraIdentityRef,
  reason: string,
  accountEnabled = false,
  protectSharedMailboxes = false,
  clientId: SyncedClientScope = undefined
): Promise<number> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenantId);
      const now = trx.fn.now();
      const links = await db.table('entra_contact_links')
        .where({
          entra_tenant_id: identity.entraTenantId,
          entra_object_id: identity.entraObjectId,
        })
        .select(['contact_name_id']);

      if (links.length === 0) {
        return 0;
      }

      const linkedContactIds = links.map((row: any) => String(row.contact_name_id));
      let contactIds = linkedContactIds;
      if (protectSharedMailboxes || clientId !== undefined) {
        const contactQuery = db.table('contacts').whereIn('contact_name_id', linkedContactIds);
        if (protectSharedMailboxes) contactQuery.whereRaw('contact_kind IS DISTINCT FROM ?', ['shared_mailbox']);
        if (clientId !== undefined) contactQuery.where({ client_id: clientId });
        const contacts = await contactQuery.select(['contact_name_id']);
        contactIds = contacts.map((row: any) => String(row.contact_name_id));
      }
      if (contactIds.length === 0) return 0;
      await trackContactUpdates(trx, tenantId, contactIds, ['is_inactive'], () =>
        db.table('contacts')
          .whereIn('contact_name_id', contactIds)
          .update({
            is_inactive: true,
            entra_account_enabled: accountEnabled,
            entra_sync_status: 'inactive',
            entra_sync_status_reason: reason,
            last_entra_sync_at: now,
            updated_at: now,
          })
      );

      const linkUpdateQuery = db.table('entra_contact_links').where({
          entra_tenant_id: identity.entraTenantId,
          entra_object_id: identity.entraObjectId,
        });
      if (protectSharedMailboxes || clientId !== undefined) linkUpdateQuery.whereIn('contact_name_id', contactIds);
      await linkUpdateQuery.update({
          is_active: false,
          link_status: 'inactive',
          last_synced_at: now,
          updated_at: now,
        });

      return contactIds.length;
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
  identities: EntraIdentityRef[]
): Promise<number> {
  const linked = await selectLinkedEntraIdentities(tenantId, identities);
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
  identities: T[],
  clientId: SyncedClientScope = undefined
): Promise<Array<LinkedEntraIdentity<T>>> {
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
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
        })
        .whereRaw('contact.contact_kind IS DISTINCT FROM ?', ['shared_mailbox'])
        .modify((builder: Knex.QueryBuilder) => {
          if (clientId !== undefined) builder.where('contact.client_id', clientId);
        })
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
  identities: T[]
): Promise<T[]> {
  if (identities.length === 0) return [];
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const safe: T[] = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const shared = await query
        .where({ 'link.entra_tenant_id': identity.entraTenantId, 'link.entra_object_id': identity.entraObjectId })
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
  identities: T[],
  clientId: SyncedClientScope = undefined
): Promise<Array<LinkedEntraIdentity<T>>> {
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
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
          'link.is_active': true,
          'contact.is_inactive': false,
        })
        .whereNull('contact.entra_sync_status_reason')
        .modify((builder: Knex.QueryBuilder) => {
          if (clientId !== undefined) builder.where('contact.client_id', clientId);
        })
        .select('link.contact_name_id');
      if (links.length > 0) eligible.push({ identity, linkedContactCount: links.length });
    }
    return eligible;
  });
}

export async function markDisabledEntraUsersInactive(
  tenantId: string,
  identities: EntraIdentityRef[],
  clientId: SyncedClientScope = undefined
): Promise<number> {
  let updated = 0;
  for (const identity of identities) {
    updated += await markIdentityInactive(tenantId, identity, 'disabled_upstream', false, true, clientId);
  }
  return updated;
}

export async function markExcludedEntraUsersInactive(
  tenantId: string,
  identities: EntraIdentityRef[],
  clientId: SyncedClientScope = undefined
): Promise<number> {
  let updated = 0;
  for (const identity of identities) {
    updated += await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      return withTransaction(knex, async (trx) => {
        const db = tenantDb(trx, tenantId);
        const activeLinks = await db.table('entra_contact_links')
          .where({ entra_tenant_id: identity.entraTenantId, entra_object_id: identity.entraObjectId, is_active: true })
          .select(['contact_name_id']);
        if (activeLinks.length === 0) return 0;

        const contactIds = activeLinks.map((row: any) => String(row.contact_name_id));
        const eligibleContacts = await db.table('contacts')
          .whereIn('contact_name_id', contactIds)
          .where({ is_inactive: false })
          .whereNull('entra_sync_status_reason')
          .modify((builder: Knex.QueryBuilder) => {
            if (clientId !== undefined) builder.where({ client_id: clientId });
          })
          .select(['contact_name_id']);
        const eligibleIds = eligibleContacts.map((row: any) => String(row.contact_name_id));
        if (eligibleIds.length === 0) return 0;

        const now = trx.fn.now();
        await trackContactUpdates(trx, tenantId, eligibleIds, ['is_inactive'], () =>
          db.table('contacts').whereIn('contact_name_id', eligibleIds).where({ is_inactive: false })
            .whereNull('entra_sync_status_reason').update({
              is_inactive: true,
              entra_account_enabled: true,
              entra_sync_status: 'inactive',
              entra_sync_status_reason: 'excluded_by_filter',
              last_entra_sync_at: now,
              updated_at: now,
            })
        );
        await db.table('entra_contact_links')
          .where({ entra_tenant_id: identity.entraTenantId, entra_object_id: identity.entraObjectId, is_active: true })
          .whereIn('contact_name_id', eligibleIds)
          .update({ is_active: false, link_status: 'inactive', last_synced_at: now, updated_at: now });
        return eligibleIds.length;
      });
    });
  }
  return updated;
}

export async function markDeletedEntraUsersInactive(
  tenantId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  let updated = 0;
  for (const identity of identities) {
    updated += await markIdentityInactive(tenantId, identity, 'deleted_upstream');
  }
  return updated;
}
