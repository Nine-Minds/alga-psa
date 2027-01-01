# PRD — Authenticate inbound email senders and public webhook ingress, and stop persisting webhook secrets

- Slug: `2026-11-12-security-inbound-ingress-authenticity-and-webhook-secrets`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`. Use existing shared components and helpers (TokenBucketRateLimiter, tenantDb, existing sender-auth helpers); do not add near-duplicates.
- Source findings: `source-findings.md` (verbatim, lossless; do not edit). `features.json` has one feature per finding plus shared-infrastructure features.

## Summary

Fourteen security findings from twelve follow-up cards share one failure shape: Alga trusts data that an unauthenticated party controls, at the point where an external system calls us. Four variants occur:

1. Client-controlled headers treated as network or sender identity: leftmost `X-Forwarded-For`, wire `Authentication-Results`, wire `ARC-Authentication-Results`, duplicate provider headers, `X-MS-Exchange-Organization-AuthAs`.
2. Authentication that fails open or is checked after fan-out: the NinjaOne webhook skips auth when its secret cannot be parsed, and the legacy Stripe webhook resolves every tenant's secret before authenticating.
3. Public endpoints that buffer unbounded bodies and do unbounded database work before authentication.
4. Reusable secrets (path tokens, HMAC signatures) written to delivery history that read-only users can list.

This plan introduces a small set of shared mechanisms and applies them to every finding, so the class of problem is closed rather than each endpoint patched separately.

## Problem

- Inbound email: an unauthenticated sender can forge `Authentication-Results`, `ARC-Authentication-Results`, or a duplicate `Authentication-Results` (Gmail and Graph adapters keep the last duplicate) and be recorded as a tenant contact or an internal user. The thread-header fallback admits spoofed watchers/one-off recipients and internal users without current ticket permission. Exchange `AuthAs: Internal` is accepted as identity proof on its own.
- Public webhooks: the leftmost `X-Forwarded-For` hop (attacker-controlled under the documented proxy model) is used as the sole credential for IP-allowlist webhooks, as the rate-limit key for the Microsoft email webhook, and as the audit IP stamped on signed quotes. The Microsoft and legacy Stripe webhooks do unbounded parsing and per-tenant secret or database work before authentication.
- NinjaOne: `rmm_integrations.settings` is JSONB (already an object); the handler calls `JSON.parse` on it, falls back to `{}`, loses the secret, and the route authenticates only `if (webhookSecret)`. Result: unauthenticated forged device and alert events for any mapped organization.
- Delivery history: the configured path-token query parameter and the HMAC signature header are persisted and returned to anyone with `inbound_webhook:read`, who can then replay or forge authenticated webhook calls.

## Goals

- Every inbound trust decision uses evidence produced by a trusted component, never a header the sender can set.
- Every public webhook endpoint in scope authenticates cheaply and before fan-out, with bounded body size, bounded work and a rate limit keyed by a trustworthy client address.
- Authentication fails closed: absent, malformed or unrecoverable secret material never means "no authentication".
- No reusable credential is persisted in or returned from delivery history; existing rows are scrubbed.
- Each finding is confirmed against current `main`, then fixed with a regression test that fails without the fix, or closed with recorded evidence that it is not real.

## Non-goals

- Migrating every other leftmost-`X-Forwarded-For` call site in the repo (SSO discover/resolve, mobile auth, share links, appointment requests, licence-count, forced 2FA enrollment, platform report audit, ext-bundles, `v1/auth/verify`). They are marked with `// LEVERAGE: pattern trusted-client-ip` (F040) and left for a follow-up that adopts the shared resolver.
- Building a full cryptographic ARC chain validator. The plan removes reliance on wire ARC; full chain validation remains an optional alternative only if a product need for forwarded-list recovery demands it (see Open Questions).
- Changing the per-tenant Stripe route, Stripe event handling, or Microsoft subscription semantics beyond the ingress hardening described here.
- Production-readiness extras (metrics, dashboards, feature flags) not required by a finding.

## Users and Primary Flows

- MSP technicians and client contacts who reply by email: legitimate replies, including mailing-list and Google-Group rewritten mail, still attach to the right ticket with the right author.
- Tenant admins with `inbound_webhook:read` only: can inspect delivery outcomes without being able to recover credentials.
- External systems (Microsoft Graph, Stripe, NinjaOne, customer webhook senders): continue to deliver successfully when correctly authenticated; invalid or oversized requests are rejected cheaply.
- Operators: perform one-time credential rotation and NinjaOne re-registration for affected integrations.

## Shared mechanisms

### Shared mechanism 1: typed sender-authentication evidence

