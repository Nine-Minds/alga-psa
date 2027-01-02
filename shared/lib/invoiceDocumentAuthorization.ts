/**
 * Billing-profile restriction on invoice-associated documents for portal users.
 * It only ever narrows: no other association can grant such a document back.
 */
import { tenantDb } from '@alga-psa/db';
import { isClientUserType, type IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import {
  blockedInvoiceDocument,
  resolvePortalInvoiceScope,
  restrictToInvoiceScope,
  type PortalInvoiceScope,
} from '../billingClients/portalInvoiceScope';

/** Null for non-portal users, with `alga-pay` off or unreadable, and for unrestricted contacts. */
export async function resolvePortalDocumentInvoiceScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
): Promise<PortalInvoiceScope | null> {
  if (!isClientUserType(user.user_type)) return null;
  let enabled = false;
  try {
    const { featureFlags } = await import('@alga-psa/core/server');
    enabled = await featureFlags.isEnabled('alga-pay', { tenantId: tenant, userId: user.user_id });
  } catch {
    enabled = false;
  }
  return enabled ? resolvePortalInvoiceScope(conn, tenant, user) : null;
}

export async function deniedInvoiceDocuments(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documentIds: string[],
  associationOverrides?: Map<string, Array<{ document_id: string; entity_id: string; entity_type: string }>>,
): Promise<Set<string>> {
  const scope = documentIds.length ? await resolvePortalDocumentInvoiceScope(trx, tenant, user) : null;
  if (!scope) return new Set();
  const db = tenantDb(trx, tenant);

  const denied = new Set<string>(await db.table('documents as d')
    .whereIn('d.document_id', documentIds)
    .whereExists(blockedInvoiceDocument('d', tenant, scope))
    .pluck('d.document_id'));

  // A proposed association has no rows yet; judge its target invoice directly.
  const proposed = documentIds.flatMap((id) => associationOverrides?.get(id) ?? [])
    .filter((association) => association.entity_type === 'invoice');
  if (proposed.length) {
    const permitted = db.table('invoices')
      .where({ client_id: scope.clientId })
      .whereIn('invoice_id', proposed.map((association) => association.entity_id));
    restrictToInvoiceScope(permitted, scope, 'billing_profile_id');
    const permittedIds = new Set<string>(await permitted.pluck('invoice_id'));
    for (const association of proposed) {
      if (!permittedIds.has(association.entity_id)) denied.add(association.document_id);
    }
  }
  return denied;
}

/**
 * Whether a refusal for this document or file id must read as "no such
 * document": it is filed against an invoice the portal user may not see.
 */
export async function isHiddenInvoiceDocument(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  identifier: string,
): Promise<boolean> {
  const scope = await resolvePortalDocumentInvoiceScope(conn, tenant, user);
  if (!scope) return false;
  const row = await tenantDb(conn, tenant).table('documents as d')
    .where((byId) => {
      byId.where('d.document_id', identifier).orWhere('d.file_id', identifier);
    })
    .whereExists(blockedInvoiceDocument('d', tenant, scope))
    .first('d.document_id');
  return Boolean(row);
}
