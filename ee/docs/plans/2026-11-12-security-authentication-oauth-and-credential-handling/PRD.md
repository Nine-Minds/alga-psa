# PRD — Harden authentication, OAuth state/consent and user credential handling

- Slug: `2026-11-12-security-authentication-oauth-and-credential-handling`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`; reuse existing shared helpers/components rather than adding near-duplicates.

## Summary

One consolidated security project covering 17 follow-up findings from earlier security reviews. They share a single theme: the authentication and delegated-consent boundary (password sign-in, second factor, session policy, one-time tokens, OAuth callbacks, MCP OAuth) accepts attacker-influenced input that should have been bound to a server-side, authenticated, single-use context, and several user actions return credential material (password hashes, TOTP seeds) to the browser.

The fix is deliberately mechanism-first: six small shared mechanisms (A-F below) are introduced or reused, and each finding is then closed by applying the mechanism at its site. The verbatim source findings are preserved in `source-findings.md` (do not edit); `features.json` has one feature per finding (plus a few extra features for shared mechanisms and sibling sites named inside a finding).

## Problem

1. **Second factor and SSO session policy fail open.** Known-device 2FA skipping trusts the User-Agent header; sessions minted after the Require-SSO cutoff survive, including for users who are no longer eligible break-glass subjects.
2. **OAuth consent and callbacks are not bound to the initiating user and an exact origin.** MCP consent is reachable cross-origin with credentialed CORS; the Google email, Entra Direct and calendar callbacks accept forgeable or transferable state; several callbacks post tokens or other results to `window.opener` with target origin `*`.
3. **Single-use tokens are not single-use under concurrency** (portal-domain one-time token, MCP authorization code, and the same shape in MCP refresh rotation).
4. **Token signing key falls back to the literal string `default`**, so default deployments accept forged registration/password-reset tokens.
5. **Role assignment and password change ignore privilege and act-as.** A user holding only `user:update` can assign themselves Admin; an act-as principal lacking `user:admin` can reset another user's password.
6. **Credential material crosses response boundaries.** `getAllUsers`, the ticket-list `currentUser`, `getReportsToSubordinates` and both `updateClientUser` actions return full `users` rows including `hashed_password` and `two_factor_secret`.
7. **Preference actions accept an arbitrary `userId`**, allowing read/overwrite of a peer's preferences.
8. **Calendar provider update lets an owner write sync/webhook/delta-link values** that the adapter then requests with the stored bearer token (SSRF plus token disclosure).

Every finding is a judgment with evidence, not proof. Main has moved since the findings were written; see `SCRATCHPAD.md` for the per-finding status check done while planning (all were still present on `main` at planning time).

## Goals

- Close every finding in `features.json`, each either fixed with a failing-without-the-fix regression test, or refuted with a recorded, file:line-cited reason.
- Introduce the shared mechanisms once so future OAuth flows, one-time tokens and user-returning actions get the safe behavior by default.
- No credential material (hashes, TOTP secrets, OAuth tokens, authorization codes) leaves the server except through an explicit, purpose-built path.
- Do not break legitimate callers: manager self-service reporting-chain reads, break-glass login, client-portal admin flows, Teams iframe deployments, MCP clients using PKCE.

## Non-goals

- Redesigning the permission catalog or role model beyond the assignment policy.
- Adding metrics, audit-log or rollout-flag features not required to fix a finding.
- Changing how legitimate internal code (password verification, MFA, session checks) reads full user rows; only response boundaries change.
- Third-party OAuth provider changes (Microsoft, Google) beyond what the callbacks send to the browser.

## Users and primary flows

- MSP administrators connecting email, calendar and Entra integrations through popup OAuth.
- MSP users signing in with password and TOTP, or SSO under a Require-SSO policy (including break-glass users).
- Client-portal administrators managing portal users; client portal users arriving via portal-domain handoff.
- MCP clients (CIMD clients with PKCE) completing consent and token exchange.
- API key and act-as service principals calling user/role/password endpoints.

## Shared mechanisms (design)

### A. Signed single-use OAuth state
Generalize the existing Microsoft email state module (`packages/integrations/src/utils/email/microsoftEmailOAuthState.ts`: HMAC-signed `base64url(payload).signature`, TTL, atomic nonce consume, `purpose`) into a provider-agnostic helper. Payload binds tenant, initiating user id, purpose, record id (provider/connection), client id and canonical redirect URI. Callbacks must: verify signature and expiry, atomically consume the nonce, require the current session's tenant and user to equal the bound initiator, re-check the required permission and record ownership/type immediately before persistence. Used by Google email, Entra Direct and the Microsoft/Google calendar flows (F001, F028, F030, F036).

### B. Opener messaging
One helper that renders the callback page's script: payload is a minimal status object (success/error, provider id; the type forbids token/code/state fields), posted to the configured application origin, never `*`. A matching receiver predicate requires `event.origin` and `event.source` to equal the popup the page opened. Replaces four inline copies (Microsoft email, Google email, Microsoft calendar, Google calendar) and the settings-form listeners (F002, F024, F029, F031).

### C. Atomic single-use consume
One pattern/helper: a single conditional `UPDATE ... SET consumed_at = now WHERE <key> AND consumed_at IS NULL AND expires_at > now RETURNING *`; success only when exactly one row is returned. Used for portal-domain OTTs, MCP authorization codes and MCP refresh rotation. Concurrency tests use independent connections (F003, F021, F034, F035).

### D. Role-assignment policy
One function through which every role-set mutation passes (`policyActions.assignRoleToUser`, `roleActions.assignRoleToUser`, `UserService.assignRoles`): `security_settings:update` for unrestricted assignment; delegated assignment requires the role's effective permissions to be a subset of the actor's assignable authority; self-assignment that increases effective permissions is categorically rejected. `getRoles` stops listing privileged roles to callers who cannot assign them (F004, F017-F020).

### E. Context-aware authorization subject
Service-layer checks take a subject = effective user + via principal and use the same intersection semantics as `hasApiContextPermission`, instead of reducing the API context to `context.user`. Applied to `UserService.changePassword` and role assignment (F005, F013).

### F. User response projection
Use the existing central allow-list (`USER_RESPONSE_FIELD_NAMES`, `sanitizeUserForResponse` in `packages/types/src/lib/userResponse.ts`) at every browser/server-action/RSC boundary; add a thin helper that projects mutation results (select allow-listed columns in `returning()`) so `returning('*')` cannot reach a response. Do not add a parallel deny-list (F006, F010-F016).

## Per-area fix approach

### 1. Password login second factor and SSO session policy (F007, F008)
- Remember-device: mint a high-entropy token only after successful TOTP, store only its hash server-side bound to tenant+user with expiry and revocation, deliver in an HttpOnly Secure cookie; User-Agent stays as display metadata. `completePasswordLoginSecondFactor` must not skip on UA match. Existing known-device UX should be preserved by issuing the token on the first successful TOTP when the tenant allows skipping.
- Session policy: while Require SSO is on, every internal credentials session is rejected unless the user is currently an eligible break-glass subject (admin, active, 2FA-enabled), using the same live predicate as password login. Remove the post-cutoff exception (the current test at `authPolicy.test.ts` that asserts post-cutoff survival must be inverted). Re-check on session validation so a stale-cache replica cannot create a surviving session.

### 2. MCP OAuth authorization server (F009)
Authorize GET/POST become same-origin-only (no reflected Origin, no Allow-Credentials); the consent form carries a CSRF token bound to the session and validated with an Origin check; token-endpoint CORS is scoped separately and explicitly. Be careful that `/api/mcp` and discovery/token endpoints legitimately need CORS for browser-based MCP clients; only the authorize pair is tightened.

### 3. User credential material (F006, F010-F016)
Project at the boundary. Trace internal consumers of `getCurrentUser`/`getUserWithRoles`/`User.getAll` before changing their contracts: authentication, password change and MFA need the full row, so prefer sanitizing at action/page boundaries (or adding explicit safe variants) over changing the model. Keep the existing `getTicketById`/`getConsolidatedTicketData`/team-member fixes intact. Canary-user tests recursively scan results for sensitive keys and seeded canary values.

### 4. Act-as principals, role assignment, preferences (F005, F013, F017-F020, F025-F027)
See mechanisms D and E. Preference actions drop the `userId` argument and use the authenticated user; update every call site (including `useUserPreference`). A separate explicit-permission action is created only if cross-user administration is found to be needed.

### 5. Single-use tokens and codes (F021, F034, F035)
Mechanism C. For MCP codes a losing claimant follows the existing replay policy (revoke the grant). F035 (refresh-token rotation) was not named in a source finding; it is the same shape on the same file and is marked verify-first.

### 6. Token signing key (F022, F023)
Read the generated token secret via the secrets provider, throw when missing/empty (no `default` fallback), validate at startup, fix Helm wiring (`SECRET_KEY` is rendered empty from an undefined value while `TOKEN_SECRET_KEY` is generated), and, as an operator step, rotate the secret and invalidate outstanding registration/reset tokens. Check other deployment descriptors (compose, appliance) for the same wiring.

### 7. OAuth callbacks (F024, F028-F031, F036)
Mechanisms A and B. Email Microsoft already has signed state; its remaining defect is the opener payload. Google email, Entra and calendar need signed state, initiator/session binding and re-authorization at persistence time.

### 8. Calendar provider update and delta links (F032, F033)
Remove sync/webhook/credential fields from the user-writable DTO (`vendorConfig: any`), keeping them writable only by adapter/maintenance code paths; validate delta/next links against the configured Graph HTTPS origin and path and attach the bearer only after the same-origin check.

## Ordering and risk notes

- This is one coherent PR delivering shared mechanisms A-F plus their application sites in every area; implement the mechanisms first, then apply them area by area within that same PR.
- Token key (F022/F023): enforcing a non-empty secret can break deployments that relied on `default`; the Helm change and a clear startup error must ship together, and operators must rotate the key (invalidating in-flight reset/registration links).
- Remember-device change logs out the "known device" convenience once; users re-enter TOTP and receive a token. Existing session rows' `device_fingerprint` stays as display metadata.
- Require-SSO change can lock out users if the break-glass predicate is wrong; the save-time guard already requires eligible break-glass users, so reuse that exact predicate.
- Role policy may reject delegated assignments some tenants rely on; confirm UI role pickers and the `getRoles` consumers before restricting.
- OAuth state changes invalidate in-flight authorizations at deploy time (10 minute TTL); acceptable.
- Callback payload minimization must be checked against every opener listener (only success is consumed today for Microsoft email).
- Migrations: none expected except possibly a remember-device table (or reuse of `user_sessions`/a new hashed-token table) and a nonce store for Entra/calendar if Redis-backed state is not reused. Citus: if a table is added, distribute per `citus-migration-gotchas`.

## Acceptance criteria (definition of done)

- Every feature in `features.json` is either implemented with a regression test that fails without the fix, or closed with recorded evidence that it is not real (feature left in place, `verifyFirst` items re-confirmed first).
- ClientUserDetails renders and saves with the sanitized updateClientUser DTO (T027).
- Entra callback records the verified initiator/session user as connection creator, never state.userId (F036/T018).
- Preference actions take no userId; no cross-user preference action is created (a future one needs a dedicated permission and target authorization) (F025/T013).
- authPolicy.test.ts:196-200 is inverted so post-cutoff credentials sessions are rejected unless the user is a currently eligible break-glass subject (F008/T002).
- Recursive canary assertions show no `hashed_password`/`two_factor_secret` in `getAllUsers`, ticket-list `currentUser`, `getReportsToSubordinates` and both `updateClientUser` results.
- Concurrent consume tests (independent DB connections) show exactly one winner for portal-domain OTT, MCP code and refresh rotation.
- No OAuth credential, authorization code or raw state is posted to a browser opener; messages target an exact origin.
- Forged, replayed, expired or cross-user OAuth state is rejected for Google email, Entra and calendar flows.
- No code path signs or verifies tokens with `default`; Helm renders a non-empty bound secret.
- Smoke test recorded (card 1403e09c): Settings > Teams and /msp/tickets exercised in a running build with seeded canary credential users; actual action and RSC responses inspected for `hashed_password`, `two_factor_secret` and the canary values; the exact tested git revision is recorded in `SCRATCHPAD.md` (T021).
- Regression proof for the credential-leak features uses real behavioral tests (real action invocations, recursive scans); source-string or import-presence tests are explicitly not accepted as proof. Each sibling action (`getAllUsersBasic`, `findUserById`/`getUserById`, `getUserWithRoles`, `getMultipleUsersWithRoles`) has its own canary test (T020).
- Act-as principals with `user:update` but without the role-assignment authority are rejected by `UserService.assignRoles` (T022).
- Google email state bound to a different client id, and calendar callbacks after a provider-ownership change between initiation and callback, are rejected (T023, T024).
- The MCP token endpoint (and discovery endpoints needed by browser clients) retains its intended explicit CORS after the authorize pair is tightened, and the authorize pair does not have it (T025).
- After signing-secret rotation, tokens signed with the old key or with `default` are rejected (T026).
- The summary of evidence per finding (fixed with test, or refuted with file:line) is recorded for the human review guide.

## Source cards

| Card id | Original title | Original PR / origin |
| --- | --- | --- |
| 44180954-7128-52b2-bd81-5b59d1ffadc6 | Security: authz in completePasswordLoginSecondFactor | PR 3795 review |
| ecf4a821-1e26-5ce7-8116-2ccf2b99f5f1 | Security: authz in isPasswordSessionRevokedByPolicy | PR 3795 review |
| 6bbbce93-e160-5c47-9fe7-cd65945c95af | Security: csrf in POST | PR 4101 review |
| 50eafcd5-0a4c-58fc-ac69-2f910a738405 | Security: secrets in updateClientUser | PR 4054 review |
| 7f1623ce-2c13-5f9f-aa87-0f69ba6f2c34 | Security: secrets in getReportsToSubordinates | PR 4054 review |
| 3865eda2-5dbb-5cc8-9733-8cd4675fa599 | Security: authz in changePassword | PR 4075 review |
| 1403e09c-448c-45bf-810e-7f78ee0429cb | Security: credential leaks in getAllUsers and ticket-list currentUser | Follow-up to getTicketById card, PR 4054 (free-form) |
| e41a756c-8111-5e44-91a7-18bfe617c132 | Security: authz in assignRoleToUser | PR 4236 review |
| 36f856fc-9859-53e5-aebe-87c70e3ef09f | Security: authz in consumePortalDomainOtt | PR 4223 review |
| 9e3c6824-c888-537a-9dcf-43ce884506e8 | Security: crypto in getSecretKey | PR 4223 review |
| 6042b6f9-e73e-54ea-a80d-38f40f91b339 | Security: secrets in GET (Microsoft email callback) | PR 4218 review |
| c1ce38ff-b71f-547c-857d-285b5ed6c6bc | Security: authz in setUserPreference | PR 4217 review |
| 26f15fd1-2203-527f-bb70-aef5e28bd4be | Security: authz in GET (Google email callback) | PR 3809 review |
| b8417388-ee50-5247-ab6d-464fab0bb752 | Security: csrf in initiateCalendarOAuthImpl | PR 3809 review |
| 79d6c905-ba3f-5012-8461-b06965800ead | Security: ssrf in updateCalendarProviderImpl | PR 4228 review |
| bd46c9d1-bcf0-5107-80cf-8e12012a4968 | Security: authz in consumeAuthCode | PR 4070 review |
| e3df1589-e229-55f7-aab8-4a0e24a46840 | Security: authz in GET (Entra callback) | PR 3809 review |

(All source PRs are in the Nine-Minds/alga-psa repository; full text and evidence are in `source-findings.md`.)

## Open questions

- Does any tenant-facing flow legitimately need cross-user preference administration (decides whether a separate permissioned action is created)?
- Should delegated role assignment remain supported at all, or be limited to `security_settings:update` holders?
- Where should the remember-device token be stored (extend `user_sessions` vs. a dedicated hashed-token table) and what is its default lifetime?
- Which MCP endpoints need CORS for browser-based clients after the authorize pair is tightened?