Replace "read `Authentication-Results` from `emailData.headers`" with a typed `InboundSenderAuthEvidence` carried alongside (not inside) the generic header record:

- Shape: provider, ordered list of assertions each with `authservId` and parsed per-mechanism results, derived aligned results for From, attestation source (`gmail-mx`, `graph-receiver`, `imap-trusted-authserv`, `none`).
- Populated only by trusted provider adapters:
  - Gmail: preserve the ordered header list (no overwrite of duplicates); accept only the first `Authentication-Results` and only if its authserv-id is `mx.google.com`.
  - Microsoft Graph: same ordered-preservation fix; accept only the receiver-stamped result; internal attribution additionally needs Microsoft-specific attestation (mechanism 1b).
  - Generic IMAP / raw MIME: evidence is produced only when a trusted receiving authserv-id is explicitly configured for the provider; otherwise evidence is `none` and contact/internal attribution fail closed.
- `processInboundEmailInApp`, the co-managed admission call (`internalAttributionTrusted`, `contactAttributionTrusted`) and `computeListRewriteSender` consume evidence only. Wire `ARC-Authentication-Results` is never evidence. The reserved `x-resolved-*` and `x-list-*` stripping stays so a sender cannot pre-set processor metadata.
- 1b, Microsoft internal attestation: `AuthAs: Internal` alone is not identity proof. Accept it for internal attribution only when the authenticated principal corresponds to From, the authentication mechanism is mailbox/SMTP-authenticated rather than a connector, and no contradictory authentication result exists; otherwise the internal identity stays unresolved (existing quarantine and `SECURITY_EVENT` logging).
- A verified list rewrite continues to grant contact attribution only, never an internal identity.

### Shared mechanism 2: public ingress guard

One reusable guard for unauthenticated endpoints: (a) rate limit through the existing `TokenBucketRateLimiter`, keyed by the trusted client address; (b) bounded body reader that enforces declared `Content-Length` and a streamed actual-byte cap before buffering, returning 413; (c) a hook for cheap shape validation and count caps before any database work. Modeled on the existing SCIM handler cap pattern. Applied to the Microsoft email webhook, the legacy Stripe webhook and the inbound webhook processor.

### Shared mechanism 3: delivery credential scrubber

One config-aware helper used by `createInboundDelivery` call sites (verified, rejected-auth, unknown-webhook, replay and test-send), driven by the resolved webhook `auth_type`/`auth_config`: strips the configured path-token query parameter from the path and the configured HMAC signature header (plus the existing static sensitive list) from headers. The same helper runs on the read side in `mapInboundDelivery` and the REST delivery routes (defense in depth for legacy rows). A tenant-scoped, idempotent, Citus-safe migration scrubs existing rows; path-token credentials that may have been exposed are rotated by a tenant-scoped, idempotent rotation routine (F041) that immediately invalidates the old token; this is implemented, not left as a runbook-only step. The runbook only documents when the operator runs it. Replay does not re-authenticate (it dispatches stored body), so scrubbed headers/path do not break it; verify no handler mapping depends on the removed values.

### Shared mechanism 4: trusted client IP

One resolver in a package importable by server, `packages/integrations`, `packages/billing` and ee: rightmost non-empty `X-Forwarded-For` hop under the documented proxy contract, validated as an IP, never falling back to `X-Real-IP`, `CF-Connecting-IP` or leftmost entries. `getClientIp` in `server/src/lib/marketing/publicEndpoints.ts` and the SCIM `getSourceAddress` delegate to it. Used for the inbound webhook source IP, the Microsoft webhook limiter, the quote decision audit IP and its limiter.

### Shared mechanism 5: fail-closed webhook secret normalization

One helper normalizes a settings value that may be an object, a JSON string, null or malformed, and returns a nonempty string secret or null. The NinjaOne lookup and route both use it. The route rejects before any processing when the secret is null; it then requires the custom header or a valid HMAC over the raw body.

### Shared mechanism 6: single admission boundary

Reply-token and thread-header matches pass through one sender-admission function before any ticket mutation (comment, reopen, attachments, watcher upsert). It requires trusted sender attribution for contacts, watchers and one-off recipients, resolves the current active identity, and requires live ticket read and update authorization for internal users using the same tenant/co-managed authorizers as cm2 admission. Refusals return a typed quarantine and a `SECURITY_EVENT` log.

## Per-area fix approach

### Area A: Stripe legacy webhook (F001, F021, F022, F043)

