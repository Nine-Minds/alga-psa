import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getClientDocumentLogoUrl } from '@alga-psa/formatting/avatarUtils';
import {
  buildLocationAddress,
  fetchTenantDefaultCompanyLocationRow,
} from '@alga-psa/tenancy/lib/tenantSupportContact';

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export interface TenantParty {
  name: string;
  address: string | null;
  email: string | null;
  phone: string | null;
  logo_url: string | null;
}

/**
 * Logo an admin configured under Settings -> Branding, which is what they
 * expect on generated documents. Wide wordmark first (documents have room for
 * it), then the square mark. Light variants only: these land on white paper.
 */
async function fetchBrandingDocumentLogoUrl(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<string | null> {
  const record = await tenantDb(knexOrTrx, tenant).table('tenant_settings')
    .select('settings')
    .first<Record<string, unknown>>()
    .catch(() => null);

  const branding = (record?.settings as Record<string, unknown> | undefined)?.branding as
    | Record<string, unknown>
    | undefined;
  if (!branding) {
    return null;
  }

  // Deleting a slot writes '', so an empty string means "no logo", not "logo ''".
  return asTrimmedString(branding.logoWideUrl) || asTrimmedString(branding.logoUrl) || null;
}

export async function fetchTenantParty(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<TenantParty | null> {
  const db = tenantDb(knexOrTrx, tenant);
  // Documents are addressed to accounts payable, so the billing address wins.
  const tenantClient = await fetchTenantDefaultCompanyLocationRow(knexOrTrx, tenant, 'billing');
  const brandingLogoUrl = await fetchBrandingDocumentLogoUrl(knexOrTrx, tenant);

  if (tenantClient?.client_id) {
    const logoUrl = brandingLogoUrl
      ?? await getClientDocumentLogoUrl(String(tenantClient.client_id), tenant).catch(() => null);

    return {
      name: asTrimmedString(tenantClient.client_name) || 'Your Company',
      address: buildLocationAddress(tenantClient),
      email: asTrimmedString(tenantClient.email) || null,
      phone: asTrimmedString(tenantClient.phone) || null,
      logo_url: logoUrl || null,
    };
  }

  const tenantRecord = await db.table('tenants')
    .select('client_name')
    .first<Record<string, unknown>>();

  const tenantName = asTrimmedString(tenantRecord?.client_name);
  if (!tenantName) {
    return null;
  }

  return {
    name: tenantName,
    address: null,
    email: null,
    phone: null,
    logo_url: brandingLogoUrl,
  };
}
