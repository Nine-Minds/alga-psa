import { NextResponse } from 'next/server';
import { isClientUserType, isInteractiveUserType } from '@alga-psa/types';
import { auth } from './app/api/auth/[...nextauth]/edge-auth';
import { bodySizeGuardResponse } from './middleware/bodySizeGuard';
import { allowedCorsOrigin, appendVaryOrigin, buildCorsAllowlist, extensionCorsAllowlist } from './middleware/cors';
import { principalApiSurfaceResponse } from './middleware/principalApiSurface';
import { getSessionCookieName } from './lib/auth/sessionCookies';
import { i18nMiddleware, shouldSkipI18n } from './middleware/i18n';
import { resolveDeploymentCapabilities, type DeploymentCapabilities } from './lib/deployment/deploymentProfile';
import { resolveRequestHost, resolveRequestOrigin, detectForwardedHostRewrite } from './lib/deployment/requestHost';
import { MIGRATED_SETTINGS_TAB_IDS } from './components/settings/settingsTabsRegistry';
import {
  PUBLIC_QUOTE_DECISION_PATTERN,
  PUBLIC_QUOTE_PAGE_PATTERN,
  PUBLIC_QUOTE_PDF_PATTERN,
} from './lib/quote/publicQuotePaths';
import {
  PUBLIC_ACCEPTANCE_DECISION_PATTERN,
  PUBLIC_ACCEPTANCE_PAGE_PATTERN,
} from './lib/acceptance/publicAcceptancePaths';
import { CAPABILITY_PROBE_PATHS } from './lib/capability/probePaths';
import { resolveHostSurface } from './lib/portal-domains/hostSurface';
import { portalDomainServes, surfaceForPath, type PortalDomainSurface } from '@alga-psa/shared/core/portalDomainSurface';
import {
  applyMcpBrowserClientCors,
  applyMcpBrowserClientPreflightHeaders,
  isMcpAuthorizePath,
  isMcpBrowserClientPath,
} from './lib/mcp/corsPolicy';

// Minimal, Edge-safe middleware: API key header presence check for select API routes
// and auth gate for /msp paths, plus i18n locale resolution. Heavy logic stays in route handlers.
//
// Important: for `/api/*` routes, this middleware runs before the route handler. A route can be
// session-authenticated at the handler level and still fail here with `Unauthorized: API key missing`
// unless it is explicitly allowlisted below.

// =============================================================================
// CORS Configuration - credentialed CORS only for allowlisted origins
// =============================================================================
// An origin gets Access-Control-Allow-Origin (+ Allow-Credentials) only when it is the canonical
// app origin (NEXTAUTH_URL), the origin the request itself arrived on (same-origin portal/vanity
// hosts), or - outside production - a localhost dev origin. Every other origin gets no CORS
// headers, so browsers block cross-origin reads. `*` is never sent. See middleware/cors.ts.

/**
 * Apply CORS headers to a response; only allowlisted origins get ACAO and credentials.
 */
function applyCorsHeaders(response: NextResponse, origin: string | null, allowed: ReadonlySet<string>): NextResponse {
  const match = allowedCorsOrigin(origin, allowed);
  if (match) {
    response.headers.set('Access-Control-Allow-Origin', match);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
  } else {
    response.headers.delete('Access-Control-Allow-Origin');
    response.headers.delete('Access-Control-Allow-Credentials');
  }
  appendVaryOrigin(response.headers);
  return response;
}

/**
 * Create a CORS preflight response for OPTIONS requests. Disallowed or missing origins get a
 * bare 204 so the browser fails the preflight closed.
 */
function corsPreflightResponse(origin: string | null, allowed: ReadonlySet<string>): NextResponse {
  const response = new NextResponse(null, { status: 204 });
  const match = allowedCorsOrigin(origin, allowed);
  if (match) {
    response.headers.set('Access-Control-Allow-Origin', match);
    response.headers.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    response.headers.set('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-API-Key,X-Tenant-ID,X-Request-ID,X-Idempotency-Key');
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.set('Access-Control-Max-Age', '86400');
  }
  response.headers.set('Vary', 'Origin, Access-Control-Request-Headers');
  return response;
}

// =============================================================================
// Middleware
// =============================================================================
const protectedPrefix = '/msp';
const clientPortalPrefix = '/client-portal';
const publicPagePaths = new Set(['/payment-methods/setup-complete']);
// Durable emailed invoice payment link: /pay/<opaque signed token>. Exactly one
// base64url segment; the page verifies the token itself (no session exists).
const PUBLIC_PAY_LINK_PATH = /^\/pay\/[A-Za-z0-9_-]{1,512}$/;

export function isPublicPagePath(pathname: string): boolean {
  return publicPagePaths.has(pathname) || PUBLIC_PAY_LINK_PATH.test(pathname);
}

/**
 * Public, session-less quote review (alga-2026-0002820); shapes live in
 * lib/quote/publicQuotePaths. Authorization is the token itself, checked in the
 * page / route handler.
 */

export function isPublicQuotePagePath(pathname: string): boolean {
  return PUBLIC_QUOTE_PAGE_PATTERN.test(pathname);
}

export function isPublicQuotePdfPath(pathname: string): boolean {
  return PUBLIC_QUOTE_PDF_PATTERN.test(pathname);
}

export function isPublicQuoteDecisionPath(pathname: string): boolean {
  return PUBLIC_QUOTE_DECISION_PATTERN.test(pathname);
}

export function isPublicQuoteReviewPath(pathname: string): boolean {
  return isPublicQuotePagePath(pathname) || isPublicQuotePdfPath(pathname) || isPublicQuoteDecisionPath(pathname);
}

