import type { Metadata } from "next";
import "./globals.css";
import "./print.css";
import { ThemedToaster } from '@alga-psa/ui/components/ThemedToaster';
// Granular action imports: the /actions barrel would pull every tenancy 'use server'
// file into every route's server-reference manifest (dev OOM — see package-build-system.md).
import { getCurrentTenant } from '@alga-psa/tenancy/actions/coreTenantActions';
import {
  getTenantBrandingByDomain,
  getTenantPortalConfigBySlug,
  getTenantThemeByDomain,
} from '@alga-psa/tenancy/actions/tenant-actions/getTenantBrandingByDomain';
import { getRenderTenantTheme } from '@/lib/getRenderTenantTheme';
import { DEFAULT_TENANT_THEME } from '@alga-psa/tenancy/lib/tenantTheme';
import { generateCustomThemeStyles } from '@alga-psa/tenancy/lib/customTheme';
import { isEnterprise } from '@alga-psa/core/features';
import { resolvePostHogConnection } from '@alga-psa/core/posthogConnection';
import { TenantProvider } from '@alga-psa/ui/components/providers/TenantProvider';
import { DynamicExtensionProvider } from '@alga-psa/ui/components/providers/DynamicExtensionProvider';
import { PostHogProvider } from '@/components/providers/PostHogProvider';
import { resolveRootFeatureFlagBootstrap } from '@/lib/feature-flags/rootFeatureFlagBootstrap';
// Side effect: the render-wide billing catalog scope (one catalog context load per server render).
import '@/lib/co-managed/billingCatalogRenderScope';
// Side effect: the render-wide auth scope (one session + revocation + user-with-roles load per server render).
import '@/lib/auth/authRenderScope';
import { AppThemeProvider } from '@/components/providers/AppThemeProvider';
import { ThemeBridge } from '@/components/providers/ThemeBridge';
import { ClientUIStateProvider } from '@alga-psa/ui/ui-reflection/ClientUIStateProvider';
import { getServerLocale, getServerTranslation, registerServerLocaleResolver } from "@alga-psa/ui/lib/i18n/serverOnly";
import { getRenderHierarchicalLocale } from '@/lib/i18n/getRenderHierarchicalLocale';
import { registerPublicQuoteRouteLocale } from '@/lib/quote/publicQuoteRouteLocale';
import { registerSurveyRespondRouteLocale } from '@/lib/surveys/surveyRespondRouteLocale';
import { cookies, headers } from 'next/headers.js';
import { generateBrandingStyles } from "@alga-psa/tenancy";
import { resolveDeploymentCapabilities } from '@/lib/deployment/deploymentProfile';
import { resolveRequestHost, resolveRequestOrigin } from '@/lib/deployment/requestHost';
import '@mantine/core/styles.css';
// Loaded last so the Inter font-token overrides win over Mantine defaults.
import './font-overrides.css';
// Plain-named Inter / JetBrains Mono faces, so the document-template preview
// resolves the same families the generated PDF embeds.
import './pdf-template-fonts.css';

// Self-hosted Inter (variable) — no build-time network fetch (font files live
// in ./fonts and are read locally by next/font/local).
// Only the upright face goes through next/font: it preloads every file in a
// localFont call, and the 388 KB italic would then download on every page.
// The italic is declared lazily under the same (hashed) family name instead —
// see interItalicFace below — so browsers fetch it only when italics render.
import localFont from 'next/font/local';
const inter = localFont({
  src: [
    { path: './fonts/InterVariable.woff2', style: 'normal', weight: '100 900' },
  ],
  variable: '--font-inter',
  display: 'swap',
});
// next/font only exposes the hashed family via style.fontFamily, e.g.
// "'__Inter_abc123', '__Inter_Fallback_abc123'". Reuse the first name so the
// italic @font-face joins the upright family (no preload link is emitted).
const interFamily = (inter.style?.fontFamily ?? "'Inter'").split(',')[0].trim();
const interItalicFace = `@font-face{font-family:${interFamily};font-style:italic;font-weight:100 900;font-display:swap;src:url('/fonts/InterVariable-Italic.woff2') format('woff2')}`;
// Self-hosted JetBrains Mono (variable) for code and machine identifiers.
const jetbrainsMono = localFont({
  src: [{ path: './fonts/JetBrainsMono.woff2', style: 'normal', weight: '100 800' }],
  variable: '--font-mono',
  display: 'swap',
});

