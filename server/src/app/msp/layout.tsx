import { cache } from "react";
import { cookies, headers } from "next/headers.js";
import { redirect } from "next/navigation";
import { getSession, getSessionWithRevocationCheck } from "@alga-psa/auth";
import { isLicensedUserType } from "@alga-psa/types";
import { getTenantSettings } from "@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions";
import { getWorkspaceSetupAccess } from "@alga-psa/onboarding/actions/onboarding-actions/onboardingActions";
import { getHierarchicalLocaleAction } from "@alga-psa/tenancy/actions/locale-actions/getHierarchicalLocale";
import { MspLayoutClient } from "./MspLayoutClient";
import { TimeEntryModeProvider } from "@alga-psa/scheduling/context/TimeEntryModeContext";
import { timeEntryModeForSurfaceKind } from "@alga-psa/scheduling/lib/timeEntryMode";
import { getCoManagedWorkspaceState } from "@/lib/actions/coManagedWorkspaceActions";
import type { CoManagedWorkspaceNoticeState } from "@/components/co-managed/CoManagedWorkspaceNotice";
import { getCurrentProductPrincipal } from "@/lib/productAccess";
import { assertPrincipalRouteOpen } from "@/lib/serverProductRouteGuard";
import { productUsesWorkspaceOnboarding } from '@/lib/workspaceOnboardingPolicy';
import { getTenantDefaultCurrencyCode } from "@alga-psa/billing/actions/billingCurrencyActions";
import { getDateFormatPreference } from "@alga-psa/clients/actions/countryActions";
import { SYSTEM_DATE_FORMAT } from "@alga-psa/core/i18n/countryDateFormat";
import { preloadLocaleResources } from "@/lib/i18n/preloadLocaleResources";
import { isSelfHostLicensing } from "@alga-psa/licensing";
import { isEnterprise } from "@alga-psa/core/features";
import { getTenantBrandingByTenantId } from "@alga-psa/tenancy/actions/tenant-actions/getTenantBrandingByDomain";
import { getTenantThemeByTenantId } from "@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions";
import { resolveMspBranding } from "@/components/layout/mspBranding";
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getDontNotifyCustomerDefaultAction } from '@alga-psa/notifications/actions/notification-actions/notificationActions';

/**
 * Opt-in diagnostics (ALGA_SERVER_TIMING=1): logs how long each main await in the layout takes. Off by default.
 */
const SERVER_TIMING = process.env.ALGA_SERVER_TIMING === '1';
function timed<T>(label: string, promise: Promise<T>, t0: number): Promise<T> {
  if (!SERVER_TIMING) return promise;
  return promise.finally(() => console.log(`[server-timing] msp-layout ${label}: ${(performance.now() - t0).toFixed(1)}ms`));
}

/** The shell seed (inbox, stopwatch, identity, ...) is loaded for every MSP route so mount-time actions are skipped. */
function isMspShellSeedRoute(pathname: string): boolean {
  return pathname === '/msp' || pathname.startsWith('/msp/');
}

/**
 * Client-portal branding must never leak into the staff app by itself. The
 * dedicated Enterprise white-label setting is the explicit MSP opt-in.
 *
 * generateMetadata and the layout body both need this, so cache() keeps it to
 * one round trip per request.
 */
const loadMspWhiteLabel = cache(async (tenantId: string) => {
  const tenantTheme = isEnterprise
    ? await getTenantThemeByTenantId(tenantId).catch(() => null)
    : null;
  const mspWhiteLabel = tenantTheme?.mspWhiteLabel === true;
  const tenantBranding = mspWhiteLabel
    ? await getTenantBrandingByTenantId(tenantId).catch(() => null)
    : null;

  return { mspWhiteLabel, tenantBranding };
});

// This template overrides the root layout's template for all /msp/* pages.
// The default includes the suffix because defaults bypass their own template
// (i.e. 'Dashboard | AlgaPSA' is rendered literally, not wrapped by the template).
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  const metadata: Metadata = {
    title: {
      // '%s' is Next's own slot for the child route's title, not an i18next
      // placeholder — it passes through translation untouched.
      template: '%s | AlgaPSA',
      default: t('msp.layout.defaultTitle', { defaultValue: 'Dashboard | AlgaPSA' }),
    },
  };

  // A white-labeled tenant owns the browser tab too. Next merges icons from the
  // leaf segment, so this replaces the root layout's /favicon.ico.
  const session = await getSession().catch(() => null);
  const tenantId = session?.user?.tenant;
  if (tenantId) {
    const { tenantBranding } = await loadMspWhiteLabel(tenantId);
    if (tenantBranding?.faviconUrl) {
      metadata.icons = { icon: tenantBranding.faviconUrl };
    }
  }

  return metadata;
}

