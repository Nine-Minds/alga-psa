import { randomUUID } from 'crypto';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { createContactAs, type ContactCreateActor } from '@alga-psa/shared/models/contactCreateCommand';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { EntraSyncUser } from './sync/types';
import type { EntraContactMatchCandidate } from './sync/contactMatcher';
import { upsertEntraContactLinkActive } from './sync/contactLinkRepository';

export interface QueueAmbiguousEntraMatchInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  user: EntraSyncUser;
  candidates: EntraContactMatchCandidate[];
}

export interface EntraReconciliationQueueItem {
  queueItemId: string;
  managedTenantId: string | null;
  clientId: string | null;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName: string | null;
  displayName: string | null;
  email: string | null;
  candidateContacts: Array<Record<string, unknown>>;
  status: string;
  createdAt: string;
}

interface QueueRow {
  queue_item_id: string;
  managed_tenant_id: string | null;
  client_id: string | null;
  entra_tenant_id: string;
  entra_object_id: string;
  user_principal_name: string | null;
  display_name: string | null;
  email: string | null;
  status: string;
}

function serializeCandidates(candidates: EntraContactMatchCandidate[]): Array<Record<string, unknown>> {
  return candidates.map((candidate) => ({
    contactNameId: candidate.contactNameId,
    clientId: candidate.clientId,
    email: candidate.email,
    fullName: candidate.fullName,
    isInactive: candidate.isInactive,
  }));
}

export async function queueAmbiguousEntraMatch(
  input: QueueAmbiguousEntraMatchInput
): Promise<{ queueItemId: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, input.tenantId);
    const now = knex.fn.now();
    const payload = {
      reason: 'multiple_email_matches',
      candidateCount: input.candidates.length,
    };
    const serializedCandidates = serializeCandidates(input.candidates);

    const existing = await db.table('entra_contact_reconciliation_queue')
      .where({
        entra_tenant_id: input.user.entraTenantId,
        entra_object_id: input.user.entraObjectId,
        status: 'open',
      })
      .first(['queue_item_id']);

    if (existing?.queue_item_id) {
      await db.table('entra_contact_reconciliation_queue')
        .where({
          queue_item_id: existing.queue_item_id,
        })
        .update({
          managed_tenant_id: input.managedTenantId || null,
          client_id: input.clientId || null,
          user_principal_name: input.user.userPrincipalName,
          display_name: input.user.displayName,
          email: input.user.email,
          candidate_contacts: knex.raw('?::jsonb', [JSON.stringify(serializedCandidates)]),
          payload: knex.raw('?::jsonb', [JSON.stringify(payload)]),
          updated_at: now,
        });

      return { queueItemId: String(existing.queue_item_id) };
    }

    // A dismissed identity stays dismissed: the operator has already said this
    // ambiguity is not worth their attention, and re-queueing it every sync is
    // how a review queue becomes a screen nobody opens.
    const dismissed = await db.table('entra_contact_reconciliation_queue')
      .where({
        entra_tenant_id: input.user.entraTenantId,
        entra_object_id: input.user.entraObjectId,
        status: 'dismissed',
      })
      .first(['queue_item_id']);

    if (dismissed?.queue_item_id) {
      return { queueItemId: String(dismissed.queue_item_id) };
    }

    const queueItemId = randomUUID();
    await db.table('entra_contact_reconciliation_queue').insert({
      tenant: input.tenantId,
      queue_item_id: queueItemId,
      managed_tenant_id: input.managedTenantId || null,
      client_id: input.clientId || null,
      entra_tenant_id: input.user.entraTenantId,
      entra_object_id: input.user.entraObjectId,
      user_principal_name: input.user.userPrincipalName,
      display_name: input.user.displayName,
      email: input.user.email,
      candidate_contacts: knex.raw('?::jsonb', [JSON.stringify(serializedCandidates)]),
      status: 'open',
      payload: knex.raw('?::jsonb', [JSON.stringify(payload)]),
      created_at: now,
      updated_at: now,
    });

    return { queueItemId };
  });
}

export interface DismissEntraQueueItemInput {
  tenantId: string;
  queueItemId: string;
  userId?: string | null;
  reason?: string | null;
}

/**
 * Dismiss an ambiguous match. Until now items could only accumulate, so the
 * queue only ever grew and stopped being worth opening. The resolution is
 * recorded on the row — who dismissed it, when, and why — so a dismissal is
 * auditable rather than a disappearance.
 */
export async function dismissEntraQueueItem(
  input: DismissEntraQueueItemInput
): Promise<{ queueItemId: string; status: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, input.tenantId);
    const now = knex.fn.now();

    const existing = await db.table('entra_contact_reconciliation_queue')
      .where({ queue_item_id: input.queueItemId })
      .first(['queue_item_id', 'status']);

    if (!existing?.queue_item_id) {
      throw new Error('Queue item does not exist for this tenant.');
    }

    if (String(existing.status) !== 'open') {
      return { queueItemId: input.queueItemId, status: String(existing.status) };
    }

    await db.table('entra_contact_reconciliation_queue')
      .where({ queue_item_id: input.queueItemId })
      .update({
        status: 'dismissed',
        resolution_action: 'dismissed',
        resolved_by: input.userId || null,
        resolved_at: now,
        payload: knex.raw('?::jsonb', [
          JSON.stringify({
            reason: 'dismissed_by_operator',
            note: input.reason || null,
          }),
        ]),
        updated_at: now,
      });

    return { queueItemId: input.queueItemId, status: 'dismissed' };
  });
}

