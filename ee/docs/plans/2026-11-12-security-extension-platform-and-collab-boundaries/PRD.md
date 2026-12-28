# PRD - Authenticate the extension bundle pipeline, runner, debug stream, iframe origin and collaboration server

- Slug: `security-extension-platform-and-collab-boundaries`
- Date: `2026-11-12`
- Status: Implementation draft. See [review and rollout](REVIEW.md) and [verification history](SCRATCHPAD.md).
- Standards: `docs/AI_coding_standards.md`. Use existing shared helpers (session principal resolution, `hasPermission`, `assertRunnerAuth`, the Hocuspocus live-token pattern) rather than new near-duplicates.

## Summary

Nine security findings from three earlier reviews share one root cause: **internal and cross-process trust boundaries in the extension platform and the collaboration server rely on caller-controlled input** (a request header, a query parameter, a room name, a well-known default key) **instead of an authenticated, server-established identity**. This plan fixes them together with one mechanism: every privileged hop is authenticated by a verified principal or a service credential, the tenant is derived from that identity (never from a selector the caller supplies), and untrusted extension code runs in an origin that cannot reach the application.

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on the branch, then either fixes it and adds a regression test that fails without the fix, or records concrete code evidence for why it is not real. Nothing is dropped because it looks already fixed; each feature in `features.json` is closed with evidence.

## Problem

1. **Bundle pipeline (upload-proxy / finalize / abort).** Authorization is the presence of an `x-alga-admin: true` request header (plus an `EXT_BUNDLES_ALLOW_INSECURE` bypass). The global middleware only checks that an `x-api-key` header exists. An unauthenticated caller can therefore upload an object to shared bundle storage, finalize it into the global extension registry, choose a tenant via `x-tenant-id`, and exhaust server memory: finalize buffers the whole compressed object and eagerly materializes the full zstd output with no uncompressed-size limit, before signature verification or tenant resolution. Signature verification is a stub that accepts any non-empty text and is called without the bundle bytes, and registry publication happens regardless of the result. Abort deletes any key containing `/_staging/`.
2. **Runner.** `POST /v1/execute` never validates the service token the server sends, trusts body-supplied capabilities (`providers`), tenant, install and user context, and caches responses in a process-wide map keyed only by the raw idempotency string, so one tenant can replay or poison another tenant's response.
3. **Debug stream.** `assertAccess` prefers the `tenantId` query parameter over the session tenant, and checks the permission only for the caller's own tenant, so any user with `extension:read` can read another tenant's extension stdout, stderr and log messages.
4. **Extension UI iframe.** Docker mode serves extension-controlled HTML/JS through the application origin (`/runner` proxy) in an iframe with both `allow-scripts` and `allow-same-origin`, so extension JavaScript keeps the application's origin and can script the parent, make credentialed same-origin requests, or remove the sandbox.
5. **Collaboration.** `POST /api/internal/collab/persist` authenticates only with a shared key whose Compose default (`alga-collab-persist-dev`) is public. Hocuspocus document rooms are admitted by comparing an attacker-controlled `tenantId` query parameter with the tenant embedded in the attacker-controlled room name: no session, token, document permission or document existence check. Unknown room types return `bypass`. Anyone who knows a tenant and document id can join, read live content and push Yjs updates that Hocuspocus then persists with its trusted credential.

## Goals

- No bundle-pipeline, runner, debug-stream or collaboration operation succeeds based on a spoofable header, query parameter or published default.
- Tenant for every operation comes from a verified principal (session, API-key principal, signed room token) or from a verified service identity plus server-side lookup.
- Extension-controlled UI cannot touch the host application's DOM, cookies or same-origin APIs.
- Bundle ingestion is bounded in memory/CPU before trust is established, and a bundle that policy says must be signed is only published if a real signature verifies.
- Production deployments (Compose and Helm) fail closed when the shared credentials are absent or equal to a known development value.

## Non-goals