export const dynamic = 'force-dynamic';
//export const revalidate = false;

// Opt-in diagnostics (ALGA_SERVER_TIMING=1). Off by default.
// Uses process.stdout.write so Next's prod removeConsole compiler transform never strips it.
const SERVER_TIMING = process.env.ALGA_SERVER_TIMING === '1';
function emitTiming(label: string, ms: number): void {
  if (!SERVER_TIMING) return;
  process.stdout.write(`[server-timing] root-layout ${label}: ${ms.toFixed(1)}ms\n`);
}
function timed<T>(label: string, promise: Promise<T>, t0: number): Promise<T> {
  if (!SERVER_TIMING) return promise;
  return promise.finally(() => emitTiming(label, performance.now() - t0));
}

// instrumentation.ts registers this too, but it is compiled into a different
// webpack layer than server rendering, so the module-level singleton it sets is
// invisible to `getServerLocale()`. Registering here puts the resolver in the
// RSC layer's copy — the root layout is in every route's module graph. Without
// it `getServerLocale()` reaches no caller-supplied options either, so the DB
// hierarchy is skipped entirely and every server-rendered string falls back to
// the browser's Accept-Language.
registerServerLocaleResolver(() => getRenderHierarchicalLocale());
// Token-addressed routes speak their recipient's language, not the session's.
registerPublicQuoteRouteLocale();
registerSurveyRespondRouteLocale();

export async function generateMetadata(): Promise<Metadata> {
  const metaT0 = performance.now();
  const headersList = await headers();
  const request = { headers: headersList };
  const caps = resolveDeploymentCapabilities();
  const host = resolveRequestHost(request, caps).hostHeader || 'localhost:3010';
  const metadataBase = resolveRequestOrigin(request, caps, {
    fallbackHost: 'localhost:3010',
    fallbackProto: host.includes('localhost') ? 'http' : 'https',
  });
  const { t } = await getServerTranslation(undefined, 'metadata');
  emitTiming('generateMetadata', performance.now() - metaT0);

  return {
    metadataBase,
    title: {
      template: '%s | AlgaPSA',
      default: 'AlgaPSA',
    },
    keywords: t('app.keywords', {
      defaultValue: 'MSP, managed service provider, IT services, network management, cloud services',
    }),
    authors: [{ name: "Nine Minds" }],
    description: t('app.description', { defaultValue: 'Managed service provider application' }),
    icons: {
      icon: '/favicon.ico',
    },
    openGraph: {
      images: [
        {
          url: "/images/avatar-purple-background.png",
          width: 400,
          height: 400,
          alt: "AlgaPSA",
        },
      ],
    },
  };
}

