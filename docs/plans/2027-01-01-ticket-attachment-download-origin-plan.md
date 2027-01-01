# Ticket attachment downloads behind a reverse proxy

For alga-2027-0003970, restore the signed-out email verification flow on the Alga address and the tenant’s own domain. Keep signed-in downloads and link generation unchanged.

## Confirmed cause

In `server/src/app/api/ticket-comment-attachments/download/route.ts:89–90`, POST compares the browser’s public `Origin` with `request.nextUrl.origin`. Behind the Seattle proxy, Next.js sees an internal origin. The shared guard returns 403 before parsing either the `send` or `verify` form. Signed-in GET bypasses this guard.

An empty, non-form POST through the Seattle proxy returned 403 with the public origin. With `http://localhost:3001` as the origin, the same request reached form parsing and logged the expected content-type error. This isolates the failed comparison. Full reproduction with an emailed link and a live production check remain for implementation and review.

## POST validation

1. Require a single, well-formed HTTP(S) origin. Reject missing, empty, opaque (`null`), malformed or multiple values. Compare the origin’s host and effective port with the public request authority from `resolveRequestHost` in `server/src/lib/deployment/requestHost.ts:19`, using `resolveDeploymentCapabilities()`. Reject mismatches even when both sites belong to the same tenant.
2. Honor forwarded host only when the deployment enables trust and the ingress overwrites client-supplied values. Seattle preserves supplied headers, so use the original Host there. Neither Host nor forwarded headers alone establish an allowed origin. Derive the public scheme from configuration or domain registration. Ignore forwarded protocol for this decision.
3. Parse the form and verify the signed link before any tenant lookup. Accept the exact configured Alga origin from `NEXTAUTH_URL`, falling back to `NEXT_PUBLIC_APP_URL` when unset. Otherwise use `resolveActivePortalDomain` in `packages/auth/src/lib/portalDomainTenant.ts:43` and require an active record owned by `claims.tenant`. Support MSP, client portal and combined domains. Compare the full origin against HTTPS on the exact registered host and port. The resolver can strip ports, so a successful lookup alone is insufficient.
4. Return the existing generic 403 on any failed check, including an unavailable domain lookup. Complete validation before audience checks, email issuance or redemption. At `route.ts:146`, derive the verification cookie’s Secure flag from the validated public scheme. Preserve its existing scope, lifetime, HttpOnly and SameSite settings.

## Address privacy

Preserve `route.ts:98–147`. For an entered address, both recipients and nonrecipients receive the same status, code form and browser nonce cookie. Only the echoed address differs. Keep delivery deferred and limited to authorized recipients. A blank address selects the token recipient and returns 403 if that recipient no longer has access.

## Verification

Before changing the route, reproduce the failure with a real emailed link through a proxy whose backend origin differs from its public origin. Extend `server/src/test/integration/ticketCommentAttachmentsIntegration.test.ts` with distinct public and internal origins. Cover both POST actions and run the browser flow on the Alga origin and an active tenant domain.

- Open a large attachment link signed out, request a code, confirm delivery in the test mailbox and redeem in the same browser. Compare the entire file byte for byte with the original. Check Secure on public HTTPS even when the backend uses HTTP. Repeat the download with an authorized signed-in GET.
- Expect generic 403 and no delivery or download for cross-site requests, missing or invalid origins, wrong schemes or ports, inactive domains and another tenant’s domain. Verify spoofed forwarded host or protocol cannot change a refusal into acceptance. Cover both preserved Host and a trusted proxy that replaces forwarded host.
- Refuse wrong and expired codes while the link remains valid. Retain browser binding, replay and access-revocation checks.
- With the same browser nonce, compare recipient and nonrecipient status, HTML after removing the echoed address, and Set-Cookie. Confirm only the recipient receives mail and the other submission leaves the first code usable.

## Merge coordination

Open PR #5099 changes outbound link generation and the same integration test file. It leaves the download route untouched. Keep the changes separate. Whichever PR lands second must merge current main, preserve both sets of tests and rerun the attachment suite.
