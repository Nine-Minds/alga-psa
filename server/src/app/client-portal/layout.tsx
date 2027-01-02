import { cache } from "react";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getSession, getSessionWithRevocationCheck } from "@alga-psa/auth";
import { ClientPortalLayoutClient } from "./ClientPortalLayoutClient";
import { getClientPortalBrandingByTenantId } from "@alga-psa/tenancy/server/clientPortalBranding";
import { getHierarchicalLocaleAction } from "@alga-psa/tenancy/actions";
import { getCurrentTenantProduct } from "@/lib/productAccess";
import { getTenantDefaultCurrencyCode } from "@alga-psa/billing/actions/billingCurrencyActions";
import { getDateFormatPreference } from "@alga-psa/clients/actions/countryActions";
import { SYSTEM_DATE_FORMAT } from "@alga-psa/core/i18n/countryDateFormat";
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getClientPortalFeatureSettings } from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions';
import { getActiveClientPortalNotices } from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalNoticeActions';

const CLIENT_SIDEBAR_COOKIE = 'client_portal_sidebar_collapsed';

/** generateMetadata and the layout body share one branding round trip. */
const loadPortalBranding = cache((tenantId: string) => getClientPortalBrandingByTenantId(tenantId));

// This template overrides the root layout's template for all /client-portal/* pages.
// The default includes the suffix because defaults bypass their own template.
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  const metadata: Metadata = {
    title: {
      // '%s' is Next's own slot for the child route's title, not an i18next
      // placeholder — it passes through translation untouched.
      template: t('clientPortal.layout.titleTemplate', { defaultValue: '%s | Client portal' }),
      default: t('clientPortal.layout.defaultTitle', { defaultValue: 'Dashboard | Client portal' }),
    },
  };

  // The portal is the tenant's own front door, so its tab follows the tenant
  // favicon. Next merges icons from the leaf segment over the root layout's.
  const session = await getSession().catch(() => null);
  const tenantId = session?.user?.tenant;
  if (tenantId) {
    const branding = await loadPortalBranding(tenantId).catch(() => null);
    if (branding?.faviconUrl) {
      metadata.icons = { icon: branding.faviconUrl };
    }
  }

  return metadata;
}

export default async function Layout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Use full auth with revocation check so terminated sessions cannot keep browsing
  const session =
    (await getSessionWithRevocationCheck()) ??
    (process.env.NODE_ENV !== 'production' ? await getSession() : null);

  // If session is null, redirect to signin
  // Don't include error parameter to avoid redirect loops
  if (!session) {
    console.log('[client-portal-layout] No session found, redirecting to signin');
    redirect('/auth/client-portal/signin');
  }

  // Check if user is trying to access wrong portal
  if (session.user.user_type === 'internal') {
    console.log('[client-portal-layout] MSP user trying to access client portal, redirecting to switch prompt');
    redirect('/auth/client-portal/signin');
  }

  // Get branding from session tenant (no host header needed!)
  const branding = session?.user?.tenant
    ? await loadPortalBranding(session.user.tenant)
    : null;

  // Get hierarchical locale on server (user -> client -> tenant -> system)
  // This eliminates the need for client-side async fetch and loading state
  const locale = await getHierarchicalLocaleAction();

  // Read sidebar collapsed state from cookie so the first paint matches user preference.
  const cookieStore = await cookies();
  const initialSidebarCollapsed =
    cookieStore.get(CLIENT_SIDEBAR_COOKIE)?.value === 'true';
  const productCode = await getCurrentTenantProduct();
  const currencyCode = await getTenantDefaultCurrencyCode().catch(() => 'USD');
  // The portal writes dates the way the CLIENT does, falling back to the tenant.
  const dateFormat = await getDateFormatPreference().catch(() => SYSTEM_DATE_FORMAT);
  const portalFeatureSettings = await getClientPortalFeatureSettings();
  // Notices are decoration: a failed load must never take the portal layout down.
  const notices = await getActiveClientPortalNotices().catch((error) => {
    console.error('[client-portal-layout] Failed to load portal notices', error);
    return [];
  });

  return (
    <ClientPortalLayoutClient
      session={session}
      branding={branding}
      productCode={productCode}
      appointmentsEnabled={portalFeatureSettings.appointmentsEnabled}
      currencyCode={currencyCode}
      dateFormat={dateFormat}
      initialLocale={locale}
      initialSidebarCollapsed={initialSidebarCollapsed}
      notices={notices}
    >
      {children}
    </ClientPortalLayoutClient>
  );
}
