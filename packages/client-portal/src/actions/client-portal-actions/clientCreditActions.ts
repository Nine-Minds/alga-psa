'use server';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal refund and credit reads compose billing's shared client credit view. */

import { z } from 'zod';
import { getConnection, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { isClientUserType, type IUserWithRoles } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { restrictToInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { isPortalAlgaPayEnabled } from '@alga-psa/billing/lib/portalInvoiceScope';
import {
  getClientCreditEventPage,
  getClientCreditOverview,
  hasScopedRefundRecords,
  loadClientCreditScope,
  type ClientCreditScope,
} from '@alga-psa/billing/lib/clientCreditView';
import type { ClientCreditEventPage, ClientCreditOverview } from '@alga-psa/shared/billingClients/clientCreditProjection';
import type { Knex } from 'knex';
import { getClientIdFromPortalUser, hasClientBillingReadPermission } from './clientBillingPermissions';
import { getPermittedBillingProfileIds } from './clientBillingProfileAccess';

/** Read-only refund and credit views for portal billing contacts, behind `alga-pay`. */

export type ClientCreditActionError = ActionMessageError | ActionPermissionError;

const historyInput = z.object({
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(50).default(10),
  billingProfileId: z.string().uuid().optional(),
}).strict();

const invoiceHistoryInput = z.object({
  invoiceId: z.string().uuid(),
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(50).default(10),
}).strict();

const invalidRequest = () =>
  actionError('That request is not valid.', 'client-portal:errors.billing.creditRequestInvalid');
const invoiceNotFound = () =>
  actionError('Invoice not found or access denied', 'client-portal:errors.billing.invoiceNotFound');

/** Flag, client, billing permission and permitted profiles, all before any credit data is read. */
async function withCreditScope<T>(
  user: IUserWithRoles,
  tenant: string,
  read: (trx: Knex.Transaction, scope: ClientCreditScope) => Promise<T>,
): Promise<T | ClientCreditActionError> {
  const unauthorized = () => permissionError('Unauthorized', 'client-portal:errors.access.unauthorized');
  if (!await isPortalAlgaPayEnabled(tenant, user.user_id)) return unauthorized();
  if (!isClientUserType(user.user_type)) return unauthorized();
  const knex = await getConnection(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const clientId = await getClientIdFromPortalUser(trx, user, tenant);
    if (!clientId) return unauthorized();
    if (!await hasClientBillingReadPermission(trx, user, tenant)) {
      return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
    }
    const permitted = await getPermittedBillingProfileIds(trx, tenant, user, clientId);
    return read(trx, await loadClientCreditScope(trx, tenant, clientId, permitted));
  });
}

export const getClientRefundCreditOverview = withAuth(async (
  user,
  { tenant },
): Promise<ClientCreditOverview | ClientCreditActionError> =>
  withCreditScope(user, tenant, (trx, scope) => getClientCreditOverview(trx, tenant, scope)));

export const getClientRefundCreditHistory = withAuth(async (
  user,
  { tenant },
  input?: { page?: number; pageSize?: number; billingProfileId?: string },
): Promise<ClientCreditEventPage | ClientCreditActionError> => {
  const parsed = historyInput.safeParse(input ?? {});
  if (!parsed.success) return invalidRequest();
  return withCreditScope<ClientCreditEventPage | ClientCreditActionError>(user, tenant, async (trx, scope) => {
    const { billingProfileId } = parsed.data;
    if (billingProfileId && !scope.profileIds.includes(billingProfileId)) {
      return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
    }
    return getClientCreditEventPage(trx, tenant, scope, parsed.data as { page: number; pageSize: number });
  });
});

/**
 * Refund and credit records of one invoice, as their source or as their
 * consumer. Empty unless a refund record exists in the contact's scope.
 */
export const getClientInvoiceCreditHistory = withAuth(async (
  user,
  { tenant },
  input: { invoiceId: string; page?: number; pageSize?: number },
): Promise<ClientCreditEventPage | ClientCreditActionError> => {
  const parsed = invoiceHistoryInput.safeParse(input);
  if (!parsed.success) return invoiceNotFound();
  return withCreditScope<ClientCreditEventPage | ClientCreditActionError>(user, tenant, async (trx, scope) => {
    const invoice = tenantDb(trx, tenant).table('invoices')
      .where({ invoice_id: parsed.data.invoiceId, client_id: scope.clientId })
      .whereNot('status', 'draft')
      // Waiting for its accounting-system number: answers like a missing invoice.
      .whereNot('invoice_number_source', 'pending_external');
    restrictToInvoiceScope(invoice, scope, 'billing_profile_id');
    if (!await invoice.first('invoice_id')) return invoiceNotFound();
    // The invoice section belongs to refunds: without any in scope it stays empty.
    if (!await hasScopedRefundRecords(trx, tenant, scope)) {
      return { events: [], total: 0, page: parsed.data.page, pageSize: parsed.data.pageSize };
    }
    return getClientCreditEventPage(trx, tenant, scope,
      parsed.data as { invoiceId: string; page: number; pageSize: number });
  });
});
