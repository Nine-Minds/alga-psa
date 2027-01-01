# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `dd1879d9-3bf5-503d-9efb-0909fce9f4c1`: Security: dos in handlePaymentsWebhookDelivery

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4241** · merge `0184722cd677` · review card `359be847-a707-5c35-8b7e-0c46fd346e32`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · critical — `packages/integrations/src/webhooks/stripe/payments.ts:172-172` (`handlePaymentsWebhookDelivery`)
   - Check: Unauthenticated legacy webhook requests fan out to every tenant secret
   - Fingerprint: `packages/integrations/src/webhooks/stripe/payments.ts#handlePaymentsWebhookDelivery`

   **Evidence**
   The merged PR introduced this amplification. `/api/webhooks/stripe` and its descendants bypass API-key authentication (`server/src/middleware.ts:211,280-299`). Every legacy request carrying any `stripe-signature` reaches `handlePaymentsWebhookDelivery`, enumerates all enabled Stripe tenants, and resolves their secrets before authenticating the request (`packages/integrations/src/webhooks/stripe/payments.ts:164-189`; `paymentsTenants.ts:17-23`). `resolveSignatureCandidates` performs an unconstrained `Promise.all` secret lookup for every enabled tenant (`paymentsSignature.ts:104-118`); hosted Vault performs a network read for each lookup (`packages/core/src/lib/secrets/VaultSecretProvider.ts:73-80,126-133`). An invalid signature then causes a separate Stripe HMAC verification over the body for every candidate (`paymentsSignature.ts:129-153`). Consequently, an unauthenticated attacker can repeatedly send small invalid requests and amplify each into O(number of tenants) database/Vault/cryptographic work, exhausting the secret backend or application workers and preventing legitimate payment webhooks from being verified. The PR plan called for a bounded, memoized candidate set, but the merged implementation has neither. Risk check returned no accepted or same-file risks.

   **Suggested fix**
   Remove tenant-secret discovery from the request path. Retire the legacy route after migration; during the transition, maintain a bounded, versioned, single-flight cached keyring refreshed when payment configuration or secrets change, and enforce a strict request-body limit and rate limit on the legacy endpoint. Invalid requests must not trigger per-tenant secret-backend calls.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ca1005e6-251f-5ca0-99bf-6793efd5b6d5`: Security: secrets in createInboundDelivery

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4191** · merge `bc21e57c6795` · review card `5075874c-01b5-52de-9913-b61f15a62b3c`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `server/src/lib/inboundWebhooks/deliveryPersistence.ts:34-34` (`createInboundDelivery`)
   - Check: Delivery records expose reusable path tokens and HMAC authenticators to read-only users
   - Fingerprint: `server/src/lib/inboundWebhooks/deliveryPersistence.ts#createInboundDelivery`

   **Evidence**
   Path-token authentication reads the permanent credential from a configurable query parameter (server/src/lib/inboundWebhooks/authVerifier.ts:86-97), while processInboundWebhookRequest includes url.search verbatim in requestPath (server/src/lib/inboundWebhooks/requestProcessor.ts:37-40). createInboundDelivery stores that complete path and filtered headers at server/src/lib/inboundWebhooks/deliveryPersistence.ts:28-36. HMAC authentication uses X-Alga-Signature by default or any configured signature header (server/src/lib/inboundWebhooks/authVerifier.ts:37-51), but filterInboundWebhookHeaders removes only authorization, cookie, proxy-authorization, and x-api-key, so the default and custom HMAC signature headers are retained (server/src/lib/inboundWebhooks/headerFilter.ts:1-27). Verified request bodies are also stored at deliveryPersistence.ts:36. mapInboundDelivery returns requestPath, requestHeaders, and requestBody (server/src/lib/actions/inboundWebhookActions.ts:267-277), and both list and detail access require only inbound_webhook:read at lines 860-915 and 917-936. A read-only custom-role user can retrieve a permanent path token and submit arbitrary authenticated webhook payloads, or retrieve a stored HMAC signature plus its body and replay the signed request when idempotency is not configured. The merged PR did not introduce this defect; the investigation found it elsewhere along the inbound evaluation data flow.

   **Suggested fix**
   Redact authentication material using the resolved webhook configuration before persistence: remove the configured path-token query parameter and the actual configured HMAC signature header, not merely a static header list. Do not expose previously stored authentication material through delivery APIs; scrub existing records and rotate affected path tokens.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c2e06c68-8745-591d-8cee-51bb707dd7ea`: Security: authz in computeListRewriteSender

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3710** · merge `56c76960828e` · review card `826b6deb-88e7-54b8-afd1-94fb997fec52`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `shared/lib/email/listRewriteSender.ts:77-77` (`computeListRewriteSender`)
   - Check: Forged ARC headers let unauthenticated email senders impersonate tenant contacts
   - Fingerprint: `shared/lib/email/listRewriteSender.ts#computeListRewriteSender`

   **Evidence**
   Found elsewhere; PR #3710 did not introduce it. computeListRewriteSender combines raw Authentication-Results and ARC-Authentication-Results at shared/lib/email/listRewriteSender.ts:77-80 and accepts any aligned dkim=pass, dmarc=pass, or spf=pass token at lines 86-103 without validating an ARC seal or requiring a trusted receiver verdict. Raw MIME headers reach this function through shared/services/email/unifiedInboundEmailQueueJobProcessor.ts:355-378; a successful result replaces emailData.from and stamps x-resolved-original-sender at lines 380-383. processInboundEmailInApp then treats that marker as sufficient contact authentication at shared/services/email/processInboundEmailInApp.ts:964-972 and 1052-1084. An unauthenticated sender can submit From/Sender/List-* headers for an attacker-controlled list, X-Original-Sender: victim@example.com, and ARC-Authentication-Results: dkim=pass header.d=example.com. Supplying the In-Reply-To value of an outbound ticket message makes the message resolve to that ticket at lines 1938-1955; the forged contact match passes the same-client sender check at lines 1419-1439, and the attacker is recorded as the victim contact when the comment is created at lines 1660-1668. A direct behavior check against the merge tree returned {"sender":{"email":"victim@example.com"},"listAddress":"support@lists.attacker.test","via":"x-original-sender"} even though the real Authentication-Results supplied dkim=fail and spf=fail. The required risk check returned accepted: [] and sameFile: [].

   **Suggested fix**
   Do not use wire-supplied ARC-Authentication-Results as independent authentication evidence. Pass a receiver-validated sender-auth result into list-rewrite resolution out-of-band, or cryptographically validate the complete ARC chain and bind the accepted ARC-AAR set to a trusted topmost receiver verdict before considering its domains. Strip or ignore unverified ARC/authentication metadata when constructing the downstream header bag.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3c6ce5b2-5081-5f4f-9835-309ea8711a5f`: Security: authz in isMicrosoftIntraOrgSender

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4216** · merge `23745641e9dc` · review card `66e87703-0a58-524c-ae37-251c09a69e03`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `shared/lib/email/senderAuthVerification.ts:128-128` (`isMicrosoftIntraOrgSender`)
   - Check: Exchange connector mail marked Internal can impersonate application users
   - Fingerprint: `shared/lib/email/senderAuthVerification.ts#isMicrosoftIntraOrgSender`

   **Evidence**
   The merged PR introduced this defect by adding `isTrustedIntraOrgSender` as an alternative internal-user authorization at shared/services/email/processInboundEmailInApp.ts:1063-1067. isMicrosoftIntraOrgSender checks only that the provider is Microsoft and `X-MS-Exchange-Organization-AuthAs` equals `Internal` at shared/lib/email/senderAuthVerification.ts:128-136; it does not prove that the authenticated principal owns the visible From address, inspect AuthMechanism, or require Authentication-Results to be absent. Microsoft documents that `TreatMessagesAsInternal`, ExternalAuthoritative receive connectors, and misconfigured centralized mail transport can stamp unauthenticated or relayed mail as `AuthAs: Internal`, including configurations where all external mail is classified internal ([Microsoft Exchange Team](https://techcommunity.microsoft.com/blog/exchange/demystifying-and-troubleshooting-hybrid-mail-flow-when-is-a-message-internal/1420838/)). In such a tenant, an external attacker can spoof an accepted-domain internal user's From address; even explicit SPF, DKIM, and DMARC failures are overridden by the OR condition, after which the message bypasses the thread sender gate and is written as that user. The unusual Exchange connector prerequisite limits the severity.

   **Suggested fix**
   Do not use AuthAs alone as identity-binding evidence. Introduce Microsoft-specific attestation that distinguishes mailbox/SMTP-authenticated submissions from connector-promoted Internal mail and proves the authenticated sender corresponds to From; reject connector authentication mechanisms and any contradictory authentication result, otherwise leave the internal identity unresolved.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d7c7ebaa-23b7-515b-a2ba-a1ca5c4dd62f`: Security: authz in getMessageDetails

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4216** · merge `23745641e9dc` · review card `66e87703-0a58-524c-ae37-251c09a69e03`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `shared/services/email/providers/GmailAdapter.ts:751-751` (`getMessageDetails`)
   - Check: Duplicate Gmail authentication headers allow unauthenticated internal-user impersonation
   - Fingerprint: `shared/services/email/providers/GmailAdapter.ts#getMessageDetails`

   **Evidence**
   This investigation found the defect outside the merged PR. Gmail returns an ordered header list at shared/services/email/providers/GmailAdapter.ts:639-653, but the reduction at :742-753 overwrites an earlier header when a later header has the same name. An external sender can add `Authentication-Results: attacker.invalid; spf=pass smtp.mailfrom=tech@corp.example; dkim=pass header.d=corp.example; dmarc=pass header.from=corp.example`; Gmail prepends its genuine failing result, but the attacker's lower duplicate replaces it at :751. processInboundEmailInApp then trusts the remaining value at shared/services/email/processInboundEmailInApp.ts:964-967 without validating the authserv-id, resolves `From` to the internal user at :1060-1064, bypasses the thread-header sender gate at :1434-1438, and writes the comment with that user's ID at :1660-1668. A read-only reproduction against the merged code produced aligned SPF, DKIM, and DMARC results and `internal: true` from this collapsed header.

   **Suggested fix**
   Preserve repeated provider headers in wire order and pass sender authentication as typed provider evidence rather than through the generic header record. For Gmail, accept only the first provider-returned Authentication-Results assertion and require its authserv-id to be `mx.google.com`; raw or later transit assertions must never authorize identity attribution.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `fd05b08a-749b-5dfe-a5f9-2c5c6c1852a8`: Security: dos in handleMicrosoftWebhookPost

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4218** · merge `c6b90f6be91c` · review card `a1a5a46c-7264-530d-a366-13bc3f12c64a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · critical — `packages/integrations/src/webhooks/email/handlers/microsoftWebhookHandler.ts:114-114` (`handleMicrosoftWebhookPost`)
   - Check: Unauthenticated Microsoft webhook requests can bypass rate limiting and force unbounded parsing and database work
   - Fingerprint: `packages/integrations/src/webhooks/email/handlers/microsoftWebhookHandler.ts#handleMicrosoftWebhookPost`

   **Evidence**
   The public POST handler rate-limits using the first x-forwarded-for entry (packages/integrations/src/webhooks/email/handlers/microsoftWebhookHandler.ts:20-31). In this deployment's documented proxy model, the trusted proxy appends the rightmost entry and earlier entries are client-controlled; another shared helper explicitly warns that trusting them lets an attacker mint a new rate-limit bucket per request (server/src/lib/marketing/publicEndpoints.ts:54-67). After this bypassable check, the handler buffers the entire request through request.text() without an actual-byte limit (microsoftWebhookHandler.ts:110-120), accepts an unbounded value array, and processes every element sequentially (lines 140-164), beginning a database transaction and subscription lookup for each one (lines 164-179). An unauthenticated attacker can therefore vary a forged leftmost forwarding address on each request and submit oversized or heavily batched JSON, bypassing the limiter while consuming application memory, CPU, and database capacity before any clientState validation. The merged PR did not introduce this defect; the investigation found it while tracing the Microsoft integration's trust boundaries.

   **Suggested fix**
   Apply a shared ingress guard that derives the client address only from the trusted proxy hop, enforces both declared and streamed actual-byte limits before buffering, validates the payload shape, and caps the notification count before starting database work. Reject oversized or malformed requests instead of acknowledging them.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `36a51eeb-87f1-51de-8508-76174fee3d5d`: Security: 2 findings in requestProcessor.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4215** · merge `931cd58c155b` · review card `c81e1c4a-b052-5439-8694-cf70912abd92`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · critical — `server/src/lib/inboundWebhooks/requestProcessor.ts:278-278` (`getSourceIp`)
   - Check: Client-controlled X-Forwarded-For bypasses IP-allowlist webhook authentication
   - Fingerprint: `server/src/lib/inboundWebhooks/requestProcessor.ts#getSourceIp`

   **Evidence**
   The public `/api/inbound/` route is exempt from middleware authentication (`server/src/middleware.ts:194`). `getSourceIp` selects the leftmost `X-Forwarded-For` value (`server/src/lib/inboundWebhooks/requestProcessor.ts:278-280`) and passes it as the sole credential to the IP-allowlist verifier (`server/src/lib/inboundWebhooks/authVerifier.ts:70-83`). The repository's deployment model states that only the rightmost hop is proxy-stamped and earlier entries are attacker-controlled (`server/src/lib/marketing/publicEndpoints.ts:54-67`). Consequently, an unauthenticated request with `X-Forwarded-For: <allowlisted-IP>` is accepted after the proxy appends the real source; the existing behavioral test confirms that `203.0.113.42, 198.51.100.10` authenticates as `203.0.113.42` (`server/src/test/unit/inboundWebhooks/requestProcessor.test.ts:936-974`). The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Derive the source address exclusively from trusted proxy metadata. Under the documented deployment model, select the rightmost non-empty X-Forwarded-For hop and do not fall back to client-controlled X-Real-IP; centralize this logic with the existing trusted-proxy implementation.
2. **secrets** · high — `server/src/lib/inboundWebhooks/requestProcessor.ts:40-40` (`processInboundWebhookRequest`)
   - Check: Reusable path-token webhook secrets are exposed in delivery history
   - Fingerprint: `server/src/lib/inboundWebhooks/requestProcessor.ts#processInboundWebhookRequest`

   **Evidence**
   Path-token authentication reads its reusable secret from a configurable query parameter (`server/src/lib/inboundWebhooks/authVerifier.ts:86-97`). `processInboundWebhookRequest` includes the complete query string in `requestPath` (`server/src/lib/inboundWebhooks/requestProcessor.ts:37-40`), and the behavioral test explicitly expects a valid secret to be recorded as `?token=path-secret` (`server/src/test/unit/inboundWebhooks/requestProcessor.test.ts:1012-1043`). Delivery persistence stores this value verbatim (`server/src/lib/inboundWebhooks/deliveryPersistence.ts:28-47`), while users possessing only `inbound_webhook:read` can retrieve it through delivery-list/detail actions (`server/src/lib/actions/inboundWebhookActions.ts:859-935`), which return `request_path` unchanged (`server/src/lib/actions/inboundWebhookActions.ts:267-291`). Such a viewer can recover the token and invoke the webhook despite lacking update or secret-management authority. The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Before any delivery record is created, remove or replace the configured path-token query parameter in the persisted request path. Redact existing delivery values and rotate tokens that may already have been disclosed.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a95475ad-fbb5-4393-92e5-04aa8b2297da`: Security: NinjaOne webhook authentication bypass from JSONB settings parsing

The public POST /api/webhooks/ninjaone endpoint skips authentication for ordinary JSONB integration settings. An unauthenticated caller who supplies an organizationId matching an active NinjaOne mapping can reach webhook processing for a tenant with ADVANCED_ASSETS access.

Confirmed on 2026-11-05 against GitHub main at d6ddb9e6d92373b24a7b44e5d6d6522f66dcdc9c. Both the settings parsing bug and fail-open authentication remain present. No matching fix PR was found in the searches performed.

Root cause
- rmm_integrations.settings is JSONB (server/migrations/20251124000001_create_rmm_integration_tables.cjs:30). The node-postgres JSONB parser returns an object. packages/db/src/lib/knexfile.ts overrides int8 and timestamp parsers, not JSONB.
- findIntegrationForWebhook in ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts:168-184 unconditionally passes result.settings to JSON.parse. An ordinary object throws; the catch assigns {}, discarding webhookSecret. The returned settings.webhook_secret is undefined.
- ee/server/src/app/api/webhooks/ninjaone/route.ts:91-124 verifies the custom secret header or HMAC only inside if (webhookSecret). When the secret is absent, the route proceeds to handleNinjaOneWebhook.
- server/src/middleware.ts:178 exempts this endpoint from API-key authentication.

Evidence
The actual lookup and route functions from the main commit were transpiled and executed locally with the actual node-postgres JSONB parser and authentication helpers. The database, tier check, and processing function were mocked. All seven behavioral checks reproduced the expected vulnerable behavior:
1. JSONB object containing webhookSecret, no auth: HTTP 200; processing invoked.
2. JSONB object containing webhookSecret, wrong custom secret: HTTP 200; processing invoked.
3. JSONB object containing webhookSecret, correct custom secret: HTTP 200; processing invoked.
4. JSON string containing webhookSecret, no auth: HTTP 401; no processing.
5. JSON string containing webhookSecret, wrong custom secret: HTTP 401; no processing.
6. JSON string containing webhookSecret, correct custom secret: HTTP 200; processing invoked.
7. Empty object with no configured secret, no auth: HTTP 200; processing invoked.
No deployed instance was probed. Real event publication, ticket creation, and device changes were not exercised. No repository changes were made during investigation.

Impact
Forged device and alert activities can reach the RMM event and workflow processing paths. Possible consequences include false alerts or tickets, misleading device information, and workflow actions triggered by forged events. Exploitability requires an active NinjaOne organization mapping, tier access, and a tenant eligible for processing. The handler separately skips suspended tenants. There is no evidence from this investigation of exploitation in production.

Required behavior
- Normalize settings from either an already-decoded object or a JSON string. Validate the resulting object and secret type. Malformed settings must not enable unauthenticated processing.
- Fail closed when the mapped integration has no valid configured secret. Authentication must succeed before any event publication, ticket/alert creation, device mutation, or workflow dispatch.
- Preserve successful custom-header and HMAC authentication with a valid secret.

Acceptance criteria
- Behavioral tests exercise actual lookup normalization for JSONB objects and JSON strings.
- Missing and wrong authentication are rejected for both settings forms, with zero processing calls or side effects.
- Missing, empty, malformed, or invalid-type secret/settings values never bypass authentication.
- Correct custom-header authentication and a valid HMAC over the raw body still allow processing; invalid signatures do not.
- Existing unmapped, tier-denied, and suspended-tenant no-processing behavior is preserved.
- Use behavioral tests, not assertions about source strings or import presence.

Source links
https://github.com/Nine-Minds/alga-psa/blob/d6ddb9e6d92373b24a7b44e5d6d6522f66dcdc9c/ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts#L168-L184
https://github.com/Nine-Minds/alga-psa/blob/d6ddb9e6d92373b24a7b44e5d6d6522f66dcdc9c/ee/server/src/app/api/webhooks/ninjaone/route.ts#L91-L124
https://github.com/Nine-Minds/alga-psa/blob/d6ddb9e6d92373b24a7b44e5d6d6522f66dcdc9c/server/src/middleware.ts#L178
Original reported baseline: cdd20fef8a69adcc361d391941bbe781a638335c. The original report also names v1.4.0, v1.5.0, and v1.6.0; those release tags were not independently rechecked during this investigation.

---

## Source card `8327bdd5-b37c-5fa2-b9f1-a60380f921c1`: Security: 2 findings in processInboundEmailInApp.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4144** · merge `0bc555a44e02` · review card `cb36f022-4457-5112-9f90-0a411f703f63`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · critical — `shared/services/email/processInboundEmailInApp.ts:963-963` (`processInboundEmailInApp`)
   - Check: Forged Authentication-Results headers can impersonate trusted contacts
   - Fingerprint: `shared/services/email/processInboundEmailInApp.ts#processInboundEmailInApp`

   **Evidence**
   Generic IMAP ingestion parses attacker-supplied raw MIME and copies Authentication-Results directly into emailData.headers (shared/services/email/unifiedInboundEmailQueueJobProcessor.ts:359-377,753-768). processInboundEmailInApp then treats that raw value as authoritative and marks a sender trusted when its claimed SPF or DKIM domain aligns with From (shared/services/email/processInboundEmailInApp.ts:963-971; shared/lib/email/senderAuthVerification.ts:63-115), without validating a provider-controlled authserv-id or provenance. An unauthenticated attacker can send From: victim@example.com plus Authentication-Results: attacker; spf=pass smtp.mailfrom=victim@example.com; with a current requester cm2 token, contactAttributionTrusted is passed into admission (shared/services/email/processInboundEmailInApp.ts:1785-1789), the active victim contact is admitted (packages/co-managed/src/deliveryProvider.ts:247-261), and the forged reply is written at shared/services/email/processInboundEmailInApp.ts:1633-1673. The PR relies on this pre-existing sender-authentication policy; it did not introduce the provenance defect.

   **Suggested fix**
   Represent sender authentication as typed provider evidence rather than raw message headers. Populate it only in trusted provider adapters, preserve ordered duplicate assertions, validate the provider-specific receiving authserv-id, and fail closed for generic IMAP unless a trusted receiving authserv-id is explicitly established.
2. **authz** · critical — `shared/services/email/processInboundEmailInApp.ts:1407-1407` (`handleThreadedReply`)
   - Check: Thread-header fallback admits spoofed watchers and unauthorized internal users
   - Fingerprint: `shared/services/email/processInboundEmailInApp.ts#handleThreadedReply`

   **Evidence**
   An attacker who obtains an outbound ticket Message-ID can omit the reply token and place that ID in In-Reply-To or References; the fallback resolves it to a ticket at shared/services/email/processInboundEmailInApp.ts:1901-1955. The authorization gate accepts the raw From address when it equals any active watcher or any one-off Cc/Bcc address ever stored on the ticket, without requiring contactSenderTrusted, and accepts any resolved internal user without checking current ticket read/update permission (shared/services/email/processInboundEmailInApp.ts:1391-1444; shared/lib/tickets/commentEmailRecipients.ts:140-173). The accepted message creates a comment through the admin helper (shared/services/email/processInboundEmailInApp.ts:1633-1673), can reopen the ticket (1549-1589), and can cause attachment and watcher effects (1680-1704). This alternate admission path predates the PR; the PR added current authorization to cm2 admission but left thread-header admission with weaker controls.

   **Suggested fix**
   Route reply-token and thread-header matches through one admission boundary before mutation. Require trusted sender attribution for contacts, watchers, and one-off recipients, resolve current active identity, and require live ticket read and update authorization for internal users using the same tenant/co-managed authorizers as cm2 admission.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5489e21a-1fe9-5621-8578-c27d8b1d0400`: Security: authz in findIntegrationForWebhook

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4170** · merge `61d3dc554348` · review card `600e7ab2-d2bb-54e9-b0ef-bdf5011f1734`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts:168-168` (`findIntegrationForWebhook`)
   - Check: JSONB parsing failure disables NinjaOne webhook authentication
   - Fingerprint: `ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts#findIntegrationForWebhook`

   **Evidence**
   The `rmm_integrations.settings` column is JSONB (`server/migrations/20251124000001_create_rmm_integration_tables.cjs:18-30`), which PostgreSQL/Knex normally returns as an object. `findIntegrationForWebhook` incorrectly types it as `string | null`, calls `JSON.parse(result.settings)`, and replaces it with `{}` when parsing the object throws (`ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts:138-185`). Consequently `webhook_secret` is undefined, and the public route performs authentication only inside `if (webhookSecret)`, allowing a request with no signature or secret to continue (`ee/server/src/app/api/webhooks/ninjaone/route.ts:91-136`). An unauthenticated attacker who supplies a mapped numeric `organizationId` can forge a `CONDITION`/`TRIGGERED` event that reaches `processRmmAlertEvent` and creates alert records and potentially tickets (`webhookHandler.ts:339-345,631-653`), or submit `NODE_DELETED` with a mapped device ID and cause the asset to be marked inactive (`webhookHandler.ts:457-465,675-741`). The route's mapped-versus-unmapped responses at `route.ts:63-75,146-150` help enumerate valid organization IDs. PR 4170 did not introduce this defect; the investigation found it in the adjacent NinjaOne webhook path touched by the PR's normalizer work. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Treat `settings` as unknown, use it directly when it is a plain object, and parse only strings. Make the route fail closed whenever no nonempty webhook secret can be recovered, then require either the correct custom header or a valid HMAC before any processing. Backfill or rotate secrets and re-register webhooks for affected active integrations.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `207cc019-ee1a-57ae-a354-c77ba0fb4af5`: Security: other in clientIp

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4072** · merge `775cf2bfaa7f` · review card `a11dc9a2-2af0-56b1-b535-890716354d97`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **other** · medium — `server/src/app/api/quote/[token]/decision/route.ts:18-18` (`clientIp`)
   - Check: Client-controlled X-Forwarded-For falsifies the IP stamped on signed quotes
   - Fingerprint: `server/src/app/api/quote/[token]/decision/route.ts#clientIp`

   **Evidence**
   clientIp trusts the leftmost X-Forwarded-For value supplied to the unauthenticated decision route (server/src/app/api/quote/[token]/decision/route.ts:18-21,51). The repository's documented proxy model states that earlier entries are client-controlled and only the rightmost entry is appended by the trusted proxy (server/src/lib/marketing/publicEndpoints.ts:54-66). A link holder can therefore submit `X-Forwarded-For: 192.0.2.123`; after the proxy appends the real peer, this route still records the attacker-selected address. It is persisted in quote_decisions (packages/billing/src/services/quoteDecisionService.ts:381-407), loaded as acceptance evidence (packages/billing/src/lib/quoteAcceptance.ts:41-69), and rendered into the signed PDF (lines 174-193). Varying the same spoofed header and using a fresh well-formed token per request also defeats the IP limiter and reaches the tenant-discovery database lookup because the token limiter is keyed independently per token (packages/billing/src/services/quoteAccessLinks.ts:143-168,205-240). The unsafe extraction predates this PR; the merged PR newly publishes the untrusted value in the signed artifact.

   **Suggested fix**
   Use one deployment-aware client-IP resolver for auditing and rate limiting that trusts only proxy-added hops—rightmost under the repository's current proxy contract—and validates the resulting address. Do not fall back to client-set forwarding headers unless the edge is configured to overwrite them.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `de480932-0b3f-5b80-aeb6-146efac4af22`: Security: secrets in mapInboundDelivery

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4242** · merge `cbd9e2510909` · review card `3ad855e5-9870-5e90-82a7-983066713c67`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `server/src/lib/actions/inboundWebhookActions.ts:275-275` (`mapInboundDelivery`)
   - Check: Delivery records expose reusable path-token webhook credentials to read-only users
   - Fingerprint: `server/src/lib/actions/inboundWebhookActions.ts#mapInboundDelivery`

   **Evidence**
   Path-token authentication treats a configurable query parameter as the reusable secret (`server/src/lib/inboundWebhooks/authVerifier.ts:86-97`). The request processor constructs `requestPath` from both pathname and the complete query string (`server/src/lib/inboundWebhooks/requestProcessor.ts:59-62`), and `createInboundDelivery` persists it verbatim (`server/src/lib/inboundWebhooks/deliveryPersistence.ts:24-36`). `mapInboundDelivery` returns that raw path (`server/src/lib/actions/inboundWebhookActions.ts:267-276`) through delivery-list/detail actions guarded only by the distinct `inbound_webhook:read` permission (`server/src/lib/actions/inboundWebhookActions.ts:456-468,859-870,917-935`). A role granted read but not update/replay can extract the token from any delivery and invoke the webhook as an authenticated sender, executing its action or workflow. The merged PR did not introduce this defect; the investigation found it in the webhook data flow touched by the PR. The required risk check returned no accepted or same-file entries.

   **Suggested fix**
   Redact the configured path-token query parameter before constructing or persisting request paths, and centralize URL/header credential scrubbing for all delivery records. Migrate or redact existing stored paths and rotate path-token credentials that may already have been exposed.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
