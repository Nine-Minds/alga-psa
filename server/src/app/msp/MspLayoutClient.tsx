"use client";

import React from "react";
import dynamic from "next/dynamic";
import { AppSessionProvider } from "@alga-psa/auth/client";
import DefaultLayout from "@/components/layout/DefaultLayout";
import CoManagedWorkspaceNotice, { type CoManagedWorkspaceNoticeState } from '@/components/co-managed/CoManagedWorkspaceNotice';
import { TagProvider } from "@alga-psa/tags/context";
import { MspReferenceDataProvider, referenceDataScope } from '@alga-psa/msp-composition/referenceData/MspReferenceDataProvider';
import { PostHogUserIdentifier } from "@alga-psa/ui/components/analytics/PostHogUserIdentifier";
import { ClientUIStateProvider } from "@alga-psa/ui/ui-reflection/ClientUIStateProvider";
import { I18nWrapper } from "@alga-psa/tenancy/components/i18n/I18nWrapper";
import { getTenantSettings } from "@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { AIChatContextProvider } from '@product/chat/context';
import { TierProvider } from "@/context/TierContext";
import LicenseBanner from "@/components/licenses/LicenseBanner";
import TenantImportBanner, { type TenantImportMode } from "@/components/settings/migrations/TenantImportBanner";
import { ProductProvider } from "@/context/ProductContext";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { Session } from "next-auth";
import type { SupportedLocale } from "@alga-psa/core/i18n/config";
import type { ProductCode } from '@alga-psa/types';
import { resolveProductRouteBehavior } from '@/lib/productSurfaceRegistry';
import { ProductRouteBoundary } from '@/components/product/ProductRouteBoundary';
import SectionPageEdge from './_components/SectionPageEdge';
import { CoManagedWorkspaceBoundary } from '@/components/co-managed/CoManagedFeatureBoundary';
import { productUsesWorkspaceOnboarding } from '@/lib/workspaceOnboardingPolicy';
import { KeyboardShortcutsProvider } from '@alga-psa/ui/keyboard-shortcuts';
import { MspCallLinkProvider } from '@/components/layout/MspCallLinkProvider';
import { IncomingCallProvider } from '@/components/layout/IncomingCallProvider';
import { MspBrandingProvider, type MspBranding } from '@/components/layout/MspBrandingContext';
import { CurrencyFormatProvider, DateFormatProvider } from '@alga-psa/ui/lib';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { useKeyboardShortcutPreferenceStorage } from '@/hooks/useKeyboardShortcutPreferenceStorage';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import {
  DataTablePreferencesProvider,
  DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY,
  type DataTablePageSizes,
} from '@alga-psa/ui/components/DataTablePreferences';
import { TicketNotificationDefaultsProvider } from '@alga-psa/tickets/lib/notificationSuppressionDefaults';
import { RecordsExportProvider } from '@/components/recordsExport/RecordsExportProvider';
import { RecordsImportProvider } from '@/components/recordsImport/RecordsImportProvider';

import type { DirectoryShellSeed } from '@/lib/loadDirectoryShell';

// AlgaDesk-only shell (document editor providers and all): its own chunk, so the PSA shell that serves Clients
// and Contacts does not carry it. Still server-rendered on the AlgaDesk branch.
const AlgaDeskMspShell = dynamic(() => import("@/components/layout/AlgaDeskMspShell"));
// Likewise the co-managed customer shell (its password-change form included).
const CoManagedCustomerShell = dynamic(() => import('@/components/co-managed/CoManagedCustomerShell'));
const NO_TENANT_IMPORT: TenantImportMode = { active: false, migrationJobId: null };
export interface MspOnboardingState {
  needsOnboarding: boolean;
  canRunOnboarding: boolean;
  onboardingResolvedServerSide: boolean;
}