Take tenant enumeration and secret lookup off the request path. Keep legacy deliveries working during migration with a bounded, versioned keyring of tenant endpoint secrets, refreshed single-flight when payment configuration or secrets change. Body-size cap and rate limit run before any signature work. Invalid signatures cause zero per-tenant secret-backend calls. Retiring the legacy route is a required deliverable, not optional (F043): the keyring is transitional only, a retirement switch makes the route return 410 with zero secret or database work, and a readiness check lists tenants whose endpoint has not yet migrated (the code already schedules endpoint migration on verified deliveries). The keyring is removed together with the route once the readiness check is empty.

### Area B: Inbound webhook delivery history (F002, F008, F016, F023-F026, F041)

Scrubber at write time and read time, migration of existing rows, and an implemented path-token rotation routine (F041) with an operator runbook entry for running it. Redaction replaces rather than silently drops values so the delivery record remains understandable.

### Area C: Inbound email sender authenticity (F003, F004, F005, F012, F013, F027-F035, F044-F047)

Introduce typed evidence, fix the Gmail and Graph duplicate-header collapse (including the two sibling Gmail adapter copies), make generic IMAP fail closed, rebuild list-rewrite on evidence, add Microsoft attestation, and unify admission so thread-header matches cannot admit weaker senders than cm2 tokens.

### Area D: Public webhook ingress (F006, F007, F015, F017-F020, F039, F042)

Shared trusted-IP resolver and ingress guard applied to the Microsoft email webhook (bounded body, payload shape, notification cap; empty, non-JSON and non-object bodies are rejected with 4xx rather than acknowledged, F042), the inbound IP-allowlist source address, and the quote decision route (audit IP plus limiter).

### Area E: NinjaOne webhook authentication (F009-F011, F014, F036-F038)

Normalize settings, fail closed, authenticate before any publication or mutation, preserve valid custom-header and HMAC flows and the unmapped/tier-denied/suspended behavior, remediate affected integrations (secret backfill/rotate and webhook re-registration), and stop mapped-versus-unmapped responses from enabling organization enumeration.

## UX / UI Notes

No new UI. Delivery history shows redacted placeholders for removed credentials. If a Settings screen documents path-token or IP-allowlist behavior, update its help text accordingly, using existing components and i18n keys.

## Data / API / Integrations

- `inbound_webhook_deliveries` records whether the request credentials were scrubbed. New and migrated rows use this marker so the read paths can retain safe query diagnostics and apply conservative redaction to legacy rows.
- `rmm_integrations.settings` (JSONB): read-only normalization; remediation step may update `webhookSecret`.
- Email data model gains the typed evidence field; adapters and `processInboundEmailInApp` change together.
- Optional provider configuration for a trusted IMAP receiving authserv-id.

## Security / Permissions

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading current code on `main` (cited line numbers drift), then either fixes it with a regression test that fails without the fix, or records why it is not real with file:line evidence. Never close a finding because it looks fixed without re-confirming; features marked `verifyFirst` had partial mitigation on `main` or are extra-finding classes and need explicit evidence. Tests must be behavioral (authorization denied, bounded resource use, secret not leaked), not source-string assertions.

## Risks

- Legitimate mailing-list/Google-Group mail currently recovered via ARC or `Authentication-Results` may stop resolving until evidence is wired for that provider; verify with representative fixtures and keep the contact-attribution-only outcome.
- Generic IMAP mailboxes without a configured trusted authserv-id will lose contact/internal attribution (fail closed). Decide and document the operator step to establish a trusted authserv-id; unattributed mail must quarantine visibly, not disappear.
- Switching to the rightmost hop is only correct if exactly one trusted proxy appends the hop. A deployment with additional proxies in front would see the proxy address. Document the contract and keep the resolver in one place so it can gain a configurable trusted-hop count.
- Stricter webhook auth for NinjaOne can reject real events from integrations whose secret was lost; remediation (rotate and re-register) must ship with or before enforcement.
- Redacted request paths/headers change what replay and test-send store; confirm replay does not depend on the removed values.
- Existing tests encode the vulnerable behavior (leftmost IP, `?token=` stored in path); update them deliberately.

## Rollout / Migration

Follow the proxy, mailbox, credential replacement, and retirement procedures in [Inbound ingress rollout](OPERATIONS.md).

1. Ship the shared resolver, ingress guard and scrubber with tests.
2. Run the delivery scrub migration, then run the path-token rotation routine (F041) so exposed tokens are invalidated; publish an operator note telling webhook owners to pick up the new tokens.
3. Ship NinjaOne remediation before or together with fail-closed enforcement.
4. Ship typed evidence with adapters; confirm IMAP trusted-authserv behavior before enabling fail-closed in hosted environments.
5. Retire the legacy Stripe route (F043): run the readiness check, then enable the retirement switch (410) and remove the keyring and route once no tenant remains on the legacy endpoint. Until then the route is fenced by the body cap, rate limit and keyring.

