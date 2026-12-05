import 'server-only';

import { getConnection } from '@alga-psa/db';
import { isEnterprise } from '@alga-psa/core/features';
import { scopeBrandingToEdition } from '../lib/generateBrandingStyles';
import { sanitizePortalBranding } from '../lib/sanitizePortalBranding';
import { resolveTenantSupportContact } from '../lib/tenantSupportContact';
import { readTenantPortalSettings } from './tenantSettingsStore';
import type { TenantBranding } from '../actions/tenant-actions/tenantBrandingActions';

/**
 * Branding for the client portal shell: the same projection as
 * getTenantBrandingByTenantId plus the resolved support contact the portal
 * prints under "Need help?". Kept apart from that lean getter so the MSP layout
 * and the quote page do not pay for the extra lookup.
 *
 * A tenant that never saved branding still gets a contact here, which is the
 * whole point: the block must not depend on a branding record existing.
 *
 * Deliberately NOT a server action: it answers for whatever tenant id it is
 * given, so it stays server-only and the portal layout calls it with the tenant
 * on the session.
 */
export async function getClientPortalBrandingByTenantId(tenantId: string): Promise<TenantBranding | null> {
  try {
    const tenantSettings = await readTenantPortalSettings(tenantId);

    if (!tenantSettings) {
      console.log('[getClientPortalBrandingByTenantId] No tenant settings found for tenant:', tenantId);
      return null;
    }

    const branding = scopeBrandingToEdition(
      sanitizePortalBranding(
        tenantSettings.branding
          ? {
              ...(tenantSettings.branding as Record<string, unknown>),
              supportEmail: tenantSettings.supportEmail ?? '',
              supportPhone: tenantSettings.supportPhone ?? '',
            }
          : null,
      ),
      isEnterprise,
    );

    const knex = await getConnection(tenantId);
    const supportContact = await resolveTenantSupportContact(knex, tenantId, tenantSettings)
      .catch((error) => {
        console.error('[getClientPortalBrandingByTenantId] Error resolving support contact:', error);
        return null;
      });

    if (!branding && !supportContact) {
      return null;
    }

    return {
      ...(branding ?? {}),
      ...(supportContact ? { supportContact } : {}),
    } as TenantBranding;
  } catch (error) {
    console.error('[getClientPortalBrandingByTenantId] Error fetching branding:', error);
    return null;
  }
}