function MainContent({ children, tenant }: { children: React.ReactNode; tenant: string | null }) {
  return (
    <TenantProvider tenant={tenant}>
      <AppThemeProvider>
        <ThemeBridge>
          <DynamicExtensionProvider>
            <ClientUIStateProvider
              initialPageState={{
                id: 'msp-application',
                title: 'MSP Application',
                components: []
              }}
            >
              {children}
            </ClientUIStateProvider>
          </DynamicExtensionProvider>
          <ThemedToaster />
        </ThemeBridge>
      </AppThemeProvider>
    </TenantProvider>
  );
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const rootT0 = performance.now();
  // Check if this is a client portal route and inject branding styles
  const headersList = await headers();
  const host = headersList.get('host') || '';
  const pathname = headersList.get('x-pathname')
    || headersList.get('x-middleware-pathname')
    || '';
  const portalDomain = headersList.get('x-client-portal-domain') || host;
  const portalTenantSlug = headersList.get('x-client-portal-tenant-slug');

  // Determine if we're on a client portal page
  const isClientPortal = pathname.includes('/client-portal')
    || pathname.includes('/auth/client-portal')
    || headersList.get('x-client-portal-theme-context') === '1';

  // The locale needs only the request, so it starts with the tenant lookup instead of after the portal
  // branding and theme reads.
  const localeRequest = timed('locale', getServerLocale(), rootT0);
  localeRequest.catch(() => undefined); // surfaced where it is awaited below
  const tenant = await timed('getCurrentTenant', getCurrentTenant(), rootT0);

  let brandingStyles = '';
  let anonymousPortalTheme = DEFAULT_TENANT_THEME;
  if (isClientPortal) {
    const portalConfig = portalTenantSlug
      ? await getTenantPortalConfigBySlug(portalTenantSlug)
      : {
          branding: await getTenantBrandingByDomain(portalDomain),
          theme: await getTenantThemeByDomain(portalDomain),
        };
    // Use precomputed styles if available, otherwise generate them
    brandingStyles = portalConfig.branding?.computedStyles
      || generateBrandingStyles(portalConfig.branding);
    anonymousPortalTheme = portalConfig.theme;
  }

  // The theme pair is tenant-wide, so it has to resolve on every surface: from
  // the session when someone is signed in, from the request host otherwise
  // (same vanity-domain lookup portal branding already uses).
  const themeRequest = timed(
    'theme',
    isEnterprise
      ? tenant
        ? getRenderTenantTheme(tenant)
        : Promise.resolve(isClientPortal ? anonymousPortalTheme : DEFAULT_TENANT_THEME)
      : Promise.resolve(DEFAULT_TENANT_THEME),
    rootT0,
  );
  // Drives screen-reader pronunciation, browser translation prompts and CSS
  // `:lang()` — it has to follow the resolved locale, not a hardcoded 'en'.
  // Server-evaluated capability decisions, so gated UI renders on first paint and
  // follows the server even when posthog-js is blocked.
  // The three reads are independent once the tenant is known, so they overlap.
  const [theme, locale, initialFeatureFlags] = await Promise.all([
    themeRequest,
    localeRequest,
    timed('featureFlags', resolveRootFeatureFlagBootstrap(tenant ?? null), rootT0),
  ]);
  emitTiming('total-before-render', performance.now() - rootT0);

  // Always derived from the stored tokens, never from the CSS cached beside them:
  // a tenant who saved a custom pair before a generator fix would otherwise keep
  // the old ramps forever. The build is a few hundred bytes of string work.
  const customThemeStyles = theme.pairId === 'custom' && theme.customTheme
    ? generateCustomThemeStyles(theme.customTheme)
    : '';

  return (
    <html
      lang={locale}
      data-theme-pair={theme.pairId}
      className={`${inter.variable} ${jetbrainsMono.variable} ${inter.className}`}
      suppressHydrationWarning
    >
      <head>
        <style id="inter-italic-face" dangerouslySetInnerHTML={{ __html: interItalicFace }} />
        {/* Cascade order matters: the pair blocks in globals.css lose to the custom
            pair, which loses to the branding accents (they carry !important). */}
        {customThemeStyles && (
          <style
            id="server-tenant-theme-styles"
            dangerouslySetInnerHTML={{ __html: customThemeStyles }}
          />
        )}
        {/* Inject client portal branding styles directly in head for immediate application */}
        {brandingStyles && (
          <style
            id="server-tenant-branding-styles"
            dangerouslySetInnerHTML={{ __html: brandingStyles }}
          />
        )}
      </head>
      <body className={`${inter.className} ${inter.variable}`} suppressHydrationWarning>
        <PostHogProvider connection={resolvePostHogConnection()} initialFeatureFlags={initialFeatureFlags}>
           <MainContent tenant={tenant}>{children}</MainContent>
        </PostHogProvider>
      </body>
    </html>
  );
}
