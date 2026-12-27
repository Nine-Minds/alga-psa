# PRD: Outbound endpoint and credential binding (UniFi, Hudu)

- Slug: `2026-11-12-security-outbound-endpoint-credential-binding`
- Date: `2026-11-12`
- Status: Draft implementation verified in focused suites
- Source: five security follow-up findings (see "Source cards"); verbatim copies in `source-findings.md`

## Summary

Stored third-party API keys (UniFi Site Manager / local controller, Hudu) must only ever be sent to the endpoint they were saved for, over a transport that cannot be redirected, downgraded to cleartext or pointed at internal addresses, and server memory must not be exposed to unbounded responses from an endpoint a tenant administrator controls. This plan applies one shared outbound-request mechanism to the UniFi and Hudu clients and makes the UniFi key-plus-destination secret a single atomic unit.

## Problem

Five findings share one root: an integration client trusts a tenant-supplied endpoint more than it should.

1. UniFi `saveUniFiConfiguration`: the original code fell back to the stored secret when no new key was supplied while accepting a newly supplied controller URL, then tested the new destination with the recovered key, which discloses a key the UI deliberately never reads back. (Main appears to have a destination-binding gate already; must be re-confirmed, not assumed.)
2. UniFi `writeCredentialSecrets`: the API key and the controller URL are two separate secret writes. A failure or crash between them leaves a new key paired with the old URL, so a later sync sends the new key to the previous controller.
3. UniFi `normalizeLocalBaseUrl`: accepts `http://` controller URLs, so every connection test, sync and alert poll sends the key in cleartext.
4. UniFi `UniFiApiClient.request`: buffers whole responses with `response.text()`; no byte cap, no Content-Length check, no cap on list sizes; an administrator-chosen server can exhaust the shared Node heap.
5. Hudu `buildHuduApiBaseUrl`: the private-network guard checks only the literal initial hostname; axios follows redirects, so a public URL can redirect to loopback, RFC1918 or the cloud metadata address. Connection validation accepts any successful response, giving a status oracle.

Reading main while writing this plan surfaced same-class gaps that belong in the same fix: the UniFi client calls `fetch` with default redirect following (Node does not strip custom `X-API-KEY` on cross-origin hops); UniFi list sizes are bounded only by `MAX_PAGES x PAGE_LIMIT`; the Hudu connect action also writes key and URL as two sequential secret writes; the Hudu insecure-URL dev flag is all-or-nothing.

## Goals

- A stored key is only used with the destination identity (mode, normalized origin, optional CA/pin) it was saved with; any change to that identity needs a freshly supplied key, validated before any write or request.
- Key and destination are persisted and read as one committed unit; no intermediate state is readable.
- Production UniFi local controllers are HTTPS only, with a tenant-configured CA or public-key pin for private or self-signed certificates.
- No integration request follows a redirect unless every hop is validated; credentials are never forwarded across origins; resolved addresses are checked (and pinned) at connect time.
- Responses from tenant-chosen endpoints are bounded in bytes, page size and aggregate record count.
- One shared implementation in `packages/core/src/lib/net`, reusing the existing `safeFetch` address classification, instead of another per-package copy of the range list.

## Non-goals

- Allowing Hudu on private networks (it stays public-only; the dev flag stays dev-only).
- Changing UniFi Site Manager origin configuration (`UNIFI_SITE_MANAGER_BASE_URL` stays deployment-level, never tenant input).
- Auditing other integrations' outbound clients; record `// LEVERAGE:` markers where the same shape is seen, do not widen scope.
- Authorization of the actions themselves (covered by the RMM/documentation integration authz plan).
- Observability, metrics and audit logging additions.

## Users and primary flows

- MSP administrator with `system_settings:update` connecting, editing and replacing UniFi keys and connecting Hudu.
- Background sync and alert-polling jobs that read stored credentials (the readers must tolerate legacy secrets).
- An attacker model: a tenant administrator (or someone who compromised one) who controls the endpoint a key is sent to.

## UX / UI notes

- UniFi credentials panel: URL placeholder stays `https://...`; add an optional CA certificate / public-key pin field for local credentials; error text for a destination change without a key already exists (`DESTINATION_CHANGE_NEEDS_KEY`) and extends to CA/pin changes. Use existing standard form components; follow existing i18n keys pattern (`integrations.rmm.unifi.*`).
- An existing credential stored with an `http://` URL shows a clear "reconnect over HTTPS" status instead of a generic failure.

## Requirements

### Shared mechanism / pattern