## Open Questions

- Do any IMAP-connected tenants rely on wire `Authentication-Results` today, and how is a trusted receiving authserv-id configured (provider config field versus environment)?
- Is cryptographic ARC validation worth building, or is dropping ARC for list-rewrite recovery acceptable if the receiver-validated verdict already covers the rewritten message?
- Proxy contract: is exactly one trusted hop guaranteed in every hosted and appliance deployment?
- How long is the transition window before the legacy Stripe route is retired? Retirement itself is decided (F043); only the date, driven by the readiness check, is open.

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is either implemented with a regression test that fails without the change, or closed with recorded evidence that the finding is not real on current `main`.
- A forged leftmost `X-Forwarded-For`, forged `Authentication-Results`/ARC, duplicate Gmail/Graph header, or `AuthAs: Internal` without attestation cannot cause IP-allowlist acceptance, contact/internal attribution, or rate-limit bypass.
- Microsoft email webhook and legacy Stripe webhook reject oversized or malformed requests before database or secret-backend work; an invalid Stripe signature triggers no per-tenant secret lookup.
- NinjaOne webhook with JSONB-object or JSON-string settings authenticates correctly and fails closed on missing/invalid secret; zero processing side effects without authentication.
- No delivery list/detail response or stored row contains a path-token value or HMAC signature header; existing rows scrubbed; rotation runbook documented.
- Thread-header and reply-token admission share one boundary with live authorization for internal users and trusted attribution for watchers/one-off recipients.
- DB-backed integration tests cover delivery persistence/scrub, the scrub migration, path-token rotation, thread-header admission, and NinjaOne remediation.
- Exposed path-token credentials are rotated (old token rejected) by F041; the legacy Stripe route is retired or provably fenced behind the retirement switch (F043); empty or malformed Microsoft webhook bodies return 4xx (F042).
- Thread-header admission is pinned for contacts, watchers, one-off recipients and internal users (F013, F035, F044); wire ARC/Authentication-Results never reach the downstream header bag (F045); Gmail evidence rules hold for every live adapter copy and for a non-mx.google.com first header (F046); a configured trusted IMAP authserv-id yields trusted evidence (F047).

## Source cards

| Card id | Original title | Original PR / origin |
| --- | --- | --- |
| `dd1879d9-3bf5-503d-9efb-0909fce9f4c1` | Security: dos in handlePaymentsWebhookDelivery | https://github.com/Nine-Minds/alga-psa/pull/4241 |
| `ca1005e6-251f-5ca0-99bf-6793efd5b6d5` | Security: secrets in createInboundDelivery | https://github.com/Nine-Minds/alga-psa/pull/4191 |
| `c2e06c68-8745-591d-8cee-51bb707dd7ea` | Security: authz in computeListRewriteSender | https://github.com/Nine-Minds/alga-psa/pull/3710 |
| `3c6ce5b2-5081-5f4f-9835-309ea8711a5f` | Security: authz in isMicrosoftIntraOrgSender | https://github.com/Nine-Minds/alga-psa/pull/4216 |
| `d7c7ebaa-23b7-515b-a2ba-a1ca5c4dd62f` | Security: authz in getMessageDetails | https://github.com/Nine-Minds/alga-psa/pull/4216 |
| `fd05b08a-749b-5dfe-a5f9-2c5c6c1852a8` | Security: dos in handleMicrosoftWebhookPost | https://github.com/Nine-Minds/alga-psa/pull/4218 |
| `36a51eeb-87f1-51de-8508-76174fee3d5d` | Security: 2 findings in requestProcessor.ts | https://github.com/Nine-Minds/alga-psa/pull/4215 |
| `a95475ad-fbb5-4393-92e5-04aa8b2297da` | Security: NinjaOne webhook authentication bypass from JSONB settings parsing | Direct report (no PR); confirmed against `main` at d6ddb9e6d9 |
| `8327bdd5-b37c-5fa2-b9f1-a60380f921c1` | Security: 2 findings in processInboundEmailInApp.ts | https://github.com/Nine-Minds/alga-psa/pull/4144 |
| `5489e21a-1fe9-5621-8578-c27d8b1d0400` | Security: authz in findIntegrationForWebhook | https://github.com/Nine-Minds/alga-psa/pull/4170 |
| `207cc019-ee1a-57ae-a354-c77ba0fb4af5` | Security: other in clientIp | https://github.com/Nine-Minds/alga-psa/pull/4072 |
| `de480932-0b3f-5b80-aeb6-146efac4af22` | Security: secrets in mapInboundDelivery | https://github.com/Nine-Minds/alga-psa/pull/4242 |
