import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { resolvePortalInvoiceScope, type PortalInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { isAlgaPayFlagEnabled } from '../services/algapay/hostedLinkResolver';

/** `alga-pay` for a portal request. A failed evaluation counts as off. */
export async function isPortalAlgaPayEnabled(tenant: string, userId: string): Promise<boolean> {
  try {
    return await isAlgaPayFlagEnabled({ tenantId: tenant, userId });
  } catch {
    return false;
  }
}

/** The invoice restriction for a portal user, or null when none applies (including flag off). */
export async function resolveFlaggedPortalInvoiceScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_id'> & { contact_id?: string | null },
): Promise<PortalInvoiceScope | null> {
  return await isPortalAlgaPayEnabled(tenant, user.user_id)
    ? resolvePortalInvoiceScope(conn, tenant, user)
    : null;
}