interface Props {
  children: React.ReactNode;
  /** Ended-relationship notice for a customer workspace; null for every other product. */
  workspaceNotice?: CoManagedWorkspaceNoticeState;
  tenantImportMode?: TenantImportMode;
  session: Session | null;
  directoryShell?: DirectoryShellSeed;
  /** Tenant default currency (default_billing_settings) for CurrencyFormatProvider. */
  currencyCode?: string;
  /** Date shape resolved from the tenant's country, for DateFormatProvider. */
  dateFormat?: CountryDateFormat | null;
  /** notification_settings.default_dont_notify_customer, seeding ticket notification checkboxes. */
  dontNotifyCustomerDefault?: boolean | PromiseLike<boolean>;
  productCode: ProductCode;
  /** The user's principal kind (a seat technician's surface); null for an ordinary MSP user. */
  surfaceKind?: string | null;
  needsOnboarding?: boolean;
  /** Whether this user may run workspace setup; only they are sent to it. */
  canRunOnboarding?: boolean;
  /**
   * Streamed onboarding resolution from MspLayout so workspace setup access and
   * tenant_settings reads do not block first byte. When supplied, supersedes
   * the scalar onboarding props once resolved without triggering a fallback POST.
   */
  onboardingState?: PromiseLike<MspOnboardingState>;
  initialSidebarCollapsed: boolean;
  initialLocale?: SupportedLocale | null;
  /** Server-embedded i18n resources for the route (skips per-namespace HTTP fetches). */
  preloadedLocaleResources?: Record<string, Record<string, unknown>>;
  preloadedFallbackResources?: Record<string, Record<string, unknown>>;
  /**
   * True when the server authoritatively resolved onboarding status from tenant
   * settings this request. Lets the client skip its defensive re-fetch of
   * getTenantSettings (the server value already drives `needsOnboarding`).
   */
  onboardingResolvedServerSide?: boolean;
  /** Self-host install (license_state row present). Hosted/SaaS = false. */
  selfHostLicensing?: boolean;
  /** Enterprise white-label logo/name; null keeps the stock Alga chrome. */
  mspBranding?: MspBranding | null;
}

function OnboardingRedirectFallback() {
  const { t } = useTranslation('msp/core');

  return (
    <div className="flex min-h-screen items-center justify-center bg-[rgb(var(--color-background))] px-tile-x">
      <div className="max-w-md text-center" role="status" aria-live="polite">
        <div className="mx-auto mb-block h-10 w-10 animate-spin rounded-full border-2 border-[rgb(var(--color-border-300))] border-t-[rgb(var(--color-primary-500))]" />
        <h1 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
          {t('onboardingRedirect.title')}
        </h1>
        <p className="mt-title text-sm text-[rgb(var(--color-text-600))]">
          {t('onboardingRedirect.description')}
        </p>
        <a
          id="msp-onboarding-redirect-fallback-link"
          href="/msp/onboarding"
          className="mt-block inline-flex text-sm font-medium text-[rgb(var(--color-primary-600))] underline-offset-4 hover:underline"
        >
          {t('onboardingRedirect.action')}
        </a>
      </div>
    </div>
  );
}