export async function listOpenEntraReconciliationQueue(
  tenantId: string,
  limit = 50
): Promise<EntraReconciliationQueueItem[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const rows = await tenantDb(knex, tenantId).table('entra_contact_reconciliation_queue')
      .where({ status: 'open' })
      .orderBy('created_at', 'desc')
      .limit(Math.max(1, Math.min(200, Math.floor(limit || 50))))
      .select('*');

    return rows.map((row: any) => ({
      queueItemId: String(row.queue_item_id),
      managedTenantId: row.managed_tenant_id ? String(row.managed_tenant_id) : null,
      clientId: row.client_id ? String(row.client_id) : null,
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
      userPrincipalName: row.user_principal_name ? String(row.user_principal_name) : null,
      displayName: row.display_name ? String(row.display_name) : null,
      email: row.email ? String(row.email) : null,
      candidateContacts: Array.isArray(row.candidate_contacts)
        ? row.candidate_contacts
        : [],
      status: String(row.status),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    }));
  });
}

async function loadOpenQueueItem(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string
): Promise<QueueRow> {
  const queueRow = await tenantDb(trx, tenantId).table('entra_contact_reconciliation_queue')
    .where({
      queue_item_id: queueItemId,
      status: 'open',
    })
    .first();

  if (!queueRow) {
    throw new Error('Reconciliation queue item not found or already resolved.');
  }

  return queueRow as QueueRow;
}

function queueRowToSyncUser(queueRow: QueueRow): EntraSyncUser {
  return {
    entraTenantId: queueRow.entra_tenant_id,
    entraObjectId: queueRow.entra_object_id,
    userPrincipalName: queueRow.user_principal_name || null,
    email: queueRow.email || queueRow.user_principal_name || null,
    displayName: queueRow.display_name || null,
    givenName: null,
    surname: null,
    accountEnabled: true,
    userType: null,
    assignedLicenseCount: null,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

async function resolveQueueItem(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string,
  contactNameId: string,
  resolutionAction: 'link_existing' | 'create_new',
  resolvedBy?: string
): Promise<void> {
  const now = trx.fn.now();
  await tenantDb(trx, tenantId).table('entra_contact_reconciliation_queue')
    .where({
      queue_item_id: queueItemId,
    })
    .update({
      status: 'resolved',
      resolution_action: resolutionAction,
      resolved_contact_id: contactNameId,
      resolved_by: resolvedBy || null,
      resolved_at: now,
      updated_at: now,
    });
}

export async function resolveEntraQueueToExistingContact(input: {
  tenantId: string;
  queueItemId: string;
  contactNameId: string;
  resolvedBy?: string;
}): Promise<{ queueItemId: string; contactNameId: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();

    return knex.transaction(async (trx) => {
      const queueRow = await loadOpenQueueItem(trx, input.tenantId, input.queueItemId);
      const contactRow = await tenantDb(trx, input.tenantId).table('contacts')
        .where({
          contact_name_id: input.contactNameId,
        })
        .first(['contact_name_id', 'client_id']);

      if (!contactRow?.contact_name_id) {
        throw new Error('Contact does not exist for this tenant.');
      }

      if (queueRow.client_id && contactRow.client_id && String(contactRow.client_id) !== String(queueRow.client_id)) {
        throw new Error('Queue item and contact belong to different clients.');
      }

      const syncUser = queueRowToSyncUser(queueRow);
      await upsertEntraContactLinkActive(trx, {
        tenantId: input.tenantId,
        clientId: queueRow.client_id ? String(queueRow.client_id) : contactRow.client_id ? String(contactRow.client_id) : null,
        contactNameId: String(contactRow.contact_name_id),
        user: syncUser,
      });

      await resolveQueueItem(
        trx,
        input.tenantId,
        input.queueItemId,
        String(contactRow.contact_name_id),
        'link_existing',
        input.resolvedBy
      );

      return {
        queueItemId: input.queueItemId,
        contactNameId: String(contactRow.contact_name_id),
      };
    });
  });
}

/**
 * Operator-initiated "resolve as new": the only caller is the resolve-new route, which gates on
 * `requireEntraAccess('update')` and passes the signed-in user as `actor`. The contact is therefore created
 * through the one actor create command (RBAC `contact:create`, record-create scope on the queue item's client,
 * scope-projected duplicate check), which also queues the single `contact.created` event. A refusal throws
 * before the link or the queue resolution is written, and the transaction rolls back.
 */
export async function resolveEntraQueueToNewContact(input: {
  tenantId: string;
  queueItemId: string;
  actor: ContactCreateActor;
  resolvedBy?: string;
}): Promise<{ queueItemId: string; contactNameId: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx) => {
      const queueRow = await loadOpenQueueItem(trx, input.tenantId, input.queueItemId);
      if (!queueRow.client_id) {
        throw new Error('Queue item does not have an associated client for contact creation.');
      }

      const email = (queueRow.email || queueRow.user_principal_name || '').trim().toLowerCase();
      if (!email) {
        throw new Error('Queue item does not include a valid email identity for contact creation.');
      }

      const created = await createContactAs(trx, {
        tenant: input.tenantId,
        actor: input.actor,
        input: {
          full_name: queueRow.display_name || email.split('@')[0] || 'Entra Contact',
          email,
          client_id: String(queueRow.client_id),
          is_inactive: false,
        },
      });

      await upsertEntraContactLinkActive(trx, {
        tenantId: input.tenantId,
        clientId: String(queueRow.client_id),
        contactNameId: String(created.contact_name_id),
        user: queueRowToSyncUser(queueRow),
      });

      await resolveQueueItem(
        trx,
        input.tenantId,
        input.queueItemId,
        String(created.contact_name_id),
        'create_new',
        input.resolvedBy
      );

      return {
        queueItemId: input.queueItemId,
        contactNameId: String(created.contact_name_id),
      };
    });
  });
}