- A general extension marketplace or publisher identity/ownership model beyond deciding the cross-tenant registry-namespace rule (see Open Questions).
- Rewriting the extension runtime sandbox (Wasmtime limits) or the extension API gateway beyond the runner-authentication hop.
- Replacing Hocuspocus or changing the Yjs persistence format.
- Production-readiness extras (metrics, dashboards, audit-log redesign) not required by a finding.
- The `ExtensionIframe` custom-domain deployment model itself; only a verification that it is actually cross-origin.

## Users and Primary Flows

- **MSP admin / extension publisher** uploads and installs an extension bundle from Settings (server actions) or publishes via the SDK/CLI with an API key. Must keep working with a real principal holding `extension:write`.
- **Gateway / scheduler** (server-side) calls the runner. Must keep working by sending the service token.
- **Operator** reads the extension debug stream for their own tenant's extensions.
- **Document editors** (MSP users) co-edit documents through Hocuspocus; the editor fetches a token first.
- **Platform operators** deploy via Compose or Helm and must supply per-install random secrets.

## Shared mechanism

One pattern, applied in four places:

1. **Principal-derived identity.** A single helper resolves the authenticated principal (session or API-key user), refuses client-portal users for admin surfaces, checks the explicit permission (`extension:write` for publishing, `extension:read` for debug), and returns the tenant. Route handlers never read `x-alga-admin`, `x-tenant-id`, or a tenant query/body field as authority. The existing `requireExtensionApiAccess` (`ee/server/src/app/api/extensions/_auth.ts`) and `withAuth` + `hasPermission` patterns are the base; server actions and routes share one guarded core so there is exactly one enforcement point.
2. **Service credential for machine hops.** The runner authenticates every privileged route with a constant-time compare of `x-runner-service-token` (the server side already has `assertRunnerAuth` and `getTenantFromServiceAuth` for the reverse direction). After authentication the runner re-derives authority (install, version, hash, grants, limits) from the registry instead of trusting the request body.
3. **Signed, audience-bound, short-lived room tokens.** Document rooms adopt the model already used for ticket rooms and `notification-signals:` rooms: the app mints a JWT after document authorization; Hocuspocus verifies algorithm, audience/scope, tenant, document, user, and a lifetime ceiling; unknown room types are rejected. The validators are folded into one table-driven validator (there is already a `LEVERAGE: pattern hocuspocus-room-validation` marker asking for this).
4. **Secrets with no default.** The persist credential and the Hocuspocus JWT secret are generated per install and passed as Docker secrets / Helm secrets; the services refuse to start in production when they are missing or match a known development value.

## Per-area fix approach

### Bundle pipeline authentication
- Replace `isAdmin()` / `insecureBypassAllowed()` in `upload-proxy`, `finalize` and `abort` with the shared publisher gate (session or API-key principal, MSP only, `extension:write`). Remove `EXT_BUNDLES_ALLOW_INSECURE` or restrict it to non-production with a startup assertion.
- The in-route `x-api-key` validation must resolve to a principal (middleware only checks presence).
- Server actions `extUploadProxy`, `extFinalizeUpload`, `extAbortUpload` are `"use server"` exports; they currently derive the tenant from the session but do no RBAC. Give them the same guard.
- Rate limiting keys on the authenticated principal/tenant, not `x-forwarded-for`.
- Migrate callers: SDK `publish.ts`, dev docs, and the existing finalize integration test, which sends `x-alga-admin`.

### Staging ownership and transactional publication
- Upload writes a server-generated staging record (tenant, principal, id, size, digest, expiry) and returns an opaque id. Finalize and abort take the id, verify ownership, and never accept a raw storage key. This also resolves the current key-shape mismatch (`sha256/_staging/<uuid>` from the route vs `tenants/<tenant>/_staging/<id>` from the action; finalize route requires `sha256/` while the action requires `/_staging/`).
- Finalize order: authorize -> bounded hash/extract -> verify signature -> DB transaction (registry + version) -> storage promotion, with compensation so a failure leaves no trusted metadata or canonical object. Decide the cross-tenant (name, publisher) namespace rule (default: refuse to add a version to a registry entry created by another tenant).
- Any new table is tenant-scoped and must follow the Citus migration rules (see `citus-migration-gotchas` skill): tenant in the key, no `now()` inside CASE/COALESCE, safe unique indexes.