export function MspLayoutClient({
  children,
  session,
  directoryShell,
  currencyCode,
  dateFormat,
  dontNotifyCustomerDefault = false,
  productCode,
  surfaceKind = null,
  needsOnboarding = false,
  canRunOnboarding = false,
  onboardingState,
  initialSidebarCollapsed,
  initialLocale,
  preloadedLocaleResources,
  preloadedFallbackResources,
  onboardingResolvedServerSide = false,
  selfHostLicensing = false,
  mspBranding = null,
  workspaceNotice = null,
  tenantImportMode = NO_TENANT_IMPORT,
}: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const isOnboardingPage = pathname === "/msp/onboarding";
  const routeBehavior = resolveProductRouteBehavior({ productCode, surfaceKind }, pathname);
  const sessionTenant = session?.user?.tenant;
  const shortcutPreference = useKeyboardShortcutPreferenceStorage({
    userId: session?.user?.id,
    streamedServerValue: directoryShell?.shortcuts,
  });
  const dataTablePreferences = useUserPreference<DataTablePageSizes>(DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY, {
    defaultValue: {},
    localStorageKey: `${DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY}:${session?.user?.id ?? 'anonymous'}`,
    userId: session?.user?.id,
    streamedServerValue: directoryShell?.tablePageSizes,
  });
  const [streamedOnboarding, setStreamedOnboarding] = useState<MspOnboardingState | null>(null);
  const [clientNeedsOnboarding, setClientNeedsOnboarding] = useState(false);
  const [clientOnboardingCheckComplete, setClientOnboardingCheckComplete] = useState(false);

  useEffect(() => {
    if (!onboardingState) {
      setStreamedOnboarding(null);
      return;
    }
    let isCancelled = false;
    Promise.resolve(onboardingState)
      .then((resolved) => {
        if (!isCancelled) {
          setStreamedOnboarding(resolved);
        }
      })
      .catch(() => {
        if (!isCancelled) {
          setStreamedOnboarding({
            needsOnboarding: false,
            canRunOnboarding: false,
            onboardingResolvedServerSide: true,
          });
        }
      });
    return () => {
      isCancelled = true;
    };
  }, [onboardingState]);

  const onboardingPending = Boolean(onboardingState) && streamedOnboarding === null;
  const effectiveNeedsOnboarding = streamedOnboarding ? streamedOnboarding.needsOnboarding : needsOnboarding;
  const effectiveCanRunOnboarding = streamedOnboarding ? streamedOnboarding.canRunOnboarding : canRunOnboarding;
  const effectiveOnboardingResolvedServerSide = streamedOnboarding
    ? streamedOnboarding.onboardingResolvedServerSide
    : onboardingResolvedServerSide;

  // Only a user who can complete workspace setup is ever sent to it.
  const canRunProductOnboarding = productUsesWorkspaceOnboarding(productCode) && effectiveCanRunOnboarding;
  const shouldForceOnboarding = canRunProductOnboarding && (effectiveNeedsOnboarding || clientNeedsOnboarding);
  const redirectCustomerHome = productCode === 'co_managed' && (isOnboardingPage || pathname === '/msp/dashboard' || pathname === '/msp');
  const canShowLicenseBanner =
    selfHostLicensing &&
    !isOnboardingPage &&
    !shouldForceOnboarding &&
    clientOnboardingCheckComplete;

  useEffect(() => {
    if (shouldForceOnboarding && !isOnboardingPage) {
      router.replace("/msp/onboarding");
    }
  }, [shouldForceOnboarding, isOnboardingPage, router]);

  useEffect(() => {
    if (redirectCustomerHome) router.replace('/msp/tickets');
  }, [redirectCustomerHome, router]);

  useEffect(() => {
    let isCancelled = false;

    setClientNeedsOnboarding(false);

    if (onboardingPending) {
      setClientOnboardingCheckComplete(false);
      return () => {
        isCancelled = true;
      };
    }

    // The server already resolved onboarding from tenant settings; trust it and
    // skip the client re-fetch (avoids a getTenantSettings round-trip on load).
    setClientOnboardingCheckComplete(effectiveOnboardingResolvedServerSide);

    // A user who cannot run setup is never redirected to it, so there is
    // nothing to look up: skip the tenant settings fetch.
    if (!canRunProductOnboarding) {
      setClientOnboardingCheckComplete(true);
      return () => {
        isCancelled = true;
      };
    }

    if (effectiveOnboardingResolvedServerSide || effectiveNeedsOnboarding || isOnboardingPage || !sessionTenant) {
      return () => {
        isCancelled = true;
      };
    }

    void getTenantSettings()
      .then((settings) => {
        if (isCancelled) {
          return;
        }

        if (!settings) {
          setClientOnboardingCheckComplete(true);
          return;
        }

        const hasOnboardingFlags =
          Object.prototype.hasOwnProperty.call(settings, 'onboarding_completed') &&
          Object.prototype.hasOwnProperty.call(settings, 'onboarding_skipped');

        if (hasOnboardingFlags && !settings.onboarding_completed && !settings.onboarding_skipped) {
          // The redirect effect above performs the navigation; keeping `router`
          // out of this effect means a new router identity never re-fetches
          // tenant settings (which would blink the license banner off and on).
          setClientNeedsOnboarding(true);
          return;
        }

        setClientOnboardingCheckComplete(true);
      })
      .catch((error) => {
        console.error('Error checking onboarding status:', error);
        if (!isCancelled) {
          setClientOnboardingCheckComplete(true);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [onboardingPending, effectiveNeedsOnboarding, isOnboardingPage, sessionTenant, effectiveOnboardingResolvedServerSide, canRunProductOnboarding]);

  const isAlgaDesk = productCode === 'algadesk';
  // Rendered by the shell inside its flex column: the shell root is `fixed inset-0`
  // and would paint over a banner placed beside it.
  const licenseBanner = canShowLicenseBanner ? <LicenseBanner initialStatus={directoryShell?.licenseStatus} /> : null;

  const content = shouldForceOnboarding && !isOnboardingPage ? (
    <OnboardingRedirectFallback />
  ) : (
    <AppSessionProvider session={session}>
      <CoManagedWorkspaceBoundary productCode={productCode} requireAcceptance>
      <MspBrandingProvider branding={mspBranding}>
      <ProductProvider productCode={productCode} surfaceKind={surfaceKind}>
        <TierProvider selfHostLicensing={selfHostLicensing}>
          <MspCallLinkProvider initialState={directoryShell?.callLinkState}>
          <IncomingCallProvider tenant={session?.user?.tenant} userId={session?.user?.id}>
          <PostHogUserIdentifier />
          {/* The reference-list cache spans every MSP page: lists are edited on screens outside the
              workspace route layouts (settings, onboarding), and their invalidations must reach it. */}
          <MspReferenceDataProvider scope={referenceDataScope(session?.user?.tenant, session?.user?.id)}>
          <TagProvider>
            <ClientUIStateProvider
              initialPageState={{
                id: 'msp-portal',
                title: isAlgaDesk ? 'AlgaDesk MSP' : 'MSP Portal',
                components: []
              }}
            >
              <DataTablePreferencesProvider
                pageSizes={dataTablePreferences.value}
                hasLoaded={dataTablePreferences.hasLoadedInitial && !dataTablePreferences.isLoading}
                onPageSizesChange={dataTablePreferences.setValue}
              >
                {redirectCustomerHome ? null : isOnboardingPage ? children : (
                <KeyboardShortcutsProvider
                  routeKey={pathname ?? '/msp'}
                  storage={shortcutPreference.storage}
                  onConflict={({ binding, actionIds }) => {
                    if (process.env.NODE_ENV !== 'production') {
                      console.warn(
                        `[keyboard-shortcuts] "${binding}" is bound to multiple actions and was ignored: ${actionIds.join(', ')}`,
                      );
                    }
                  }}
                >
                  {productCode === 'co_managed' ? (
                    <CoManagedCustomerShell><CoManagedWorkspaceNotice notice={workspaceNotice} />{routeBehavior === 'allowed' ? children : pathname?.startsWith('/msp/settings')
                      ? <SectionPageEdge><ProductRouteBoundary behavior={routeBehavior} scope="msp" /></SectionPageEdge>
                      : <ProductRouteBoundary behavior={routeBehavior} scope="msp" />}</CoManagedCustomerShell>
                  ) : isAlgaDesk ? (
                    routeBehavior === 'allowed' ? (
                      <AlgaDeskMspShell initialSidebarCollapsed={initialSidebarCollapsed} topBanner={licenseBanner}>
                        {children}
                      </AlgaDeskMspShell>
                    ) : (
                      <SectionPageEdge><ProductRouteBoundary behavior={routeBehavior} scope="msp" /></SectionPageEdge>
                    )
                  ) : (
                    <AIChatContextProvider>
                      <DefaultLayout
                        initialSidebarCollapsed={initialSidebarCollapsed}
                        topBanner={<>{licenseBanner}<TenantImportBanner initialMode={tenantImportMode} /></>}
                        directoryShell={directoryShell}
                        selfHostLicensing={selfHostLicensing}
                        sessionUser={session?.user}
                      >
                        {children}
                      </DefaultLayout>
                    </AIChatContextProvider>
                  )
                  }
                </KeyboardShortcutsProvider>
                )}
              </DataTablePreferencesProvider>
            </ClientUIStateProvider>
          </TagProvider>
          </MspReferenceDataProvider>
          </IncomingCallProvider>
          </MspCallLinkProvider>
        </TierProvider>
      </ProductProvider>
      </MspBrandingProvider>
      </CoManagedWorkspaceBoundary>
    </AppSessionProvider>
  );

  return (
    <I18nWrapper
      portal="msp"
      initialLocale={initialLocale || undefined}
      preloadedResources={preloadedLocaleResources}
      preloadedFallbackResources={preloadedFallbackResources}
    >
      <CurrencyFormatProvider currencyCode={currencyCode || 'USD'}>
        <DateFormatProvider dateFormat={dateFormat}>
          <TicketNotificationDefaultsProvider dontNotifyCustomer={dontNotifyCustomerDefault}>
            <RecordsImportProvider>
              <RecordsExportProvider>{content}</RecordsExportProvider>
            </RecordsImportProvider>
          </TicketNotificationDefaultsProvider>
        </DateFormatProvider>
      </CurrencyFormatProvider>
    </I18nWrapper>
  );
}
