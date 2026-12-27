import type { Knex } from 'knex';
import { getTenantAppBaseUrl } from '@alga-psa/shared/db/tenantAppBaseUrl';

/**
 * Generate URL for requesting a new appointment from client portal
 */
export async function getRequestNewAppointmentLink(tenant: string, knex?: Knex): Promise<string> {
  const baseUrl = await getTenantAppBaseUrl(tenant, 'client_portal', {
    knex,
    canonicalBaseUrl: () => process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
  });
  return `${baseUrl}/client-portal/appointments`;
}
