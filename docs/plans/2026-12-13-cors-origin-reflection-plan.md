# Design — credentialed CORS origin reflection (0b6fdd68)

## Problem
`server/src/middleware.ts:33-53` — `applyCorsHeaders` copies any request `Origin` into
`Access-Control-Allow-Origin` and always sets `Access-Control-Allow-Credentials: true`;
`corsPreflightResponse` does the same for arbitrary origins with all state-changing
methods. Applied globally to the final middleware response (l.861) and to every early
return. Teams deployments deliberately use `SameSite=None; Secure` session cookies, so a
malicious origin can make credentialed cross-origin calls with the user's session.

## Change
1. Compute an allowlist once per isolate:
   - the canonical app origin (`getCanonicalUrl()`),
   - every origin in `resolveDeploymentCapabilities()` app URLs,
   - the request host when it is a verified portal/vanity domain
     (`resolveHostSurface(requestHostname)` non-null) — accept
     `${proto}://${requestHostname}` from `resolveRequestOrigin`,
   - explicit localhost/dev origins only when `NODE_ENV !== 'production'`.
2. `applyCorsHeaders(response, origin, allowed)`:
   - if `origin` and `origin ∈ allowed`: set `Access-Control-Allow-Origin: <origin>`,
     `Access-Control-Allow-Credentials: true`.
   - else: set NEITHER header (never `*` with credentials; `*` is only permitted without
     credentials and is not needed here).
   - always set `Vary: Origin`.
3. `corsPreflightResponse(origin, allowed)`: for a disallowed origin return 204 with no
   CORS headers (browser fails closed); for an allowed origin set ACAO/credentials and
   narrow `Access-Control-Allow-Methods` to the methods the API actually serves
   (GET/POST) and echo only requested, supported headers.
4. Thread the allowlist through the call sites (all `applyCorsHeaders(...)`/preflight
   returns). Token routes keep the existing same-origin-only branch.

## Tests
- allowed (canonical) origin → echoed ACAO + credentials.
- arbitrary `https://evil.example` → no ACAO, no credentials; preflight → no ACAO.
- portal-domain request host → allowed.
- server action POST from a foreign origin still carries no ACAO.

## Non-goals
Do not change cookie SameSite policy, add new env vars, or alter non-CORS middleware
behavior. `isPublicQuoteReviewPath` remains same-origin only.
