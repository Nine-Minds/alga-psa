import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  BUNDLE_RULES_UNAVAILABLE_CODE,
  createBundleNarrowingProvider,
} from '@alga-psa/authorization/bundles/narrowingProvider';
import {
  BuiltinAuthorizationKernelProvider,
  createAuthorizationKernel,
  RequestLocalAuthorizationCache,
} from '@alga-psa/authorization/kernel';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { tenantDb } from '@alga-psa/db';
import { isMspPrincipalUserType, type IUserWithRoles } from '@alga-psa/types';

// Not a 'use server' module: these exports must not be callable as actions.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvoiceZipAccessDeniedError extends Error {
  constructor() {
    super('Permission denied: invoice access denied');
    this.name = 'InvoiceZipAccessDeniedError';
  }
}

/**
 * Whether `user` may put every one of these invoices in a ZIP download. The
 * answer covers the whole list and does not say which invoice failed.
 *
 * Throws when the narrowing rules cannot be loaded: that is a fault the caller
 * can retry, not a refusal.
 */
export async function authorizeInvoicesForZip(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  invoiceIds: readonly string[],
): Promise<boolean> {
  if (user.tenant !== tenant || !isMspPrincipalUserType(user.user_type)) return false;
  if (!await hasPermission(user, 'billing', 'read', knex)) return false;
  if (!invoiceIds.every((id) => typeof id === 'string' && UUID_PATTERN.test(id))) return false;

  const ids = [...new Set(invoiceIds.map((id) => id.toLowerCase()))];
  const invoices: Array<{ invoice_id: string; client_id: string | null; status: string | null }> =
    await tenantDb(knex, tenant).table('invoices')
      .whereIn('invoice_id', ids)
      .select('invoice_id', 'client_id', 'status');
  if (invoices.length !== ids.length) return false;

  const requestCache = new RequestLocalAuthorizationCache();
  const subject = await resolveAuthorizationSubject(knex, { tenant, user, requestCache });
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ mutationGuards: [] }),
    bundleProvider: createBundleNarrowingProvider(knex),
    rbacEvaluator: async () => true,
  });

  for (const invoice of invoices) {
    const decision = await kernel.authorizeResource({
      knex,
      subject,
      requestCache,
      resource: { type: 'billing', action: 'read', id: invoice.invoice_id },
      record: {
        id: invoice.invoice_id,
        clientId: invoice.client_id,
        status: invoice.status,
        ownerUserId: null,
        assignedUserIds: [],
      },
    });
    if (decision.reasons.some(({ code }) => code === BUNDLE_RULES_UNAVAILABLE_CODE)) {
      throw new Error('Invoice authorization rules are unavailable');
    }
    if (!decision.allowed) return false;
  }
  return true;
}
