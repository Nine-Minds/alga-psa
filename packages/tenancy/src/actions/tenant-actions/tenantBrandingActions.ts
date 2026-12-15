'use server';

import { getConnection, tenantDb } from '@alga-psa/db';
import { revalidateTag } from 'next/cache';
import { generateBrandingStyles, scopeBrandingToEdition } from '../../lib/generateBrandingStyles';
import { isEnterprise } from '@alga-psa/core/features';
import { withAuth, withOptionalAuth, type AuthContext } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { requireTenantSettingsUpdate } from './tenantSettingsAuthorization';
import { sanitizePortalBranding } from '../../lib/sanitizePortalBranding';
import {
  fetchTenantCompanyContact,
  parseSupportContactDisplay,
  selectPublishedSupportLines,
  type TenantSupportContactDisplay,
} from '../../lib/tenantSupportContact';

export type PortalHeroGradient = 'primary-shades' | 'primary-secondary';
export type PortalSidebarStyle = 'default' | 'primary' | 'secondary' | 'custom';

export interface TenantBranding {
  logoUrl: string;
  /**
   * Optional logo for dark surfaces (portal side panel, dark-themed auth
   * pages). Absent means every surface keeps using `logoUrl`.
   */
  logoDarkUrl?: string;
  /**
   * Optional landscape wordmark (usually with the company name in it) for the
   * expanded MSP side menu and client portal side panel. Enterprise
   * white-labeling only; every square frame keeps using `logoUrl`.
   */
  logoWideUrl?: string;
  /** Wide wordmark for dark surfaces; falls back to `logoWideUrl`. */
  logoWideDarkUrl?: string;
  /** Browser tab icon for this tenant. Enterprise white-labeling only. */
  faviconUrl?: string;
  primaryColor: string;
  secondaryColor: string;
  clientName: string;
  /**
   * Controls the client dashboard welcome gradient. Missing values retain the
   * original primary-500 -> primary-700 behavior for existing tenants.
   */
  portalHeroGradient?: PortalHeroGradient;
  /**
   * Tints the client portal side panel with the primary/secondary palette, or
   * with `portalSidebarColor` when set to 'custom'. Missing or 'default' keeps
   * the stock slate side panel.
   */
  portalSidebarStyle?: PortalSidebarStyle;
  /** Arbitrary side panel tint, used only when portalSidebarStyle is 'custom'. */
  portalSidebarColor?: string;
  /**
   * When true the client portal drops these brand accents and wears the
   * organization theme instead. Missing/false keeps the portal branding in
   * charge, which is what every existing tenant configured.
   */
  portalFollowsTheme?: boolean;
  supportEmail?: string;
  supportPhone?: string;
  /**
   * Which "Need help?" lines the admin ticked in the settings form. Opt-in, so
   * a tenant that never saved these shows no panel at all.
   */
  supportContactDisplay?: TenantSupportContactDisplay;
  /**
   * The support contact the client portal prints under "Need help?", already
   * resolved: what the admin typed wins per field, anything left blank falls
   * back to the tenant's default company location, and unticked lines are left
   * out. Kept apart from the raw supportEmail/supportPhone above so the
   * settings form still shows exactly what was typed. Never stored — resolved
   * on read.
   */
  supportContact?: {
    phone: string | null;
    email: string | null;
    address: string | null;
  };
  /**
   * The tenant's own company location, whatever the ticks say: what a blank
   * support field falls back to, and the address the panel would print. Set
   * only for an internal user reading their own tenant, so the settings form's
   * portal preview can show what a box publishes before it is saved. A client
   * portal session never receives it, published or not.
   */
  supportContactFallback?: {
    phone: string | null;
    email: string | null;
    address: string | null;
  };
  computedStyles?: string; // Cached CSS styles
}

const tenantSettingsQuery = (knex: Knex, tenant: string) =>
  tenantDb(knex, tenant).table('tenant_settings');

