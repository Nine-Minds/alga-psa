import { getConnection } from '@alga-psa/db';
import {
  QuoteAccessLinks,
  fingerprintPublicQuoteView,
  getCurrentQuoteAgreement,
  loadPublicQuoteContent,
  loadPublicQuoteImages,
  recordQuoteViewedViaEmailLink,
  resolveQuoteRecipientLocale,
} from '@alga-psa/billing/services';
import { PublicQuoteReview } from '@alga-psa/client-portal/components';
import { generateBrandingStyles } from '@alga-psa/tenancy';
import { getTenantBrandingByTenantId } from '@alga-psa/tenancy/actions/tenant-actions/getTenantBrandingByDomain';
import {
  loadPublicQuoteResources,
  mapResolveFailureToOutcome,
  sameOriginLogoUrl,
} from '../../../lib/quote/publicQuoteOutcome';
import { resolvePublicQuoteRequest } from '../../../lib/quote/publicQuoteRequest';
import PublicQuoteOutcomeView from './PublicQuoteOutcomeView';

// Token-bearing, tenant-resolved-at-request-time page: never cache.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

// robots / referrer metadata live in layout.tsx (generateMetadata, localised title).

// Token resolution is cached per request (see publicQuoteRequest): the root
// layout's <html lang> and this page share one resolve.

export default async function PublicQuotePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const request = await resolvePublicQuoteRequest(token);

  if (request.reader === null) {
    return <PublicQuoteOutcomeView outcome={mapResolveFailureToOutcome(request.resolved.status)} />;
  }

  const { resolved, reader } = request;

  const { tenant, link, recipient } = resolved;
  const knex = await getConnection(tenant);

  // Allow-listed projection: nothing MSP-only can reach the client bundle.
  // Branding is sanitized and edition-scoped by the action; it is fetched here
  // so every tenant-resolved branch can paint the portal tokens.
  const [content, branding] = await Promise.all([
    loadPublicQuoteContent(knex, tenant, resolved.quote.quote_id),
    getTenantBrandingByTenantId(tenant).catch(() => null),
  ]);

  // Mirrors server/src/lib/auth/portalBranding.tsx.
  const brandingStyles = branding?.computedStyles || generateBrandingStyles(branding);
  const brandingStyle = brandingStyles ? (
    <style
      id="server-tenant-branding-styles"
      dangerouslySetInnerHTML={{ __html: brandingStyles }}
    />
  ) : null;

  if (!content) {
    return (
      <>
        {brandingStyle}
        <PublicQuoteOutcomeView outcome="unknown" />
      </>
    );
  }
  const { view } = content;
  const decided = view.quote.status !== 'sent';

  // View telemetry: ok only, debounced per (link, minute). Never blocks the page.
  try {
    await recordQuoteViewedViaEmailLink(knex, tenant, {
      quoteId: resolved.quote.quote_id,
      linkId: link.link_id,
      recipientEmail: recipient.email,
    });
  } catch {
    console.error('[public-quote] failed to record quote view');
  }

  const { locale } = reader;
  const [resources, images] = await Promise.all([
    loadPublicQuoteResources(locale),
    loadPublicQuoteImages(knex, tenant, content),
  ]);

  const status = resolved.quote.status;
  const decidedNotice = decided
    ? status === 'rejected'
      ? 'declined'
      : status === 'converted'
        ? 'converted'
        : 'accepted'
    : null;

  return (
    <>
      {brandingStyle}
      <PublicQuoteReview
        quote={view.quote}
        items={view.items}
        locations={view.locations}
        images={images}
        locale={locale}
        resources={resources}
        branding={{
          name: branding?.clientName?.trim() || null,
          logoUrl: sameOriginLogoUrl(branding?.logoUrl),
        }}
        pdfHref={`/api/quote/${token}/pdf`}
        decidedNotice={decidedNotice}
        token={token}
        quoteFingerprint={fingerprintPublicQuoteView(view, content.imageFiles)}
        agreement={getCurrentQuoteAgreement()}
      />
    </>
  );
}