### Bounded bundle extraction
- Replace the buffer-everything `fzstd.decompress` with a chunked/streaming decoder that enforces caps on uncompressed bytes, tar entries, manifest size and expansion ratio and aborts early; stop once `manifest.json` is found; reject absolute/traversal names. Caps are env-configurable with safe defaults.

### Real signature verification
- Implement detached-signature verification over the computed bundle digest (or immutable bytes) against the configured trust anchors for at least one supported algorithm; unsupported algorithms are rejected rather than stub-accepted. When the trust bundle is set the signature is required and verification failure rejects before any registry/storage write. When no trust bundle is configured, behavior stays "unsigned", recorded as unverified, and the UI/API must not present it as trusted. Which algorithm to implement first (cosign vs x509 vs pgp) is an open question.

### Runner authentication and server-side authority
- Add one axum middleware/extractor enforcing `x-runner-service-token` (constant-time) on `/v1/execute` and `/warmup`; startup fails when the token is unset or a known development value (today it only requires `ALGA_AUTH_KEY`). `/healthz` stays open; the exposure of `/` and `/ext-ui` is decided in 'Runner route authentication boundary' below.
- Update every caller first: the gateway route performs its own `fetch` to `/v1/execute` and does not send the token at all; the shared runner backend and scheduler handler do. Remove the `local-runner-key` default in `docker-compose.ee.yaml` and the committed `.env.runner` value.
- After authentication, reject any mismatch between routing headers and body, and resolve install, version, content hash, grants (`providers`) and limits from the registry; the body is treated as a hint to verify, not authority.

### Runner route authentication boundary
Decision (2026-11-12, recorded explicitly; revisit only with the Open Question 4 outcome). The runner registers four route groups in `ee/runner/src/http/server.rs`. The auth layer wraps the router by default (deny unless allowlisted), so a route added later is authenticated automatically.
- `POST /v1/execute` and `POST /warmup`: always authenticated (service token). `/warmup` triggers bundle fetch and extraction, so it is privileged.
- `GET /healthz`: unauthenticated (liveness).
- `GET /` (`root_dispatch`) and `GET /ext-ui/:extensionId/:contentHash/*path`: unauthenticated allowlist entries. They deliver content-addressed static extension UI, perform no execution and grant no capabilities. In custom-domain mode a browser reaches them directly, so a service token cannot be required there. Compensating controls: strict tenant/contentHash validation, `Content-Security-Policy: sandbox` and `nosniff` on responses (F022), and no secrets in the response. In path-hosted mode the app's `/runner` proxy also sends the service token so enabling a stricter mode later needs no caller change.
- The allowlist is a single constant in the runner, asserted by T012 (route-table test) and T029.

### Runner idempotency store
- Bounded, TTL-expiring store keyed by (tenant, install/version, route, key), storing a request fingerprint; replay with a different fingerprint is a conflict; only after authentication; do not cache errors or empty keys.

### Untrusted origin for extension UI
- Primary: serve extension UI from a dedicated origin that shares neither cookies nor DOM origin with the app (distinct registrable domain, or at minimum a distinct origin that is not a cookie-sharing sibling), required by the iframe bridge.
- Where `/runner` path hosting must remain (Compose/dev): drop `allow-same-origin`, add `Content-Security-Policy: sandbox` plus `nosniff` on the proxied responses at both the Next `/runner` route and the runner's `ext_ui.rs` handler (verifying the blanket immutable `Cache-Control` does not let pre-fix responses be served stale; T027) (so a direct top-level navigation also gets an opaque origin), and make the bridge validate by `ev.source === iframe.contentWindow` with origin `"null"`. The extension API path already goes through host-side `postMessage` (`apiproxy` -> `/api/ext-proxy/...`), so the frame does not need same-origin cookies.
- Fix the bridge's no-op origin check for same-origin mode and its invalid comma-separated default sandbox string; verify `ExtensionIframe.tsx` (custom-domain mode) is genuinely cross-origin.

