/**
 * Which invoices a billing-profile-restricted portal contact may open.
 *
 * Lives in shared because the billing actions, the portal actions and the
 * document authorizer all have to answer it the same way. Callers gate it on
 * the `alga-pay` flag; `null` means "add no restriction".
 *
 * An invoice with no billing profile belongs to the client's default profile.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

export interface PortalInvoiceScope {
  clientId: string;
  profileIds: string[];
  /** The default profile is permitted, so invoices with no profile are too. */
  includesDefault: boolean;
}

interface PortalScopeUser {
  user_id: string;
  contact_id?: string | null;
}

export async function resolvePortalInvoiceScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: PortalScopeUser,
): Promise<PortalInvoiceScope | null> {
  const db = tenantDb(conn, tenant);
  const contactId = user.contact_id ?? (await db.table('users')
    .where({ user_id: user.user_id })
    .first<{ contact_id?: string | null }>('contact_id'))?.contact_id;
  if (!contactId) return null;
  const clientId = (await db.table('contacts')
    .where({ contact_name_id: contactId })
    .first<{ client_id?: string | null }>('client_id'))?.client_id;
  if (!clientId) return null;

  // A grant only counts within the contact's own client.
  const grants = db.table('client_portal_user_billing_profiles as access');
  db.tenantJoin(grants, 'client_billing_profiles as p', 'p.billing_profile_id', 'access.billing_profile_id');
  const rows = await grants
    .where('access.user_id', user.user_id)
    .where('p.client_id', clientId)
    .select('p.billing_profile_id', 'p.is_default');
  // No grants means unrestricted.
  if (!Array.isArray(rows) || rows.length === 0) return null;

  return {
    clientId,
    profileIds: rows.map((row: { billing_profile_id: string }) => row.billing_profile_id),
    includesDefault: rows.some((row: { is_default: boolean }) => row.is_default),
  };
}

/** Narrow a query to permitted invoices by their `billing_profile_id` column. */
export function restrictToInvoiceScope(
  query: Knex.QueryBuilder,
  scope: PortalInvoiceScope,
  column: string,
): void {
  query.where((profiles) => {
    profiles.whereIn(column, scope.profileIds);
    if (scope.includesDefault) profiles.orWhereNull(column);
  });
}

/**
 * Correlated subquery matching a document that is filed against an invoice
 * outside the scope. Any document sharing the same stored file counts, so a
 * second row over one file cannot serve the bytes. Use with `whereExists` /
 * `whereNotExists`.
 */
export function blockedInvoiceDocument(documentAlias: string, tenant: string, scope: PortalInvoiceScope) {
  return function blocked(this: Knex.QueryBuilder) {
    this.select(this.client.raw('1'))
      .from('documents as invoice_file')
      .join('document_associations as invoice_link', function linkJoin(this: Knex.JoinClause) {
        this.on('invoice_link.tenant', 'invoice_file.tenant').andOn('invoice_link.document_id', 'invoice_file.document_id');
      })
      .join('invoices as linked_invoice', function invoiceJoin(this: Knex.JoinClause) {
        this.on('linked_invoice.tenant', 'invoice_link.tenant').andOn('linked_invoice.invoice_id', 'invoice_link.entity_id');
      })
      .whereRaw('?? = ??', ['invoice_file.tenant', `${documentAlias}.tenant`])
      .where((sameDocument) => {
        sameDocument.whereRaw('?? = ??', ['invoice_file.document_id', `${documentAlias}.document_id`])
          .orWhereRaw('?? = ??', ['invoice_file.file_id', `${documentAlias}.file_id`]);
      })
      .where('invoice_link.entity_type', 'invoice')
      .where('invoice_file.tenant', tenant)
      .where('invoice_link.tenant', tenant)
      .where('linked_invoice.tenant', tenant)
      .whereRaw(
        'coalesce(linked_invoice.client_id = ?::uuid and coalesce(linked_invoice.billing_profile_id = any(?::uuid[]), ?::boolean), false) = false',
        [scope.clientId, scope.profileIds, scope.includesDefault],
      );
  };
}