export default async function MspLayout({
  children,
  modal,
  surface,
}: Readonly<{
  children: React.ReactNode;
  // Parallel slot for app-wide intercepting modal routes (e.g. create-ticket). Falls back
  // to @modal/default.tsx (null) on routes that don't open a modal.
  modal: React.ReactNode;
  // Parallel slot holding the principal-kind surface gate. Renders nothing; it exists to run on every navigation.
  surface: React.ReactNode;
}>) {
  // Use full auth with revocation check so terminated sessions cannot keep browsing
  const layoutT0 = performance.now();
  const session = await timed('session', (async () =>
    (await getSessionWithRevocationCheck()) ??
    (process.env.NODE_ENV !== 'production' ? await getSession() : null))(), layoutT0);

  // If session is null, redirect to signin
  // Don't include error parameter to avoid redirect loops
  if (!session) {
    console.log('[msp-layout] No session found, redirecting to signin');
    redirect('/auth/msp/signin');
  }

  // Only internal users belong in the MSP portal. Client users are in the wrong portal;
  // a non-interactive type must never hold a UI session, so send both to sign-in rather
  // than to the client portal.
  if (!isLicensedUserType(session.user.user_type)) {
    console.log('[msp-layout] Non-internal session trying to access MSP portal, redirecting to sign-in');
    redirect('/auth/msp/signin');
  }

  // One read answers the tenant's product and the user's principal kind: the route guard, the menu and the
  // action guards all decide from this principal.
  const principal = await timed('principal', getCurrentProductPrincipal(), layoutT0);
  const productCode = principal.productCode;

  // A principal kind's surface is enforced here, before any page renders, on a hard load. Soft navigation does
  // not re-run a layout; the @surface slot below re-runs on every navigation and applies the same gate.
  const pathname = (await headers()).get('x-pathname');
  if (principal.surfaceKind) {
    if (pathname) assertPrincipalRouteOpen(principal, pathname);
  }

  const cookieStore = await cookies();
  const sidebarCookie = cookieStore.get('sidebar_collapsed')?.value;
  const initialSidebarCollapsed = sidebarCookie === 'true';

  // Only self-host installs carry a license_state row; gate the trial/expiry
  // banner here so it never mounts (or calls getLicenseStatus) on hosted/SaaS.
  // Started first: the directory shell seed below also consumes it.
  const selfHostRequest = isSelfHostLicensing();

  // Seed the shell's streamed promises as soon as session/principal/pathname exist;
  // nothing below blocks on them.
  const directoryShell = pathname && isMspShellSeedRoute(pathname) &&
    productCode !== 'algadesk' && productCode !== 'co_managed' && session.user.id && session.user.tenant
      ? (await import('@/lib/loadDirectoryShell')).loadDirectoryShell(session.user.id, session.user.tenant, selfHostRequest)
      : undefined;

  // Only a customer workspace has a relationship notice; psa and algadesk read nothing.
  // A failed or gated read is no notice: the shell must never block on it.
  const workspaceNoticePromise: Promise<CoManagedWorkspaceNoticeState> = productCode === 'co_managed'
    ? getCoManagedWorkspaceState()
        .then((state) => (state.kind === 'ended' ? { kind: 'ended' as const, endedAt: state.endedAt, sponsorName: state.sponsorName } : null))
        .catch(() => null)
    : Promise.resolve(null);

  // Onboarding chain: setup access is read once; tenant settings only when the user can run setup.
  // Only an administrator is sent to workspace setup; other users work in the
  // workspace as configured so far instead of being stuck on a wizard they
  // cannot complete.
  const onboardingPromise = (async () => {
    let needsOnboarding = false;
    let onboardingResolvedServerSide = false;
    let canRunSetup = false;
    try {
      if (!productUsesWorkspaceOnboarding(productCode)) {
        onboardingResolvedServerSide = true;
      } else {
        canRunSetup = await getWorkspaceSetupAccess().then(access => access.canRun).catch(() => false);
        if (!canRunSetup) {
          // Users who cannot run setup (e.g. co-managed seats without settings
          // permission) are never sent to onboarding; don't read tenant settings.
          onboardingResolvedServerSide = true;
        } else {
          const tenantSettings = await getTenantSettings();
          if (tenantSettings) {
            needsOnboarding = !tenantSettings.onboarding_completed && !tenantSettings.onboarding_skipped;
            onboardingResolvedServerSide = true;
          }
        }
      }
    } catch (error) {
      console.error('Failed to load tenant settings for onboarding check:', error);
    }
    const canRunOnboarding = productUsesWorkspaceOnboarding(productCode) && canRunSetup;
    return { needsOnboarding: needsOnboarding && canRunOnboarding, canRunOnboarding, onboardingResolvedServerSide };
  })();

  const localePromise = (async () => {
    const resolvedLocale = await getHierarchicalLocaleAction();
    const resources = await preloadLocaleResources(resolvedLocale).catch(() => undefined);
    return { locale: resolvedLocale, preloadedLocaleResources: resources };
  })();

  const tenantId = session.user.tenant;
  const [
    workspaceNotice,
    { needsOnboarding, canRunOnboarding, onboardingResolvedServerSide },
    { locale, preloadedLocaleResources },
    selfHostLicensing,
    currencyCode,
    // Digit order / separator / clock follow the tenant's country, never the language.
    dateFormat,
    // Seeds every "Don't notify the customer" checkbox in the MSP portal. A
    // failed read falls back to the unticked default rather than blocking the shell.
    dontNotifyCustomerDefault,
    { mspWhiteLabel, tenantBranding },
  ] = await Promise.all([
    timed('workspaceNotice', workspaceNoticePromise, layoutT0),
    timed('onboarding', onboardingPromise, layoutT0),
    timed('locale', localePromise, layoutT0),
    timed('selfHostLicensing', Promise.resolve(selfHostRequest), layoutT0),
    timed('currency', getTenantDefaultCurrencyCode().catch(() => 'USD'), layoutT0),
    timed('dateFormat', getDateFormatPreference().catch(() => SYSTEM_DATE_FORMAT), layoutT0),
    timed('dontNotifyDefault', getDontNotifyCustomerDefaultAction().catch(() => false), layoutT0),
    timed('whiteLabel', tenantId
      ? loadMspWhiteLabel(tenantId)
      : Promise.resolve({ mspWhiteLabel: false, tenantBranding: null }), layoutT0),
  ]);
  if (SERVER_TIMING) console.log(`[server-timing] msp-layout total-before-render: ${(performance.now() - layoutT0).toFixed(1)}ms`);
  const mspBranding = resolveMspBranding(tenantBranding, { isEnterprise, mspWhiteLabel });

  // The time-entry dialog's mode comes from the principal resolved above, exactly as `surfaceKind` does. It wraps
  // the whole shell so a dialog opened from a drawer, a ticket or the time sheet reads the same server answer.
  return (
    <TimeEntryModeProvider mode={timeEntryModeForSurfaceKind(principal.surfaceKind)}>
    <MspLayoutClient
      mspBranding={mspBranding}
      session={session}
      directoryShell={directoryShell}
      currencyCode={currencyCode}
      dateFormat={dateFormat}
      dontNotifyCustomerDefault={dontNotifyCustomerDefault}
      productCode={productCode}
      surfaceKind={principal.surfaceKind ?? null}
      workspaceNotice={workspaceNotice}
      needsOnboarding={needsOnboarding}
      canRunOnboarding={canRunOnboarding}
      initialSidebarCollapsed={initialSidebarCollapsed}
      initialLocale={locale}
      preloadedLocaleResources={preloadedLocaleResources?.resources}
      preloadedFallbackResources={preloadedLocaleResources?.fallbackResources}
      onboardingResolvedServerSide={onboardingResolvedServerSide}
      selfHostLicensing={selfHostLicensing}
    >
      {children}
      {modal}
      {surface}
    </MspLayoutClient>
    </TimeEntryModeProvider>
  );
}