1. **Egress policy (core layer).** Extend `packages/core/src/lib/net/safeFetch.ts` (already has `isPublicAddress`, IPv6 handling, pinned undici agent, redirect re-validation) into a reusable policy rather than a GET-image helper:
   - address policy: `public-only` (Hudu) or `public-plus-private-LAN` (UniFi local); loopback, link-local/metadata, unspecified, multicast and reserved are always denied in both; IPv4-mapped IPv6 judged by the embedded address;
   - enforcement at connect time through a guarded DNS lookup on the dispatcher / agent so DNS rebinding and any redirect hop are covered, plus a literal-IP pre-check because literals skip lookup;
   - redirect policy: reject by default for credentialed calls (the error says the endpoint redirected and never echoes Location); if a caller opts in, every hop re-runs the policy (address, scheme, hop limit) and credential headers are dropped on cross-origin hops; covered by a direct policy test (T018);
   - scheme policy: HTTPS only, with HTTP permitted only through an explicit injected test transport / deployment-level dev flag;
   - adapters so both `fetch`-style (UniFi) and axios (Hudu) callers use it (axios: `httpsAgent` with guarded lookup, `maxRedirects: 0`, `maxContentLength`).
   **Duplicate range lists: one rule.** The shared policy replaces the existing copies of the range list (`packages/integrations/src/lib/outboundUrlPolicy.ts`, `server/src/lib/net/safeFetch.ts`, `server/src/lib/net/publicAddress.ts`) wherever that is trivially safe, meaning the copy's call sites and existing tests keep passing unchanged against the shared policy. Every copy that is left in place carries a `// LEVERAGE: pattern outbound-url-policy` marker naming why it was not collapsed. No additional (fourth) copy of the range list may be introduced; the UniFi and Hudu code must call the shared policy, never re-declare ranges or regex host checks (verified by acceptance criteria and a grep check in the plan's Definition of Done).
2. **Bounded response reader.** A shared helper: reject oversized `Content-Length` before reading, stream with a byte cap, cancel the body on overflow, then parse JSON from the capped bytes. Per-call-site caps, conservative defaults.
3. **Atomic credential envelope.** One secret per credential holding a versioned JSON document: API key, connection mode, normalized controller origin, optional CA/pin. One `setTenantSecret` call commits it; readers parse only that document. Legacy per-name secrets (`unifi_api_key[:id]`, `unifi_local_base_url[:id]`, and Hudu `hudu_api_key` / `hudu_base_url`) are still readable and lazily migrated: write the envelope first, delete old names only after success. If the secret provider cannot guarantee single-write atomicity (check the filesystem provider: temp-file + rename), use the alternative in the source card (immutable versioned bundle plus a DB pointer switched last) and record the decision in the scratchpad.

### Per-area fix approach

#### UniFi destination binding
Confirm that `decideDestination` (credentials/destinationBinding.ts) gates every path that builds a `UniFiApiClient` from a stored secret: save, add, replace, update, test connection, fleet child creation, sync and alert paths. The destination identity includes mode, normalized origin and CA/pin. The known construction sites are `credentialService.verifyKey` (add, replace, update, test) and the `fleetClient` default `createChild` (reached through `getChild` by sync and alert polling); feature F016 and test T022 require that fleet child creation, sync and alert paths never pair the stored key with a changed, request-supplied or legacy-split destination, and that a newly added construction site that skips the gate fails a guard test. Add regression tests (T001, T022) that fail if any path bypasses the gate. Do not remove the finding because main looks fixed; close it with evidence.

#### UniFi credential persistence
Replace `writeCredentialSecrets` / `readCredentialSecrets` internals with the envelope. The optional CA/pin is stored in the envelope, surfaced (never the key) in the credentials panel view model, and passed to the transport (T003, T021). Migration is a single envelope write; legacy names are removed only after it succeeds, and a failed migration write or a half-migrated/mismatched split pair is never trusted for sending a new key (T019). `storedDestination` in `credentialService.ts` reads the envelope. Reject an envelope whose mode disagrees with the `unifi_credentials` row. Validation before write is unchanged: verify the key against the destination, then commit once, then update the DB row.

#### UniFi transport
- HTTPS required for tenant-supplied controller URLs; `normalizeLocalBaseUrl` uses the egress policy in LAN mode instead of string-prefix host checks; HTTP stays available only to injected `fetchImpl` in tests and the deployment-level Site Manager override.
- `redirect: 'manual'`; any 3xx is an error that does not echo Location; key never forwarded.
- The connect-time guard (guarded dispatcher/lookup from the egress policy) is wired into the UniFi transport itself, not only into URL validation; a client-level test with the real transport and an injectable resolver proves a hostname resolving or rebinding to loopback/link-local/metadata is refused with no request sent (T016).
- `UNIFI_SITE_MANAGER_BASE_URL` is read only from deployment configuration; no tenant-supplied field can set or override it (T017).
- Optional per-credential CA or SPKI pin; changing it is a destination change.
- Already-stored `http://` credentials fail closed with an actionable status.

#### UniFi response bounds
Use the bounded reader for success and error bodies; reject a list page longer than the requested limit/pageSize; cap aggregate records; `testConnection` validates the parsed shape. Hitting a cap throws, never truncates silently.

