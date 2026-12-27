import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType, isMspPrincipalUserType, type IUser } from '@alga-psa/types';
import {
  getClientIdFromPortalUser,
  getPermittedBillingProfileIdsForPortalUser,
  resolveEffectiveInvoiceBillingProfileId,
} from './clientPortalAccess';

type InvoicePermission = readonly [resource: 'invoice' | 'billing', action: string];

export async function hasMspInvoicePermission(
  user: IUser,
  tenant: string,
  [resource, action]: InvoicePermission,
  knex?: Knex,
): Promise<boolean> {
  return Boolean(user && user.tenant === tenant && isMspPrincipalUserType(user.user_type)
    && await hasPermission(user, resource, action, knex));
}

export async function findAuthorizedInvoice(
  knex: Knex,
  user: IUser,
  tenant: string,
  invoiceId: string,
  mspPermission: InvoicePermission,
  clientPermission?: InvoicePermission,
) {
  if (!user || user.tenant !== tenant) return null;

  const query = tenantDb(knex, tenant).table('invoices').where({ invoice_id: invoiceId });
  if (!isClientUserType(user.user_type)) {
    if (!await hasMspInvoicePermission(user, tenant, mspPermission, knex)) return null;
    return await query.first() ?? null;
  }

  if (clientPermission && !await hasPermission(user, ...clientPermission, knex)) return null;
  const clientId = await getClientIdFromPortalUser(knex, user, tenant);
  if (!clientId) return null;
  const invoice = await query.where({ client_id: clientId }).first();
  if (!invoice) return null;

  const profiles = await getPermittedBillingProfileIdsForPortalUser(knex, tenant, user, clientId);
  if (profiles) {
    const profile = await resolveEffectiveInvoiceBillingProfileId(knex, tenant, invoice);
    if (!profile || !profiles.has(profile)) return null;
  }
  return invoice;
}