/**
 * Branding as the session's own tenant sees it: the stored allow-list plus the
 * resolved support contact. A tenant that never saved branding still gets the
 * contact, so the portal's "Need help?" block does not depend on a branding
 * record.
 *
 * `includeAdminFields` is what keeps the opt-in honest. This action is granted
 * to any session in the tenant, client portal contacts included, so the ticks,
 * the unpublished company fallback and the raw support fields the admin typed
 * are attached only for internal users — the portal gets the published lines
 * and nothing else.
 */
async function projectBrandingWithSupportContact(
  knex: Knex,
  tenant: string,
  settings: Record<string, any> | undefined,
  { includeAdminFields }: { includeAdminFields: boolean },
): Promise<TenantBranding | null> {
  const branding = settings?.branding
    ? scopeBrandingToEdition(
        sanitizePortalBranding(
          includeAdminFields
            ? {
                ...settings.branding,
                supportEmail: settings.supportEmail ?? '',
                supportPhone: settings.supportPhone ?? '',
              }
            : settings.branding,
        ),
        isEnterprise,
      )
    : null;

  const display = parseSupportContactDisplay(settings?.supportContactDisplay);
  const publishesAnyLine = display.phone || display.email || display.address;

  // One lookup serves both the published lines and the settings form's preview
  // of the lines nobody ticked yet. A portal session with nothing published
  // needs neither, so it costs no query.
  const companyContact = includeAdminFields || publishesAnyLine
    ? await fetchTenantCompanyContact(knex, tenant)
        .catch((error) => {
          console.error('[tenantBranding] Failed to resolve support contact:', error);
          return null;
        })
    : null;
  const supportContact = selectPublishedSupportLines(settings ?? {}, companyContact);
  const adminFallback = includeAdminFields ? companyContact : null;

  // A tenant that never saved branding still has a settings form to serve: the
  // ticks and the fallback are exactly what its portal preview needs before
  // anything is published, so null here would leave the form unable to answer
  // "what would ticking Address print?".
  if (!branding && !supportContact && !adminFallback) {
    return null;
  }

  return {
    ...(branding ?? {}),
    ...(includeAdminFields
      ? {
          // The admin's own choice, so the settings form can tick the right boxes.
          supportContactDisplay: display,
          ...(adminFallback ? { supportContactFallback: adminFallback } : {}),
        }
      : {}),
    ...(supportContact ? { supportContact } : {}),
  } as TenantBranding;
}

/**
 * Update tenant's branding settings
 */