#### Hudu
- Route through the egress policy (`public-only`): `maxRedirects: 0` (or validated hops; a 3xx raises an explicit 'redirect-blocked' error so the behavior is testable). Redirect refusal is proven both with a stub adapter (T009) and through the real node http adapter against a local server that answers 3xx to loopback/metadata/RFC1918-style targets (T015), since follow-redirects only runs in the real adapter, guarded lookup, size cap. The guarded lookup/agent must be wired into HuduClient's own `axios.create` and is covered by a client-level test (hostname resolving or rebinding to a private, loopback or metadata address is refused with no request sent); redirect tests cover loopback, metadata and RFC1918 targets.
- `validateConnection` requires a companies-shaped body.
- Connect action writes key and URL as one envelope (verify first; fall back to legacy per-name reads in `resolveHuduCredentials`, lazily migrate them, and keep the environment-variable fallback working; tested by T013 and T020).
- `HUDU_ALLOW_INSECURE_URL` relaxes only scheme/address checks, never redirect refusal or size caps.

### Ordering and risk notes

- **Existing data.** Tenants may already have `http://` UniFi URLs and legacy split secrets. Fail closed with an actionable message; migrate secrets lazily on read. No SQL migration is expected; if the DB-pointer alternative is chosen a migration (Citus-safe, tenant-keyed; see the citus-migration-gotchas skill) is required.
- **Rollout skew.** New writers produce an envelope that old readers cannot read. Ship the envelope reader (with legacy fallback) before, or in the same release as, the envelope writer; do not dual-write split secrets again.
- **Legitimate callers.** Self-signed or private-CA controllers that worked over verification-disabled or HTTP must configure a CA/pin; call this out in the UI and release notes. Hudu behind a private address was already refused and stays so. Redirecting Hudu/UniFi front-doors (e.g. HTTP to HTTPS, trailing-slash redirects) will now error; the error should say the endpoint redirected so the admin enters the final URL.
- **Test transports.** Existing unit tests use `http://` for the Site Manager override and simulators; keep those via the deployment-level override and injected `fetchImpl`.

## Data / API / Integrations

Secrets only (`unifi_credentials` rows keep mode/host id/status). New optional input fields (CA/pin) on the UniFi add/replace/update actions. No public API change.

## Security / Permissions

All actions remain `system_settings:update` gated through `withAdvancedAssetsAccess`. Secrets, URLs with paths/queries and Location headers never appear in logs or error text (existing `redact()` stays).

## Observability

Out of scope.

## Rollout / Migration

See ordering notes. Lazy secret migration on read; no feature flag.

## Open Questions

- CA/pin format: PEM CA bundle versus SPKI sha256 pin, or both.
- Does the active secret provider (filesystem/vault) give single-write atomicity, or is the versioned-bundle-plus-pointer alternative needed?
- Cap values (bytes per response, records per list) to be set from real controller sizes.

## Verify-first protocol

Every finding is a judgment with evidence, not proof. For each feature the implementer confirms by reading the code at the cited location on main, then either fixes it and adds a regression test that fails without the fix, or records why it is not real with a file:line fact. Features marked `verifyFirst` (F001, F007, F014, F016) look already addressed or are newly discovered on main and must be re-confirmed and closed with evidence, never dropped.

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is implemented, or closed as not-real with pinned evidence recorded in `SCRATCHPAD.md`.
- A stored UniFi key is never sent to a changed URL/mode/CA-pin without a new key; proven by a test that fails if the gate is bypassed.
- The gate has no bypass: UniFi fleet child creation (getChild/createChild), sync and alert-polling paths, and every other UniFiApiClient construction site are covered by T001 and T022, which fail if any path pairs a stored key with a changed or request-supplied destination.
- Range-list rule (F006): copies of the range list are replaced by the shared egress policy where trivially safe, any remaining copy has a `// LEVERAGE: pattern outbound-url-policy` marker, and `grep` for the private-range lists across `packages/` and `ee/server/src/lib/integrations` shows no copy beyond the pre-existing ones (no additional copy introduced; UniFi and Hudu contain none).
- A simulated failure between secret writes cannot expose a new-key/old-URL pair.
- `http://` controller URLs are rejected; HTTPS controllers with a configured CA/pin work.
- No UniFi or Hudu request follows a redirect into a private, loopback, link-local or metadata address; DNS results are validated at connect time.
- Oversized Content-Length, oversized streamed bodies and oversized lists are rejected without exhausting memory.
- Every test in `tests.json` is implemented and passing; DB-backed integration test runs against migrated schema.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `42434e43-45b3-58a1-a2ce-2658c56b5686` | Security: secrets in saveUniFiConfiguration | #3711 |
| `baa9e7f9-f3fb-5239-9803-85978a13e1da` | Security: secrets in writeCredentialSecrets | #4239 |
| `2311c272-3cf9-5aa6-9866-d239c1491a25` | Security: secrets in normalizeLocalBaseUrl | #3711 |
| `21dcf4ad-e692-545b-8435-7b5e2c1b3769` | Security: dos in UniFiApiClient.request | #4239 |
| `454d7394-dadb-5bd3-9178-d217bc2ecbe8` | Security: ssrf in buildHuduApiBaseUrl | #3802 |