### Debug stream tenant binding
- Ignore `tenantId` from the query; use `currentUser.tenant` for GET and POST through one gate; internal users only; validate `extensionId` is an extension installed for the caller's tenant before building the Redis key. Cross-tenant debugging, if wanted, is a separate platform-admin feature with explicit target-tenant authorization (not built here). The current unit test that demonstrates the vulnerability is rewritten.

### Collaboration persistence credential
- Remove the Compose fallback; add `collab_persist_api_key` (and `HOCUSPOCUS_JWT_SECRET`, which Compose does not currently pass to either service although ticket and document tokens need it) to `scripts/generate-secrets.sh` and the CE/EE compose secrets; constant-time compare and known-dev-value rejection in the persist route; body size / UUID validation; production startup failure in Hocuspocus; a documented and tested rotation step for existing Compose installs (generate-secrets.sh or a sibling script regenerates an empty or known-development value; T026); explicit numeric caps on body, Yjs update and resulting document; removal of the `sebastian123` Redis fallback. Helm already generates a random 64-character value; confirm.

### Authenticated document rooms
- New mint route (modelled on `tickets/[id]/live-token`) authorizes the user against the document with the existing document access rules, then signs a <=5 minute HS256 token with audience/scope, tenantId, documentId, userId, jti.
- Hocuspocus verifies it and rejects unrecognized room types. `CollaborativeEditor` fetches a token (refreshing on reconnect); `syncCollabSnapshot` (server-side provider) mints its own in-process.
- The `tenantId` query parameter stops being an input to authorization.

## UX / UI Notes

No new screens. Existing installer panel behavior is unchanged for authorized users; unauthorized users see the standard forbidden error. Extension iframes keep working through the bridge; the loading/ready flow is unchanged. Collaborative editor shows its existing connection-status states; a token-fetch failure surfaces as the existing disconnected state.

## Data / API / Integrations

- New tenant-scoped staging table (if the staging-record approach is adopted) with a migration; Citus considerations above.
- New route `GET /api/documents/[id]/live-token` (name to be confirmed against route conventions) and an OpenAPI/route-inventory entry if the repo's inventory contracts require one.
- Changes to the `/v1/execute` contract: auth header required; possibly a registry lookup on the runner side.
- No change to the extension manifest format. Signature input moves from "text only" to a verifiable detached signature over the digest.

## Security / Permissions

- Publishing and abort require an authenticated MSP principal with `extension:write`; debug stream requires `extension:read` in the caller's own tenant; document rooms require a token minted after document authorization; runner and persist endpoints require service credentials.
- Error responses stay generic (no key material, no existence oracle across tenants).

## Ordering and risk notes

- **Runner enforcement must land after every caller sends the token** (gateway fetch, scheduler, shared backend), otherwise all extension execution returns 401. Ship callers first; enforce second; then remove the default token.
- **Removing `x-alga-admin` breaks the SDK/CLI publish flow and docs** until they send a real API key resolving to a principal with `extension:write`. API keys that previously worked "by header" need `extension:write` on their user.
- **Document-room tokens: deploy order.** Hocuspocus and the web app are deployed independently; ship the mint route and client first (Hocuspocus still accepts the old shape for one release only if an explicit, time-boxed flag is set and off by default in production), then switch the gate. Rolling clients with cached bundles will fail to connect until they reload; acceptable and should be called out in release notes.
- **Secret rotation.** Changing `COLLAB_PERSIST_API_KEY` requires restarting server and Hocuspocus together; existing Compose installs need a rotation step because the old value is public.
- **Iframe sandbox change** can break extensions that depended on same-origin storage or cookies; the apiproxy bridge is the supported channel. Test with the sample extensions. Opaque origin means no `localStorage`/`sessionStorage` in the frame; document this for extension authors.
- **Signature verification** may reject bundles previously accepted by the stub when a trust bundle is configured; installs without a trust bundle are unaffected.
- **Staging key-shape change** invalidates in-flight uploads at deploy time; TTL cleanup bounds orphans.

