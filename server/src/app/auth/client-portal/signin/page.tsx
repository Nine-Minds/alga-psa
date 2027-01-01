import { redirect } from 'next/navigation';
import { ClientPortalSignIn, ClientPortalSsoFailureNotice, PortalSwitchPrompt } from '@alga-psa/auth/client';
import { requestClientPortalLoginLinksAction } from '../../../actions/tenantDiscoveryActions';
import { ClientPortalTenantDiscovery } from '@alga-psa/client-portal/components';
import { I18nWrapper } from '@alga-psa/tenancy/components';
import {
  getTenantBrandingByDomain,
  getTenantBrandingBySlug,
  getTenantLocaleByDomain,
  getTenantLocaleBySlug,
  getTenantSlugByDomain,
} from '@alga-psa/tenancy/actions';
import { getSession } from '@alga-psa/auth';
import { createClientPortalSessionHandoff } from '@alga-psa/auth/nextAuthOptions';
import { getClientPortalSignInSsoProviders } from '@alga-psa/auth/lib/sso/clientPortalSsoResolution';
import { isValidTenantSlug } from '@shared/utils/tenantSlug';
import { UserSession } from '@alga-psa/db/models/UserSession';
import { recordPortalDomainSeen } from '@/lib/portal-domains/portalDomainSeen';
import { resolveSafeCallbackUrl } from '@/lib/auth/safeCallbackUrl';
import type { Metadata } from 'next';
import { getServerLocale, getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PortalBrandingStyles } from '@/lib/auth/portalBranding';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('auth.clientPortal.signin.title', { defaultValue: 'Client portal sign in' }),
  };
}

export default async function ClientSignInPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const callbackUrl = typeof params?.callbackUrl === 'string' && params.callbackUrl ? params.callbackUrl : '/client-portal/dashboard';

  // Get portalDomain from query parameter (set by middleware for vanity domains)
  const portalDomain = typeof params?.portalDomain === 'string' ? params.portalDomain : null;

  // Reaching this page with a portalDomain proves a request arrived bearing that
  // vanity Host (i.e. the operator's proxy forwarded it). Record it best-effort so
  // Settings can warn when an active appliance domain is never actually reachable.
  if (portalDomain) {
    void recordPortalDomainSeen(portalDomain);
  }

  // Get tenant slug from query parameter
  const tenantParam = typeof params?.tenant === 'string' ? params.tenant : '';
  const slugFromQuery = isValidTenantSlug(tenantParam) ? tenantParam.toLowerCase() : undefined;

  // A vanity sign-in arrives here as `?portalDomain=<host>` with no slug, and the
  // credentials call it feeds would then look the email up across every tenant —
  // an email present in two client portals signs in to an arbitrary one. The
  // domain names its tenant, so resolve it and carry it into the form.
  const tenantSlug = slugFromQuery
    ?? (portalDomain ? (await getTenantSlugByDomain(portalDomain)) ?? undefined : undefined);

  const session = await getSession();
  if (session?.user) {
    // Verify session hasn't been revoked before redirecting
    const sessionId = (session as any).session_id;
    if (sessionId && session.user.tenant) {
      const isRevoked = await UserSession.isRevoked(session.user.tenant, sessionId);
      if (isRevoked) {
        // Session was revoked, continue to show signin form (don't return early yet)
        // We need to continue to check tenant slug/portal domain logic below
      } else if (session.user.user_type === 'internal') {
        // MSP user trying to access client portal - show portal switch prompt
        // Preserve the tenant information from the URL (either portalDomain or tenant slug)
        const queryParams = new URLSearchParams();
        if (portalDomain) {
          queryParams.set('portalDomain', portalDomain);
        }
        if (tenantSlug) {
          queryParams.set('tenant', tenantSlug);
        }

        const targetUrl = queryParams.toString()
          ? `/auth/client-portal/signin?${queryParams.toString()}`
          : '/auth/client-portal/signin';

        // Same trap the tenant-discovery branch fell into: returned outside any
        // provider, this interstitial rendered English at every locale.
        const switchLocale = await getServerLocale();
        return (
          <I18nWrapper portal="client" initialLocale={switchLocale}>
            <PortalSwitchPrompt
              currentPortal="msp"
              targetPortal="client"
              currentPortalUrl="/msp/dashboard"
              targetPortalSigninUrl={targetUrl}
              userEmail={session.user.email}
            />
          </I18nWrapper>
        );
      } else {
        // Valid session, not revoked, correct user type - redirect
        const destination = await resolveSafeCallbackUrl(callbackUrl, {
          fallback: '/client-portal/dashboard',
          tenant: session.user.tenant,
        });
        return redirect((await createClientPortalSessionHandoff(destination, session)) ?? destination);
      }
    }
  }

  // No tenant to sign in against — either nothing identified one, or the vanity
  // host has no active portal_domains row. Show the tenant discovery form, which
  // emails per-tenant login links, rather than an unscoped credentials form.
  // There is no tenant to resolve a locale from here, so fall back to the
  // anonymous resolution the MSP sign-in page uses.
  if (!tenantSlug) {
    const discoveryLocale = await getServerLocale();
    return (
      <I18nWrapper portal="client" initialLocale={discoveryLocale}>
        {/* An SSO mapping failure can land here with no tenant to brand against;
            discovery renders no error of its own, so say why sign-in failed. */}
        <ClientPortalTenantDiscovery requestLoginLinks={requestClientPortalLoginLinksAction} callbackUrl={callbackUrl} notice={<ClientPortalSsoFailureNotice />} />
      </I18nWrapper>
    );
  }

  // Fetch tenant branding and locale based on portalDomain (if present).
  // Without a vanity host the tenant is still known — the `?tenant=` slug names
  // it — so the portal language resolves from that instead. Otherwise a tenant
  // with no custom domain gets English regardless of what it configured.
  const [branding, locale] = portalDomain
    ? await Promise.all([
        getTenantBrandingByDomain(portalDomain),
        getTenantLocaleByDomain(portalDomain),
      ])
    : await Promise.all([
        getTenantBrandingBySlug(tenantSlug),
        getTenantLocaleBySlug(tenantSlug),
      ]);

  // Only the providers this tenant offers reach the browser, so the buttons are
  // right on first paint. A lookup failure yields none; the password form still works.
  const offeredProviders = await getClientPortalSignInSsoProviders({
    tenantSlug,
    portalDomain,
  });

  return (
    <I18nWrapper portal="client" initialLocale={locale || undefined}>
      <PortalBrandingStyles branding={branding} />
      <ClientPortalSignIn
        branding={branding}
        callbackUrl={callbackUrl}
        portalDomain={portalDomain || undefined}
        tenantSlug={tenantSlug}
        offeredProviders={offeredProviders}
      />
    </I18nWrapper>
  );
}