/** The token is a bearer secret in the URL: never leak it via Referer, never index it. */
export function applyPublicQuoteReviewHeaders<T extends { headers: Headers }>(response: T): T {
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/**
 * Public, session-less checkout acceptance (S33); shapes live in lib/acceptance/publicAcceptancePaths.
 * Authorization is the token itself, re-verified in the page / decision route.
 */
export function isPublicAcceptancePagePath(pathname: string): boolean {
  return PUBLIC_ACCEPTANCE_PAGE_PATTERN.test(pathname);
}

export function isPublicAcceptanceDecisionPath(pathname: string): boolean {
  return PUBLIC_ACCEPTANCE_DECISION_PATTERN.test(pathname);
}

export function isPublicAcceptancePath(pathname: string): boolean {
  return isPublicAcceptancePagePath(pathname) || isPublicAcceptanceDecisionPath(pathname);
}

export interface ClientPortalThemeRequestContext {
  isClientPortal: boolean;
  portalDomain?: string;
  tenantSlug?: string;
}

/**
 * Preserve the tenant hints carried by canonical client-portal auth URLs.
 * The root layout cannot read search params, so middleware promotes these
 * validated values to request headers for server-rendered theme resolution.
 */
export function getClientPortalThemeRequestContext(
  pathname: string,
  searchParams: URLSearchParams,
): ClientPortalThemeRequestContext {
  const rawPortalDomain = searchParams.get('portalDomain')?.trim() ?? '';
  const portalDomain = rawPortalDomain.length <= 253
    && /^[a-z0-9.-]+(?::\d+)?$/i.test(rawPortalDomain)
    ? rawPortalDomain.toLowerCase()
    : undefined;

  const rawTenantSlug = searchParams.get('tenant')?.trim() ?? '';
  const tenantSlug = /^[a-f0-9]{12}$/i.test(rawTenantSlug)
    ? rawTenantSlug.toLowerCase()
    : undefined;

  const isClientPortal = pathname.includes('/client-portal')
    || (pathname.startsWith('/auth/') && (
      searchParams.get('portal') === 'client'
      || Boolean(portalDomain)
    ));

  return {
    isClientPortal,
    ...(isClientPortal && portalDomain ? { portalDomain } : {}),
    ...(isClientPortal && tenantSlug ? { tenantSlug } : {}),
  };
}

// Helper function to get canonical URL (reads env var dynamically for testing)
function getCanonicalUrl(): URL | null {
  return process.env.NEXTAUTH_URL ? new URL(process.env.NEXTAUTH_URL) : null;
}

const apiKeySkipPaths = [
  // Edge middleware asks this (unauthenticated, loopback) which surface a custom host serves.
  '/api/portal-domain/surface',
  '/api/health',
  '/api/healthz',
  '/api/readyz',
  // SCIM v2 endpoints authenticate tenant-specific Bearer tokens in-route.
  '/api/scim/',
  '/api/documents/download/',
  '/api/documents/view/',
  '/api/email/webhooks/',
  '/api/calendar/webhooks/',
  '/api/calendar/appointment/',
  '/api/email/oauth/',
  '/api/email/refresh-watch',
  '/api/teams/auth/',
  '/api/teams/bot/',
  '/api/teams/message-extension/',
  '/api/teams/webhooks/',  // Microsoft Graph change notifications; authenticated via clientState secret in the route
  '/api/telephony/webhooks/',  // Microsoft Graph callRecords notifications; authenticated via clientState secret in the route
  '/api/telephony/zoom-phone/',  // Zoom verifies the signed timestamp and raw body in the route
  '/api/telephony/3cx/',  // 3CX CRM template calls; authenticated via per-tenant Bearer ApiKey verified in the route
  '/api/telephony/yeastar/',  // Yeastar Webhook Event Push; authenticated via the X-Signature HMAC verified in the route
  '/api/teams/package/download',
  '/api/online-meetings/recordings/',
  '/api/client-portal/domain-session',
  // Mobile auth endpoints use OTT/refresh tokens (no x-api-key)
  '/api/v1/mobile/auth/',
  // Mobile IAP endpoints are pre-account: provisioning happens before the
  // user has any tenant/api-key; restore + check-email + the Apple webhook
  // are also unauthenticated by design.
  '/api/v1/mobile/iap/',
  // Mobile account endpoints use Bearer auth (validated in route handler)
  '/api/v1/mobile/account/',
  // Public marketing endpoints (capture forms, email open/click tracking,
  // unsubscribe) are unauthenticated by design: rate-limited, honeypotted,
  // HMAC-signed where applicable, and deliberately oracle-free in-route.
  '/api/marketing/capture/',
  '/api/marketing/track/',
  '/api/marketing/unsubscribe/',
  '/api/integrations/ninjaone/callback',
  '/api/integrations/xero/connect',
  '/api/integrations/xero/callback',
  '/api/integrations/qbo/connect',
  '/api/integrations/qbo/callback',
  // Entra integration API routes use session auth via requireEntraAccess
  '/api/integrations/entra/',
  // Marketplace integration & billing issue queue API routes use session auth via
  // requireMarketplaceIntegrationAccess / requireMarketplaceBillingAccess
  '/api/integrations/marketplace/',
  '/api/billing/marketplace/',
  // AI chat endpoints are session-authenticated (MSP UI)
  '/api/chat/',
  // Smart ticket search stream (MSP Tickets page): session-authenticated in-route
  // via getCurrentUser + ticket:read, then streams SSE.
  '/api/smart-search/',
  // AMP migration workspace uploads (MSP UI): session-authenticated in-route
  // via getCurrentUser + import_export permission checks.
  '/api/migrations/',
  // Remote MCP server authenticates in-route (Alga API key OR IdP-delegated Bearer token)
  '/api/mcp',
  // MCP admin/provisioning APIs authenticate in-route (session admin OR API key)
  '/api/v1/mcp/',
  // Workflow definition/run APIs are session-authenticated for MSP workflow UI tooling.
  '/api/workflow-definitions',
  '/api/workflow-definitions/',
  '/api/workflow-runs',
  '/api/workflow-runs/',
  // Workflow registry (authoring discovery surface): session OR API key, resolved in-route.
  '/api/workflow/registry/',
  // Internal MSP UI endpoints (session-authenticated)
  '/api/accounting/csv/',
  '/api/accounting/exports/',
  '/api/webhooks/stripe',
  '/api/webhooks/alternative-payments',
  '/api/webhooks/ninjaone',
  '/api/webhooks/tacticalrmm',
  // AI gateway money/credit lifecycle events; authenticated via the
  // X-Alga-Webhook-Secret shared secret verified in the route handler.
  '/api/webhooks/ai-gateway',
  // Server-to-server webhooks from nm-store. Authenticated via HMAC
  // x-webhook-signature using ALGA_WEBHOOK_SECRET (verified in route handlers).
  '/api/billing/check-tenant',
  '/api/billing/licence-count',
  '/api/billing/licence-usage/',
  // Reactivation / win-back HMAC endpoints (server-to-server from nm-store and
  // the temporal worker; each verifies ALGA_WEBHOOK_SECRET in its route handler).
  '/api/billing/request-reactivation',
  '/api/billing/complete-reactivation',
  '/api/billing/reactivation-token',          // startsWith also covers /reactivation-token/session
  '/api/billing/reactivation-password-reset',
  '/api/inbound/',  // User-configurable inbound webhook receiver; auth per webhook config (HMAC / bearer / IP / path token)
  '/api/files/',   // File download routes use session auth
  '/api/share/',  // Public share link routes handle their own auth
  '/api/ext/',  // Extension API routes handle their own auth
  '/api/ext-proxy/',
  '/api/ext-debug/',  // Extension debug stream uses session auth
  '/api/internal/ext-storage/',  // Runner storage API uses x-runner-auth token
  '/api/internal/ext-runner/',   // Runner install-config/registry API uses x-runner-auth token
  '/api/internal/ext-scheduler/', // Runner scheduler host API uses x-runner-auth token
  '/api/internal/ext-invoicing/', // Runner invoicing host API uses x-runner-auth token
  '/api/internal/ext-clients/', // Runner client read host API uses x-runner-auth token
  '/api/internal/ext-services/', // Runner service read host API uses x-runner-auth token
];

/**
 * Routes exempted from the x-api-key check with exact, path-boundary matching
 * only (never as a prefix). Joined alongside the apiKeySkipPaths entries above
 * because they are exempt by the same rule — in-route authentication — but the
 * prefix entries also exempt every deeper '/'-child, and Level.io has no deeper
 * routes to exempt. Exempting exactly this single POST route keeps prefixed
 * siblings like `/api/webhooks/levelioevil` and any future deeper route behind
 * the API-key gate.
 */
const exactApiKeySkipPaths = [
  // Level.io alert webhooks: single POST route that authenticates the tenant +
  // X-Alga-Webhook-Secret in the route handler (no x-api-key). Same intent as
  // the ninjaone/tacticalrmm entries, but Level has no sub-routes.
  '/api/webhooks/levelio',
  '/api/webhooks/levelio/',
  // Datto RMM alert webhook: single POST route that authenticates the tenant +
  // X-Alga-Webhook-Secret in the route handler (no x-api-key). Exact match only,
  // so `/api/webhooks/dattoevil` and deeper routes stay behind the API-key gate.
  '/api/webhooks/datto',
  '/api/webhooks/datto/',
  // Salesbuildr webhook: single POST route that authenticates the tenant +
  // X-Alga-Webhook-Secret in the route handler (no x-api-key). Exact match only.
  '/api/webhooks/salesbuildr',
  '/api/webhooks/salesbuildr/',
  // The capability probes, generated from the capability registry (one per
  // CAPABILITY_KEYS entry): a read-only GET that authenticates the session
  // in-route (tenant from the session, never the request). Exact match only, so
  // `/api/v1/capabilities`, deeper paths and lookalikes stay behind the API-key
  // gate. Never hand-list a probe here (probeExemption.contract.test.ts).
  ...CAPABILITY_PROBE_PATHS,
  // Notification live-stream token: the MSP shell and the client portal both
  // mint a short-lived Hocuspocus token from their browser session (no
  // x-api-key). The route re-checks the session itself, and
  // `/api/notifications` has no other route to exempt.
  '/api/notifications/live-token',
  // IMAP maintenance routes authenticate the browser session in-handler and
  // require ticket_settings:update. Header presence is never API-key auth.
  '/api/email/imap/resync',
  '/api/email/imap/reconnect',
  // Customer-admin workspace export: a browser form POST from the session-authenticated export page (no
  // x-api-key). The route re-checks the session, the co-managed capability and the export permission itself.
  // Exact match only, so nothing else under /api/co-management is exempted by this entry.
  '/api/co-management/export',
];

export function shouldSkipApiKeyAuth(pathname: string): boolean {
  return pathname === '/api/ticket-comment-attachments/download' ||
    // The audio handler checks the MSP session and interaction/document access.
    /^\/api\/telephony\/call-recordings\/[^/]+$/.test(pathname) ||
    // Public quote PDF: authorized by the path token, resolved in the route handler.
    isPublicQuotePdfPath(pathname) ||
    // Public quote decision (POST): the token is re-verified inside the decision transaction.
    isPublicQuoteDecisionPath(pathname) ||
    // Public checkout acceptance decision (POST): the token is re-verified inside the decision transaction.
    isPublicAcceptanceDecisionPath(pathname) ||
    // Client portal document handlers authenticate the portal session and run
    // the shared tenant/client visibility resolver before serving content.
    /^\/api\/client-portal\/documents\/[^/]+\/(?:file|export)$/.test(pathname) ||
    // Co-managed conversation attachment downloads: the handlers authenticate the
    // session, run capabilityRouteGuard and resolveAttachmentAccess (denied, closed or
    // kill-switched readers get 404). Single-segment ids only; no nested paths.
    /^\/api\/co-management\/attachments\/[^/]+$/.test(pathname) ||
    // Archived conversation bytes: the route independently checks the session,
    // capability, sealed-manifest membership and archive ownership.
    /^\/api\/co-management\/archive-files\/[^/]+$/.test(pathname) ||
    /^\/api\/client-portal\/conversation-attachments\/[^/]+$/.test(pathname) ||
    exactApiKeySkipPaths.includes(pathname) ||
    apiKeySkipPaths.some((path) => pathname.startsWith(path)) ||
    (pathname.startsWith('/api/tickets/') &&
      (pathname.endsWith('/live-token') ||
        // Original-email view for MSP and client-portal readers; the route
        // authenticates the session and reuses the ticket read authorization.
        pathname.endsWith('/email-html'))) ||
    // Named conversation file downloads: the handler authenticates the session, runs
    // capabilityRouteGuard and the conversation's audience check. Single-segment ids only.
    /^\/api\/conversation-files\/[^/]+$/.test(pathname) ||
    // The close-warning handler checks the session, capability and ticket audience.
    /^\/api\/tickets\/[^/]+\/open-email-conversations$/.test(pathname) ||
    (pathname.startsWith('/api/documents/') &&
      (pathname.endsWith('/thumbnail') || pathname.endsWith('/preview') ||
        pathname.endsWith('/download') || pathname.endsWith('/content'))) ||
    // Resumable document uploads: create, chunk (PUT), offset (HEAD/GET), complete, abort. Each handler
    // authenticates the session or API key itself and scopes the upload to tenant and uploader.
    // Exactly these shapes; nothing deeper under /api/documents/uploads is exempted.
    /^\/api\/documents\/uploads(?:\/[^/]+(?:\/complete)?)?$/.test(pathname) ||
    // Session-authenticated inventory SO document endpoints (auth enforced in-handler via withAuth).
    (pathname.startsWith('/api/inventory/sales-orders/') &&
      (pathname.endsWith('/document') || pathname.endsWith('/email-confirmation'))) ||
    // Session-authenticated RMA return slip (C5): RMA read + asset record check enforced in-handler.
    /^\/api\/inventory\/rma\/[^/]+\/document$/.test(pathname) ||
    // Session-authenticated label endpoints (auth + record-level permission enforced in-handler):
    // the PDF render and the read-only lookups the print dialog needs.
    pathname === '/api/labels/pdf' ||
    pathname === '/api/labels/templates' ||
    pathname === '/api/labels/linked-assets' ||
    // Session-authenticated staging box manifest (C6): project read + record-level check in-handler.
    /^\/api\/projects\/staging\/containers\/[^/]+\/manifest$/.test(pathname);
}

export function hasContradictoryPortalIdentity(user: {
  user_type?: unknown;
  clientId?: unknown;
  contactId?: unknown;
} | null | undefined): boolean {
  if (user?.user_type !== 'internal') {
    return false;
  }

  return (typeof user.clientId === 'string' && user.clientId.length > 0)
    || (typeof user.contactId === 'string' && user.contactId.length > 0);
}

export function getVanityClientPortalInternalRedirectTarget(args: {
  pathname: string;
  isAuthPage: boolean;
  requestHostname: string;
  canonicalUrlEnv: URL | null;
  userType?: string | null;
  /**
   * Surface served by the request host when it is an active custom domain
   * (null/undefined = unknown host or failed lookup => legacy client-portal behaviour).
   * Only `client_portal` hosts evict internal users to the canonical host; `msp`/`both`
   * hosts serve the MSP app in place, so the internal user is sent to the dashboard on
   * the SAME host.
   */
  hostSurface?: PortalDomainSurface | null;
  /** Origin of the current request, used to stay on a custom host that serves the MSP app. */
  requestOrigin?: string;
}): URL | null {
  const {
    pathname,
    isAuthPage,
    requestHostname,
    canonicalUrlEnv,
    userType,
    hostSurface,
    requestOrigin,
  } = args;

  if (
    userType !== 'internal' ||
    !canonicalUrlEnv ||
    requestHostname === canonicalUrlEnv.hostname
  ) {
    return null;
  }

  if (
    pathname === '/auth/client-portal/signin' ||
    (pathname.startsWith(clientPortalPrefix) && !isAuthPage)
  ) {
    const servesMspInPlace = hostSurface != null && portalDomainServes(hostSurface, 'msp') && Boolean(requestOrigin);
    return new URL('/msp/dashboard', servesMspInPlace ? requestOrigin : canonicalUrlEnv.origin);
  }

  return null;
}

/**
 * Surface gate for custom domains (alga-2026-0002799, D6): a custom host serves only the
 * app(s) its portal_domains.surface allows. Returns where to send the request instead of
 * serving it, or null to leave it alone (canonical host, API/asset/shared-auth paths, or a
 * path the host serves).
 *
 * `hostSurface` null (unknown host / failed lookup) fails closed to the legacy
 * `client_portal`-only behaviour, so MSP routes are never opened on a host we cannot vouch for.
 */
export function getCustomDomainSurfaceGateRedirect(args: {
  pathname: string;
  search?: string;
  requestHostname: string;
  canonicalUrlEnv: URL | null;
  hostSurface?: PortalDomainSurface | null;
  requestOrigin: string;
}): URL | null {
  const { pathname, search = '', requestHostname, canonicalUrlEnv, hostSurface, requestOrigin } = args;
  // No Host at all cannot be a custom domain (nothing to bind a surface to): not gated.
  if (!canonicalUrlEnv || !requestHostname || requestHostname === canonicalUrlEnv.hostname) {
    return null;
  }
  const pathSurface = surfaceForPath(pathname);
  if (!pathSurface) {
    return null;
  }
  const effectiveSurface: PortalDomainSurface = hostSurface ?? 'client_portal';
  if (portalDomainServes(effectiveSurface, pathSurface)) {
    return null;
  }
  if (pathSurface === 'msp') {
    // Client-portal-only host: MSP routes live on the canonical origin.
    return new URL(`${pathname}${search}`, canonicalUrlEnv.origin);
  }
  // MSP-only host: never serve the portal; send the user to the MSP app on the same host.
  return new URL(pathname.startsWith('/auth/') ? '/auth/signin' : '/msp/dashboard', requestOrigin);
}

// Best-effort, per-isolate throttle for the X-Forwarded-Host rewrite tell-tale.
const forwardedHostWarnAt = new Map<string, number>();
const FORWARDED_HOST_WARN_INTERVAL_MS = 5 * 60 * 1000;

function maybeWarnForwardedHostRewrite(
  request: { headers: { get(name: string): string | null } },
  caps: DeploymentCapabilities
): void {
  const canonical = getCanonicalUrl();
  const tellTale = detectForwardedHostRewrite(request, caps, canonical?.hostname ?? null);
  if (!tellTale) {
    return;
  }
  const now = Date.now();
  const last = forwardedHostWarnAt.get(tellTale.forwardedHost) ?? 0;
  if (now - last < FORWARDED_HOST_WARN_INTERVAL_MS) {
    return;
  }
  forwardedHostWarnAt.set(tellTale.forwardedHost, now);
  console.warn('[middleware] reverse proxy is rewriting the Host header', {
    forwardedHost: tellTale.forwardedHost,
    rewrittenTo: canonical?.hostname,
    hint: 'Custom portal domain is relying on X-Forwarded-Host; also forward the original Host header for resilience.',
  });
}

const _middleware = auth(async (request) => {
  // Next truncates (silently) a body past proxyClientMaxBodySize; refuse it loudly instead.
  const tooLarge = bodySizeGuardResponse(request);
  if (tooLarge) return tooLarge;

  const pathname = request.nextUrl.pathname;
  const deploymentCaps = resolveDeploymentCapabilities();
  const { hostname: requestHostname, hostHeader: requestHostHeader } = resolveRequestHost(request, deploymentCaps);
  maybeWarnForwardedHostRewrite(request, deploymentCaps);
  // The origin the browser actually used. next-auth's `auth()` wrapper rewrites
  // `request.nextUrl` to NEXTAUTH_URL, so on a custom host nextUrl.origin is the canonical
  // origin and must not be used for "stay on this host" redirects.
  const requestOrigin = resolveRequestOrigin(request, deploymentCaps, {
    fallbackProto: request.nextUrl.protocol.replace(/:$/, ''),
    fallbackHost: request.nextUrl.host,
  }).origin;
  // Surface served by a custom host (null on the canonical host / unknown host). Only the
  // routes that branch on it pay for the lookup (cached per isolate, fails closed to null).
  const canonicalHostname = getCanonicalUrl()?.hostname ?? null;
  const needsHostSurface = Boolean(canonicalHostname)
    && requestHostname !== canonicalHostname
    && !pathname.startsWith('/api/')
    && (pathname.startsWith(protectedPrefix)
      || pathname.startsWith(clientPortalPrefix)
      || pathname === '/auth/client-portal/signin'
      || surfaceForPath(pathname) !== null);
  const hostSurface: PortalDomainSurface | null = needsHostSurface
    ? await resolveHostSurface(requestHostname)
    : null;
  const origin = request.headers.get('origin');
  const corsAllowed = extensionCorsAllowlist(
    pathname,
    buildCorsAllowlist({
      canonicalOrigin: getCanonicalUrl()?.origin ?? null,
      requestOrigin,
      nodeEnv: process.env.NODE_ENV,
    }),
    process.env,
  );
  // MCP OAuth CORS split (F009): authorize is same-origin only, the token/revoke/resource endpoints
  // use a credential-free explicit policy, everything else keeps the platform-wide policy.
  const mcpAuthorize = isMcpAuthorizePath(pathname);
  const mcpBrowserClient = isMcpBrowserClientPath(pathname);
  const cors = (res: NextResponse, o: string | null): NextResponse => {
    if (mcpAuthorize) return res;
    if (mcpBrowserClient) return applyMcpBrowserClientCors(res);
    return applyCorsHeaders(res, o, corsAllowed);
  };
  const nextAction = request.headers.get('next-action');

  // Handle CORS preflight requests early
  if (request.method === 'OPTIONS') {
    // Token routes are same-origin only: no permissive CORS, not even on preflight.
    if (isPublicQuoteReviewPath(pathname) || isPublicAcceptancePath(pathname)) {
      return applyPublicQuoteReviewHeaders(new NextResponse(null, { status: 204 }));
    }
    if (mcpAuthorize) {
      // No Access-Control-Allow-* at all: the browser fails the preflight for any cross-origin caller.
      return new NextResponse(null, { status: 204 });
    }
    if (mcpBrowserClient) {
      return applyMcpBrowserClientPreflightHeaders(new NextResponse(null, { status: 204 }));
    }
    return corsPreflightResponse(origin, corsAllowed);
  }

  const principalApiRefusal = principalApiSurfaceResponse(request);
  if (principalApiRefusal) return cors(principalApiRefusal, origin);

  // Dev-only guard: prevent noisy stack traces from stale Server Action IDs after refactors/restarts.
  // If the browser is running an older bundle, it can keep POSTing an action id that no longer exists.
  if (process.env.NODE_ENV === 'development' && nextAction === '0091be379ebfc31238a6a78b24a504906087e8813c') {
    const errorResponse = NextResponse.json(
      { error: 'Stale Server Action request. Hard refresh the page (or close/reopen the tab) to load the latest bundle.' },
      { status: 409 }
    );
    return cors(errorResponse, origin);
  }

  // Surface gate: a custom host only serves the app(s) its surface allows (fails closed).
  const surfaceGateRedirect = getCustomDomainSurfaceGateRedirect({
    pathname,
    search: request.nextUrl.search,
    requestHostname,
    canonicalUrlEnv: getCanonicalUrl(),
    hostSurface,
    requestOrigin,
  });
  if (surfaceGateRedirect) {
    const gateResponse = NextResponse.redirect(surfaceGateRedirect);
    gateResponse.headers.set('x-pathname', surfaceGateRedirect.pathname);
    return cors(gateResponse, origin);
  }

  // Clone request headers so we can pass additional metadata downstream
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-pathname', pathname);
  const clientPortalThemeContext = getClientPortalThemeRequestContext(
    pathname,
    request.nextUrl.searchParams,
  );
  if (clientPortalThemeContext.isClientPortal) {
    requestHeaders.set('x-client-portal-theme-context', '1');
  }
  if (clientPortalThemeContext.portalDomain) {
    requestHeaders.set('x-client-portal-domain', clientPortalThemeContext.portalDomain);
  }
  if (clientPortalThemeContext.tenantSlug) {
    requestHeaders.set('x-client-portal-tenant-slug', clientPortalThemeContext.tenantSlug);
  }

  // Create a response that will be modified throughout the middleware chain
  let response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  // Edge middleware cannot query the database, but client-scoped identifiers
  // are incompatible with an internal user. Reject this contradictory token
  // immediately; the Node session gate performs the definitive DB comparison.
  if (
    !pathname.startsWith('/api/auth/')
    && hasContradictoryPortalIdentity(request.auth?.user)
  ) {
    console.warn('[middleware] rejecting contradictory internal/client session claims', {
      tenant: request.auth?.user?.tenant,
      userId: request.auth?.user?.id,
    });

    const invalidResponse = pathname.startsWith('/api/')
      ? NextResponse.json({ error: 'Invalid session identity' }, { status: 401 })
      : (() => {
          const loginUrl = request.nextUrl.clone();
          loginUrl.pathname = pathname.includes('/client-portal')
            ? '/auth/client-portal/signin'
            : '/auth/msp/signin';
          loginUrl.search = '';
          loginUrl.searchParams.set('error', 'SessionTypeMismatch');
          return NextResponse.redirect(loginUrl);
        })();

    const sessionCookieName = getSessionCookieName();
    const sessionCookies = request.cookies.getAll().filter(({ name }) =>
      name === sessionCookieName || name.startsWith(`${sessionCookieName}.`)
    );
    if (sessionCookies.length === 0) {
      invalidResponse.cookies.delete(sessionCookieName);
    } else {
      for (const { name } of sessionCookies) {
        invalidResponse.cookies.delete(name);
      }
    }

    return cors(invalidResponse, origin);
  }

  // Add pathname header for use in layouts (e.g., for branding injection)
  response.headers.set('x-pathname', pathname);

  // Apply i18n middleware first (unless path should skip it)
  if (!shouldSkipI18n(pathname)) {
    response = i18nMiddleware(request, response);
    // Ensure header persists after i18n adjustments
    response.headers.set('x-pathname', pathname);
  }

  if (isPublicQuoteReviewPath(pathname) || isPublicAcceptancePath(pathname)) {
    applyPublicQuoteReviewHeaders(response);
  }

  // Only handle API routes that need API key authentication
  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/auth/')) {
    const apiKey = request.headers.get('x-api-key');

    // Skip paths that don't need API authentication.
    // Any session-authenticated `/api/*` route must be added here or middleware will return
    // `401 Unauthorized: API key missing` before the route handler has a chance to run.
    // Log for debugging CORS issues
    if (process.env.NODE_ENV === 'development') {
      console.log('[CORS Middleware]', {
        pathname,
        origin,
        hasApiKey: !!apiKey,
        skipped: shouldSkipApiKeyAuth(pathname),
        method: request.method
      });
    }

    if (shouldSkipApiKeyAuth(pathname)) {
      // Token routes are same-origin only: no permissive CORS headers.
      return isPublicQuotePdfPath(pathname) || isPublicAcceptanceDecisionPath(pathname) ? response : cors(response, origin);
    }

    // For API routes that need authentication, check for API key presence only;
    // full validation happens in API route handlers (Node runtime)
    if (!apiKey) {
      const errorResponse = NextResponse.json(
        pathname.startsWith('/api/v1/')
          ? { error: { code: 'UNAUTHORIZED', message: 'API key required' } }
          : { error: 'Unauthorized: API key missing' },
        { status: 401 }
      );
      return cors(errorResponse, origin);
    }
  }

  // Skip auth pages to prevent redirect loops
  const isAuthPage = pathname.startsWith('/auth/');

  // Public Stripe Checkout return page verifies its opaque session context itself.
  if (isPublicQuotePagePath(pathname) || isPublicAcceptancePagePath(pathname)) {
    // Same-origin only: never the permissive CORS headers on a bearer-token page.
    return response;
  }
  // Public Stripe Checkout return page and the emailed /pay/<token> link verify
  // their opaque signed context themselves.
  if (isPublicPagePath(pathname)) {
    return cors(response, origin);
  }

  // Redirect vanity domains to canonical for client portal signin (before auth check)
  if (pathname === '/auth/client-portal/signin') {
    const canonicalUrlEnv = getCanonicalUrl();

    if (canonicalUrlEnv && requestHostname !== canonicalUrlEnv.hostname) {
      const redirectTarget = getVanityClientPortalInternalRedirectTarget({
        pathname,
        isAuthPage,
        requestHostname,
        canonicalUrlEnv,
        userType: request.auth?.user?.user_type,
        hostSurface,
        requestOrigin,
      });
      if (redirectTarget) {
        const redirectResponse = NextResponse.redirect(redirectTarget);
        redirectResponse.headers.set('x-pathname', redirectTarget.pathname);
        return redirectResponse;
      }

      const canonicalLogin = new URL('/auth/client-portal/signin', canonicalUrlEnv.origin);
      const hostHeader = requestHostHeader || requestHostname;

      // Preserve existing query params (like callbackUrl)
      request.nextUrl.searchParams.forEach((value, key) => {
        canonicalLogin.searchParams.set(key, value);
      });

      // Add portalDomain for branding
      canonicalLogin.searchParams.set('portalDomain', hostHeader);

      console.log('[middleware] signin vanity redirect', {
        requestHost: requestHostname,
        canonicalHost: canonicalUrlEnv.hostname,
        redirect: canonicalLogin.toString(),
      });

      const redirectResponse = NextResponse.redirect(canonicalLogin);
      redirectResponse.headers.set('x-pathname', canonicalLogin.pathname);
      return redirectResponse;
    }
  }

  // Test bypass: allow MSP routes without auth when explicitly enabled for E2E
  if (process.env.E2E_AUTH_BYPASS === 'true' && pathname.startsWith(protectedPrefix)) {
    // If a tenantId is provided via query param, stamp it into request headers
    const tenantId = request.nextUrl.searchParams.get('tenantId');
    if (tenantId) {
      response = NextResponse.next({
        request: {
          headers: new Headers({ ...Object.fromEntries(requestHeaders), 'x-tenant-id': tenantId }),
        },
      });
    }
    return cors(response, origin);
  }

  // Protect MSP app routes: validate user type
  if (pathname.startsWith(protectedPrefix)) {
    if (!request.auth) {
      // In dev, Edge auth can occasionally fail to hydrate the session during HMR/middleware rebuilds.
      // If the browser still has a session cookie, avoid redirecting to /auth/signin (which looks like "being logged out").
      // Let the Node runtime handle auth in the page/server actions instead.
      if (process.env.NODE_ENV === 'development') {
        const sessionCookieName = getSessionCookieName();
        const hasSessionCookie =
          Boolean(request.cookies.get(sessionCookieName)?.value);
        if (hasSessionCookie) {
          return cors(response, origin);
        }
      }

      // Next.js Server Actions are POST requests that expect an RSC payload. If we redirect here,
      // the client will follow the redirect and receive HTML, surfacing as:
      // "An unexpected response was received from the server."
      //
      // Instead, allow the request through and let the server action throw/handle auth (401).
      if (request.headers.has('next-action')) {
        return cors(response, origin);
      }

      const loginUrl = request.nextUrl.clone();
      // Sign in on the host the user is on (custom MSP/both host), not the canonical one.
      const loginOrigin = new URL(requestOrigin);
      loginUrl.protocol = loginOrigin.protocol;
      loginUrl.host = loginOrigin.host;
      loginUrl.pathname = '/auth/signin';
      const callbackUrl = request.nextUrl.pathname + (request.nextUrl.search || '');
      loginUrl.searchParams.set('callbackUrl', callbackUrl);
      const redirectResponse = NextResponse.redirect(loginUrl);
      redirectResponse.headers.set('x-pathname', loginUrl.pathname);
      return redirectResponse;
    } else if (!isInteractiveUserType(request.auth.user?.user_type)) {
      // A session whose type cannot hold a UI session goes to sign-in, never to the client portal.
      const signinUrl = request.nextUrl.clone();
      signinUrl.pathname = '/auth/msp/signin';
      signinUrl.search = '';
      signinUrl.searchParams.set('error', 'AccessDenied');
      const redirectResponse = NextResponse.redirect(signinUrl);
      redirectResponse.headers.set('x-pathname', signinUrl.pathname);
      return redirectResponse;
    } else if (request.auth.user?.user_type !== 'internal') {
      // Redirect authenticated client users to their dashboard instead of trapping them in a login loop
      // On a custom host that also serves the client portal (`both`) the client user
      // stays on that host; everywhere else they go to the canonical portal as before.
      const canonicalUrlEnv = getCanonicalUrl();
      const redirectTarget = canonicalUrlEnv && !(hostSurface === 'both')
        ? new URL('/client-portal/dashboard', canonicalUrlEnv.origin)
        : new URL('/client-portal/dashboard', requestOrigin);
      const redirectResponse = NextResponse.redirect(redirectTarget);
      redirectResponse.headers.set('x-pathname', redirectTarget.pathname);
      return redirectResponse;
    }
  }

  // Resolve legacy settings bookmarks/OAuth returns before rendering the MSP
  // shell. A streamed page redirect can race its client-side server actions and
  // leave the App Router in an inconsistent render. Preserve repeated query
  // values, but never redirect a POST carrying a server action.
  const legacySettingsTabs = request.nextUrl.searchParams.getAll('tab');
  if (request.method === 'GET' && pathname === '/msp/settings'
    && legacySettingsTabs.length === 1
    && MIGRATED_SETTINGS_TAB_IDS.has(legacySettingsTabs[0].toLowerCase())) {
    const target = request.nextUrl.clone();
    target.pathname = `/msp/settings/${legacySettingsTabs[0].toLowerCase()}`;
    target.searchParams.delete('tab');
    const redirectResponse = NextResponse.redirect(target);
    redirectResponse.headers.set('x-pathname', target.pathname);
    return cors(redirectResponse, origin);
  }

  // Protect Client Portal routes: validate user type (but not auth pages)
  if (pathname.startsWith(clientPortalPrefix) && !isAuthPage) {
    if (!request.auth) {
      // Same HMR-friendly behavior as /msp: avoid "logout-like" redirects when the session cookie exists.
      if (process.env.NODE_ENV === 'development') {
        const sessionCookieName = getSessionCookieName();
        const hasSessionCookie =
          Boolean(request.cookies.get(sessionCookieName)?.value);
        if (hasSessionCookie) {
          return cors(response, origin);
        }
      }

      const callbackUrlAbsolute = new URL(request.nextUrl.pathname + (request.nextUrl.search || ''), request.nextUrl);
      const canonicalUrlEnv = getCanonicalUrl();

      if (canonicalUrlEnv && requestHostname !== canonicalUrlEnv.hostname) {
        const canonicalLogin = new URL('/auth/client-portal/signin', canonicalUrlEnv.origin);
        const hostHeader = requestHostHeader || requestHostname;
        const protocol = request.nextUrl.protocol.replace(/:$/, '');
        const callbackUrl = `${protocol}://${hostHeader}${request.nextUrl.pathname}${request.nextUrl.search}`;
        canonicalLogin.searchParams.set('callbackUrl', callbackUrl);
        canonicalLogin.searchParams.set('portalDomain', hostHeader);
        console.log('[middleware] vanity redirect', {
          requestHost: requestHostname,
          callback: callbackUrl,
          redirect: canonicalLogin.toString(),
        });
        const redirectResponse = NextResponse.redirect(canonicalLogin);
        redirectResponse.headers.set('x-pathname', canonicalLogin.pathname);
        return redirectResponse;
      }

      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = '/auth/client-portal/signin';
      const existingCallback = request.nextUrl.searchParams.get('callbackUrl');
      if (existingCallback) {
        loginUrl.searchParams.set('callbackUrl', existingCallback);
      } else {
        loginUrl.searchParams.set('callbackUrl', callbackUrlAbsolute.pathname + callbackUrlAbsolute.search);
      }
      const redirectResponse = NextResponse.redirect(loginUrl);
      redirectResponse.headers.set('x-pathname', loginUrl.pathname);
      return redirectResponse;
    } else if (!isInteractiveUserType(request.auth.user?.user_type)) {
      // Non-interactive session: back to client-portal sign-in, never into the portal.
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = '/auth/client-portal/signin';
      loginUrl.search = '';
      loginUrl.searchParams.set('error', 'AccessDenied');
      const redirectResponse = NextResponse.redirect(loginUrl);
      redirectResponse.headers.set('x-pathname', loginUrl.pathname);
      return redirectResponse;
    } else if (!isClientUserType(request.auth.user?.user_type)) {
      const redirectTarget = getVanityClientPortalInternalRedirectTarget({
        pathname,
        isAuthPage,
        requestHostname,
        canonicalUrlEnv: getCanonicalUrl(),
        userType: request.auth.user?.user_type,
        hostSurface,
        requestOrigin,
      });
      if (redirectTarget) {
        const redirectResponse = NextResponse.redirect(redirectTarget);
        redirectResponse.headers.set('x-pathname', redirectTarget.pathname);
        return redirectResponse;
      }

      // Prevent non-client users (internal) from accessing client portal
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = '/auth/client-portal/signin';
      loginUrl.searchParams.set('error', 'AccessDenied');
      const redirectResponse = NextResponse.redirect(loginUrl);
      redirectResponse.headers.set('x-pathname', loginUrl.pathname);
      return redirectResponse;
    }
  }

  // Return the response with CORS headers and any i18n modifications
  return cors(response, origin);
});

export default _middleware;
export { _middleware as middleware };

export const config = {
  matcher: [
    '/api/:path*',
    '/msp/:path*',
    '/client-portal/:path*',
    '/((?!_next/static|_next/image|favicon.ico|public/).*)',
  ]
};