## Rollout / Migration

- Single PR where feasible; if split, order: (1) bounded extractor + publisher gate + SDK/doc updates, (2) runner callers then runner enforcement, (3) debug stream, (4) iframe, (5) collab tokens + secrets. Each step is independently safe.
- Migration: staging table only (if adopted). No data backfill.
- Follow the [credential rotation and deployment sequence](REVIEW.md#rollout-and-rotation) before enabling the new runner and collaboration gates.

## Open Questions

1. Which signature algorithm(s) and trust-anchor format to support first (the env var `SIGNING_TRUST_BUNDLE` is currently an opaque string)?
2. Cross-tenant registry namespace: may a tenant add a version to an extension whose (name, publisher) was first created by another tenant? Default proposed: no.
3. Does the runner resolve install authority itself (registry lookup per request, cached) or verify the gateway's context against a signed assertion from the gateway? Either satisfies the finding; the former is simpler.
4. Is a dedicated extension-UI domain available for hosted environments, or is the sandbox-without-same-origin path the permanent fallback for path-hosted deployments?
5. Is read-only vs read-write scope needed in document room tokens (Hocuspocus `readOnly` connection config)?
6. Is cross-tenant debug streaming a real need (platform support)? If so it is a separate, explicitly authorized feature.

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is implemented with a regression test that fails without the fix, or closed with pinned code evidence that the finding is not real (`verifyFirst` features re-confirmed first).
- No request header, query parameter or room-name segment is used as authority for tenant, admin status, or room access in the touched code paths.
- An unauthenticated or wrong-tenant caller cannot upload, finalize, abort, execute on the runner, read another tenant's debug stream, join a document room, or call the persist endpoint, each proven by a test.
- A zstd expansion bomb is rejected within the configured caps without exhausting memory.
- A signed-required bundle with a missing or invalid signature is rejected with no registry or canonical-storage side effects.
- Extension iframes in Docker mode no longer carry `allow-same-origin` (or are on a dedicated untrusted origin) and the bridge validates by source window.
- Compose files contain no default value for the persist credential; production startup fails when it or the JWT secret is missing or a known development value.
- Runner idempotency cache lookup occurs only after authentication and routing/context validation (T024, T025); caller-supplied content hash, version and install ids never override registry-resolved values (T013); document-room tokens without a valid userId are rejected (T019); client-portal users are refused on the mint endpoint unless the document is shared with them (T020); the Compose rotation step is tested (T026).
- Existing tests that encoded the vulnerable behavior (`route.test.ts` tenant override, finalize integration test headers, hocuspocus `bypass` expectations) are updated.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `a6a08c7c-e56e-508f-a16e-c308f9f036d3` | Security: authz in POST (finalize route admin header + zstd bomb) | #4227 |
| `67f21906-4a45-5aad-8cf6-73b26173653c` | Security: tenant-scoping in assertAccess (debug stream) | #4227 |
| `208ccd64-1f5d-5664-a746-cc5fc26dedcc` | Security: authz in POST (upload-proxy spoofable headers) | #3737 |
| `b916e68f-d723-553b-b869-a36b8b692340` | Security: 2 findings in server.rs (runner execute auth; global idempotency) | #3737 |
| `f1880db2-8437-52e7-888e-b15ed16b6deb` | Security: xss in DockerExtensionIframe | #3737 |
| `b50481d4-a8c9-5441-b8b5-4769a63ec50b` | Security: crypto in finalizeUploadInternal (stub signature) | #3737 |
| `edc21b7a-3001-5724-ad81-4c48417e7dd1` | Security: secrets in POST (collab persist default key) | #3689 |
| `b76b45a4-9799-597e-b7c2-39777561ad33` | Security: authz in validateDocumentRoomAccess | #3689 |

`source-findings.md` in this folder is the verbatim copy of every source card and must not be edited.