export const updateTenantBrandingAction = withAuth(async (user: IUserWithRoles, { tenant }: AuthContext, branding: TenantBranding) => {
  await requireTenantSettingsUpdate(user, tenant);
  // Preserve the existing internal-user restriction in addition to settings:update.
  if (user.user_type !== 'internal') {
    throw new Error('Only internal users can update tenant branding');
  }

  const knex = await getConnection(tenant);

  // Get existing settings
  const existingRecord = await tenantSettingsQuery(knex, tenant)
    .first();

  const existingSettings = existingRecord?.settings || {};

  // Carry forward optional fields the caller didn't send so an older client or
  // another settings tab can never wipe them.
  const logoDarkUrl = branding.logoDarkUrl ?? existingSettings.branding?.logoDarkUrl;
  const logoWideUrl = branding.logoWideUrl ?? existingSettings.branding?.logoWideUrl;
  const logoWideDarkUrl = branding.logoWideDarkUrl ?? existingSettings.branding?.logoWideDarkUrl;
  const faviconUrl = branding.faviconUrl ?? existingSettings.branding?.faviconUrl;
  // Written by the logo actions only (which image each square mark is cut from),
  // so a branding save from another tab must never drop it.
  const logoMarkSource = existingSettings.branding?.logoMarkSource;
  const logoDarkMarkSource = existingSettings.branding?.logoDarkMarkSource;
  const portalSidebarStyle = branding.portalSidebarStyle ?? existingSettings.branding?.portalSidebarStyle;
  const portalSidebarColor = branding.portalSidebarColor ?? existingSettings.branding?.portalSidebarColor;
  const portalFollowsTheme = isEnterprise
    ? branding.portalFollowsTheme ?? existingSettings.branding?.portalFollowsTheme
    : false;

  // Precompute CSS styles for performance
  const computedStyles = generateBrandingStyles({
    logoUrl: branding.logoUrl,
    primaryColor: branding.primaryColor,
    secondaryColor: branding.secondaryColor,
    clientName: branding.clientName,
    portalSidebarStyle,
    portalSidebarColor,
    portalFollowsTheme,
  });

  // Build updated settings with branding and computed styles.
  // supportEmail/supportPhone live at the top level of `settings` because
  // that's what appointmentHelpers.getTenantSettings reads (contactEmail/Phone fallbacks).
  // The display choice sits beside them, since it governs those two values plus
  // the company address they fall back to.
  const updatedSettings = {
    ...existingSettings,
    supportEmail: branding.supportEmail ?? existingSettings.supportEmail ?? '',
    supportPhone: branding.supportPhone ?? existingSettings.supportPhone ?? '',
    supportContactDisplay: parseSupportContactDisplay(
      branding.supportContactDisplay ?? existingSettings.supportContactDisplay,
    ),
    branding: {
      logoUrl: branding.logoUrl,
      logoDarkUrl,
      logoWideUrl,
      logoWideDarkUrl,
      faviconUrl,
      logoMarkSource,
      logoDarkMarkSource,
      primaryColor: branding.primaryColor,
      secondaryColor: branding.secondaryColor,
      clientName: branding.clientName,
      portalHeroGradient: branding.portalHeroGradient,
      portalSidebarStyle,
      portalSidebarColor,
      portalFollowsTheme,
      computedStyles, // Store precomputed CSS
    }
  };

  if (existingRecord) {
    await tenantSettingsQuery(knex, tenant)
      .update({
        settings: updatedSettings,
        updated_at: knex.fn.now()
      });
  } else {
    await tenantSettingsQuery(knex, tenant).insert({
      tenant,
      settings: updatedSettings,
      created_at: knex.fn.now(),
      updated_at: knex.fn.now()
    });
  }

  // Invalidate cache for tenant branding and related portal config
  revalidateTag('tenant-branding', 'max');
  revalidateTag('tenant-portal-config', 'max');

  return { success: true };
});

/**
 * Get tenant's branding settings
 */
export const getTenantBrandingAction = withOptionalAuth(async (user: IUserWithRoles | null, ctx: AuthContext | null): Promise<TenantBranding | null> => {
  if (!user || !ctx) {
    return null;
  }

  const { tenant } = ctx;
  const knex = await getConnection(tenant);

  const tenantSettings = await tenantSettingsQuery(knex, tenant)
    .first();

  return projectBrandingWithSupportContact(knex, tenant, tenantSettings?.settings, {
    // Any session in the tenant may read branding, portal contacts included, so
    // only an internal user is handed the ticks and the unpublished fallback.
    includeAdminFields: user.user_type === 'internal',
  });
});

/**
 * Get tenant's branding settings by tenant ID (for public access)
 *
 * Unauthenticated and answers for any tenant id, so it deliberately stays on
 * the stored branding allow-list: no support contact, and nothing at all for a
 * tenant that never saved branding.
 */
export async function getTenantBrandingByIdAction(tenantId: string): Promise<TenantBranding | null> {
  const knex = await getConnection(tenantId);

  const tenantSettings = await tenantSettingsQuery(knex, tenantId)
    .first();

  if (!tenantSettings?.settings?.branding) {
    return null;
  }

  const branding = sanitizePortalBranding({
    ...tenantSettings.settings.branding,
    supportEmail: tenantSettings.settings.supportEmail ?? '',
    supportPhone: tenantSettings.settings.supportPhone ?? '',
  });
  return scopeBrandingToEdition(branding, isEnterprise);
}
