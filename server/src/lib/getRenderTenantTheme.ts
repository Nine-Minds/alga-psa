import { cache } from 'react';
import { getTenantThemeByTenantId } from '@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions';

/**
 * The root layout and the MSP layout both read the tenant theme for the same tenant in one render.
 * Keyed by tenant and scoped to the request by cache(); nothing outlives the request.
 */
export const getRenderTenantTheme = cache((tenantId: string) => getTenantThemeByTenantId(tenantId));
