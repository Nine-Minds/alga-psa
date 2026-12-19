# Scratchpad — public-quote-brand-colors

## Discoveries (2026-12-05)
- Root layout (`server/src/app/layout.tsx` ~L160) injects branding CSS only for client-portal requests; `/quote/[token]` misses it.
- `page.tsx` already fetches `getTenantBrandingByTenantId(tenant)` and uses only name + logo.
- `scopeBrandingToEdition` recomputes `computedStyles` for CE (drops `portalFollowsTheme`, wide logos, favicon).
- `generateBrandingStyles(branding, { surface })` returns '' for `msp` surface or `portalFollowsTheme`.
