# PRD — Public quote page uses the tenant's portal brand colors

- Slug: `public-quote-brand-colors`
- Date: `2026-12-05`
- Status: Draft

## Summary

The no-login quote review page (`/quote/[token]`) shows the tenant's portal
logo and name but keeps Alga's default purple for its Accept button, Download
PDF link, focus rings and other primary-token elements. Apply the tenant's
client-portal brand colors there, the same way the client portal does.

## Problem

`server/src/app/layout.tsx` injects branding CSS (`computedStyles` or
`generateBrandingStyles(branding)`) only when the request is a client-portal
request (path contains `/client-portal`, or the
`x-client-portal-theme-context` header). `/quote/[token]` is neither, and the
tenant is only known after the token resolves, so the root layout cannot do
it. `server/src/app/quote/[token]/page.tsx` already loads the tenant's
branding with `getTenantBrandingByTenantId(tenant)` but passes only
`clientName` and `logoUrl` to `PublicQuoteReview`.

Tenants already set primary and secondary colors under client portal
branding settings; there is no new setting to add.

## Goals

- On a resolved quote link, the page's primary and secondary tokens use the
  tenant's portal brand colors, in light and dark mode, exactly as on the
  client portal.
- With no branding colors set (or `portalFollowsTheme`), the page is
  unchanged.

## Non-goals

- New branding settings or a quote-specific color.
- Branding the PDF (the quote document template controls that).
- Branding outcome pages for links that do not resolve to a tenant
  (not found); a revoked or superseded link has no tenant to brand with.

## Users and Primary Flows

1. MSP sets a portal primary color. Client opens a quote email link. The
   Accept button, Download PDF link and focus states use that color.
2. After deciding, the outcome view keeps the same colors.

## UX / UI Notes

Reuse the client portal's generated CSS variables so every component that
reads the primary/secondary tokens follows, with no per-component overrides.

## Requirements

### Functional Requirements

- FR1: When the token resolves, `/quote/[token]` renders the tenant's
  branding CSS: `branding.computedStyles` when present, otherwise
  `generateBrandingStyles(branding)`, after `scopeBrandingToEdition` for the
  running edition.
- FR2: The CSS is produced only from sanitized branding
  (`sanitizePortalBranding` / the stored validated colors); no raw tenant
  string reaches a `<style>` element.
- FR3: The decided/outcome view (`PublicQuoteOutcomeView.tsx`) applies the
  same CSS when it has a resolved tenant.
- FR4: No branding colors, or `portalFollowsTheme`, renders the default theme
  unchanged.
- FR5: The page keeps its constraints: no portal chrome, no session-bound
  providers, `no-referrer`, not indexed.

### Non-functional Requirements

- No extra round trip: the branding row is already fetched in parallel with
  the page's resources.

## Data / API / Integrations

None new. Pieces: `packages/tenancy/src/lib/generateBrandingStyles.ts`,
`packages/tenancy/src/lib/sanitizePortalBranding.ts`,
`packages/tenancy/src/components/providers/BrandingProvider.tsx` (client-side
pattern), `server/src/app/quote/[token]/page.tsx`, `layout.tsx`,
`PublicQuoteOutcomeView.tsx`,
`packages/client-portal/src/components/billing/PublicQuoteReview.tsx`.

## Security / Permissions

Public, token-authenticated page. Only validated color values become CSS.

## Rollout / Migration

None.

## Open Questions

- None blocking. If the link is opened on the tenant's vanity portal domain,
  confirm the root layout does not also inject branding twice.

## Acceptance Criteria (Definition of Done)

- With a tenant primary color set, the Accept button and Download PDF link on
  `/quote/[token]` render in that color; without one they render as today.
- Tests in `tests.json` pass.
