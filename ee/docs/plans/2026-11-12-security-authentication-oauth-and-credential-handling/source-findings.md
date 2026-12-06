# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `44180954-7128-52b2-bd81-5b59d1ffadc6`: Security: authz in completePasswordLoginSecondFactor

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3795** · merge `9a4b823e86e0` · review card `381fc5c3-6829-57d8-bf5a-b84b4582e60a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `packages/auth/src/lib/passwordLoginGate.ts:136-136` (`completePasswordLoginSecondFactor`)
   - Check: Spoofing a User-Agent bypasses tenant-enforced TOTP on a known device
   - Fingerprint: `packages/auth/src/lib/passwordLoginGate.ts#completePasswordLoginSecondFactor`

   **Evidence**
   When known-device skipping is enabled, completePasswordLoginSecondFactor hashes the request's attacker-controlled User-Agent and skips TOTP if any live session has the same fingerprint (packages/auth/src/lib/passwordLoginGate.ts:136-148). generateDeviceFingerprint contains only browser, version, OS, and device fields parsed from that header, with no device secret or possession proof (packages/auth/src/lib/deviceFingerprint.ts:35-54). UserSession.isKnownDevice merely matches that deterministic value for the user against an unrevoked session (packages/db/src/models/UserSession.ts:355-368). An attacker who knows the password can replay or guess the victim's common browser User-Agent and obtain a session without the authenticator code; missing-code attempts do not call onInvalidCode, allowing candidate User-Agents to be tried without consuming the TOTP failure budget (packages/auth/src/lib/passwordLoginGate.ts:157-169). The PR did not originate the UA-only fingerprint, but it moved that mechanism into the new shared gate and made it capable of satisfying tenant-enforced 2FA.

   **Suggested fix**
   Replace User-Agent recognition with a high-entropy remember-device token stored in an HttpOnly secure cookie and hashed server-side, bound to tenant and user with expiry and revocation. Mint that token only after successful TOTP; retain User-Agent solely as display metadata.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ecf4a821-1e26-5ce7-8116-2ccf2b99f5f1`: Security: authz in isPasswordSessionRevokedByPolicy

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3795** · merge `9a4b823e86e0` · review card `381fc5c3-6829-57d8-bf5a-b84b4582e60a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `packages/auth/src/lib/authPolicy.ts:247-247` (`isPasswordSessionRevokedByPolicy`)
   - Check: SSO-required mode preserves password sessions created after its cutoff
   - Fingerprint: `packages/auth/src/lib/authPolicy.ts#isPasswordSessionRevokedByPolicy`

   **Evidence**
   A password attempt evaluates policy before session creation (packages/auth/src/lib/passwordLoginGate.ts:78-82). Enabling Require SSO revokes only credential sessions already present in the transaction (packages/auth/src/lib/authPolicyStore.ts:248-273), while other replicas may continue returning a cached off-policy for 15 seconds (packages/auth/src/lib/authPolicyStore.ts:26,55-58,66-70). An attacker with a valid password can race activation—or hit a stale replica—then receive a credentials token whose auth_issued_at is stamped after the cutoff (packages/auth/src/lib/nextAuthOptions.ts:2143-2145). isPasswordSessionRevokedByPolicy accepts every non-break-glass credentials token at or after the cutoff (packages/auth/src/lib/authPolicy.ts:247-254), explicitly covered by packages/auth/src/lib/authPolicy.test.ts:196-200, so the bypass survives cache refresh instead of being revoked. The same predicate preserves listed break-glass sessions without checking current admin/2FA/active eligibility, and a removed break-glass session minted after the cutoff also survives. The merged PR introduced this session-authorization model.

   **Suggested fix**
   While Require SSO is active, reject every internal credentials session unless the user is currently an eligible break-glass subject. Make session validation use the same live eligibility predicate as password login, and remove the post-cutoff credentials exception; alternatively use a policy version validated atomically when the session is inserted, including cache-safe invalidation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6bbbce93-e160-5c47-9fe7-cd65945c95af`: Security: csrf in POST

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4101** · merge `06fc553411e6` · review card `b67c059b-ec20-5bbf-b024-fe38183d09b6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **csrf** · critical — `server/src/app/api/mcp/oauth/authorize/route.ts:97-97` (`POST`)
   - Check: Credentialed wildcard CORS permits silent MCP OAuth consent and victim-token issuance
   - Fingerprint: `server/src/app/api/mcp/oauth/authorize/route.ts#POST`

   **Evidence**
   The supported Teams iframe mode changes the session cookie to `SameSite=None; Secure` (`packages/auth/src/lib/session.ts:134-159`). Global middleware reflects any Origin, enables credentials, and permits GET/POST requests (`server/src/middleware.ts:25-53`); `/api/mcp` is explicitly exempted from the API-key gate (`:197-200`, `:601-603`). An attacker page can credentialed-fetch the authorization GET using its own CIMD client, redirect URI, and PKCE challenge, then read the consent HTML and its hidden server-HMAC `signed_request` (`server/src/app/api/mcp/oauth/authorize/route.ts:56-74`). It can credentialed-POST that value with `decision=approve`; the route and `completeAuthorize` rely only on the ambient session and signed blob, with no Origin or CSRF check (`route.ts:97-110`; `ee/server/src/lib/mcp/oauth/authServer.ts:224-266`). The resulting code is redirected to the attacker, who knows the PKCE verifier and exchanges it for access and refresh tokens representing the victim. The merged PR did not introduce this; the investigation found it elsewhere in the MCP authentication boundary.

   **Suggested fix**
   Make the authorization GET and POST same-origin-only, remove permissive credentialed CORS from them, and require an Origin-validated CSRF token bound to the current session for consent decisions. Scope any necessary token-endpoint CORS separately to explicitly allowed behavior.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `50eafcd5-0a4c-58fc-ac69-2f910a738405`: Security: secrets in updateClientUser

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4054** · merge `9f8bc3695554` · review card `34172b87-dce9-5427-a965-9e3e393aea99`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `packages/client-portal/src/actions/client-portal-actions/clientUserActions.ts:465-465` (`updateClientUser`)
   - Check: Updating a portal user returns that user's password hash and TOTP seed
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/clientUserActions.ts#updateClientUser`

   **Evidence**
   assertCanManageClientUser allows a client administrator to manage another portal user in the same company (packages/client-portal/src/actions/client-portal-actions/clientUserActions.ts:220-273). updateClientUser performs the allowed update but uses returning('*') and sends the raw row back to the caller (406-474), including hashed_password and two_factor_secret. The client UI invokes this action and stores the returned object (packages/client-portal/src/components/settings/ClientUserDetails.tsx:160-182), so a normal profile save exposes the target user's credentials in the browser. A duplicate raw return exists in packages/portal-shared/src/actions/portalInvitationActions.ts:1236-1270. This vulnerability was found elsewhere and was not introduced by the PR.

   **Suggested fix**
   Have both update actions return the shared sanitized user DTO, preferably by centralizing user mutation result projection so returning('*') cannot cross a response boundary.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7f1623ce-2c13-5f9f-aa87-0f69ba6f2c34`: Security: secrets in getReportsToSubordinates

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4054** · merge `9f8bc3695554` · review card `34172b87-dce9-5427-a965-9e3e393aea99`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `packages/user-composition/src/actions/userQueryActions.ts:170-170` (`getReportsToSubordinates`)
   - Check: Managers can retrieve subordinates' password hashes without user-read permission
   - Fingerprint: `packages/user-composition/src/actions/userQueryActions.ts#getReportsToSubordinates`

   **Evidence**
   When managerUserId is omitted, getReportsToSubordinates targets the caller and deliberately skips the user:read requirement (packages/user-composition/src/actions/userQueryActions.ts:149-163). It then selects and returns users.* for every subordinate (165-175). An internal manager with a custom role lacking directory-read authority can therefore retrieve each subordinate's hashed_password and two_factor_secret. This was not introduced by the PR; it was found by following the same raw-user-row pattern elsewhere.

   **Suggested fix**
   Preserve the existing reporting-chain authorization but project only USER_RESPONSE_FIELD_NAMES and sanitize every returned row.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3865eda2-5dbb-5cc8-9733-8cd4675fa599`: Security: authz in changePassword

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4075** · merge `ee98059053eb` · review card `2c5f58ab-01c8-58ce-a649-dab5a6ad7032`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/users/src/services/UserService.ts:621-621` (`changePassword`)
   - Check: Act-as principals can bypass the admin check and reset another user's password
   - Fingerprint: `packages/users/src/services/UserService.ts#changePassword`

   **Evidence**
   For X-Alga-Act-As requests, ee/server/src/lib/service-principals/boundary.ts:95-123 replaces context.user with the target human while retaining the service principal only in viaPrincipalUserId. ApiUserController correctly intersects user:update for both identities at server/src/lib/api/controllers/ApiUserController.ts:304-308, but then passes the context into UserService at lines 323-325. For a target other than the impersonated human, UserService.changePassword checks user:admin using only context.user at packages/users/src/services/UserService.ts:619-624 and writes the attacker-chosen password hash at lines 627-635. Thus a principal with allow-act-as and user:update, but without user:admin, can act as Admin A and PUT a new password for user B; choosing an administrative B yields an interactive account takeover. The merged PR did not introduce this defect; tracing its act-as authorization model exposed it. The required risk check returned no accepted risk for this fingerprint.

   **Suggested fix**
   Preserve the complete API authorization context through UserService and evaluate both user:update and user:admin with the same context-aware intersection mechanism used by hasApiContextPermission. Service-layer permission checks should accept an authorization subject containing the effective user and via principal, rather than reducing it to context.user.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `1403e09c-448c-45bf-810e-7f78ee0429cb`: Security: credential leaks in getAllUsers and ticket-list currentUser

High-severity security follow-up to card e8c7e2ad-a299-5f72-99b5-6f3a0665b71f (Security: secrets in getTicketById), PR https://github.com/Nine-Minds/alga-psa/pull/4054.

Confirmed by fetching origin/main on 2026-11-08 and inspecting revision 0dc0730dcd318c5283c454c4a2b9c7220a9e59b6. Both older leaks remain on main.

1. Settings > Teams exposes tenant users' credential material through getAllUsers.
- server/src/components/settings/general/TeamList.tsx:1,74-75 and TeamDetails.tsx:1,148 call getAllUsers from client components.
- packages/user-composition/src/actions/userQueryActions.ts:107-138 checks user:read and rejects client principals, then calls User.getAll and spreads each full row into the response alongside roles.
- packages/db/src/models/user.ts:79-100 selects users.* and returns the rows, including hashed_password and two_factor_secret. Tenant filtering and user:read do not make credential fields safe to serialize.

2. The MSP ticket list serializes the current user's own credential row.
- packages/user-composition/src/actions/userQueryActions.ts:12-14 re-exports getCurrentUser from @alga-psa/auth.
- packages/auth/src/lib/getCurrentUser.ts:53-60,120-121 returns the result of getUserWithRoles after an active-user check, without response sanitization.
- packages/db/src/lib/getUserWithRoles.ts:34-37,65 selects users.* and spreads the entire row alongside roles/clientId.
- server/src/app/msp/tickets/page.tsx:59,368-371 passes that user directly as currentUser to MspTicketsPageClient, a use-client component (packages/msp-composition/src/tickets/MspTicketsPageClient.tsx:1).

Required outcome:
- Apply a shared allow-listed user-response contract at browser/server-action boundaries, using the existing central sanitizer/projection mechanism instead of separate ad hoc deny-lists.
- Preserve legitimate internal authentication/password/MFA use of credential-bearing data. Trace those consumers before changing internal model/auth return contracts.
- Ensure getAllUsers responses and ticket-list currentUser props contain no credential material; preserve required names, identifiers, roles, assignment/avatar fields, tenant isolation and authorization.
- Review sibling user-composition response actions using full user rows (getAllUsersBasic, findUserById, getReportsToSubordinates) for the same boundary problem and cover shared serialization paths where implicated.
- Keep the existing getTicketById/getConsolidatedTicketData/team-member fixes intact.

Acceptance:
- Behavioral regression tests with credential-bearing canary users fail before the fix and pass after it. Recursively assert no sensitive keys or canary credential values in getAllUsers results and the ticket-list currentUser payload.
- Confirm intended safe profile/role fields still reach the UI, denied/client callers remain denied where appropriate, and internal auth flows remain functional.
- Smoke-test Settings > Teams and /msp/tickets, inspect actual action/RSC responses for hashed_password, two_factor_secret and seeded canaries, and record the exact tested revision.
- Do not use source-string/import-presence tests as the regression proof.

Main evidence: https://github.com/Nine-Minds/alga-psa/blob/0dc0730dcd318c5283c454c4a2b9c7220a9e59b6/packages/user-composition/src/actions/userQueryActions.ts#L107
https://github.com/Nine-Minds/alga-psa/blob/0dc0730dcd318c5283c454c4a2b9c7220a9e59b6/packages/db/src/lib/getUserWithRoles.ts#L34
https://github.com/Nine-Minds/alga-psa/blob/0dc0730dcd318c5283c454c4a2b9c7220a9e59b6/server/src/app/msp/tickets/page.tsx#L371

---

## Source card `e41a756c-8111-5e44-91a7-18bfe617c132`: Security: authz in assignRoleToUser

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4236** · merge `fc4588798fd3` · review card `59d5c9c2-64fc-530b-9add-4f9405a441d0`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/auth/src/actions/policyActions.ts:432-432` (`assignRoleToUser`)
   - Check: Delegated user managers can assign themselves the Admin role
   - Fingerprint: `packages/auth/src/actions/policyActions.ts#assignRoleToUser`

   **Evidence**
   An authenticated MSP user holding only user:update can call getRoles(), which exposes every tenant role without an authorization check (packages/auth/src/actions/policyActions.ts:345-350), obtain the MSP Admin role ID, and invoke assignRoleToUser with their own user ID. The mutation checks only user:update (lines 429-438), verifies tenant membership and portal compatibility (lines 423-464), then inserts the requested user_roles row without checking whether the assigned role exceeds the caller's privileges or whether this is self-elevation (lines 466-468). MSP Admin is compiled with every MSP-scoped catalog permission (server/migrations/utils/permissions/roleGrants.cjs:39,115-118), producing full tenant-administrator access. Equivalent unrestricted assignment paths exist in packages/users/src/lib/roleActions.ts:73-119 and packages/users/src/services/UserService.ts:741-782. The merged PR did not introduce this defect; the investigation found it elsewhere while tracing how default Admin grants reach users.

   **Suggested fix**
   Route every role-set mutation through one shared role-assignment authorization policy. Require security_settings:update for unrestricted assignment; if delegated assignment remains supported, enforce that the assigned role's effective permissions are a subset of the caller's assignable authority and categorically reject self-assignment that increases effective permissions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `36f856fc-9859-53e5-aebe-87c70e3ef09f`: Security: authz in consumePortalDomainOtt

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4223** · merge `360ac1dee182` · review card `70656f98-702f-5889-beb1-a4daa61fa3a4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/auth/src/lib/PortalDomainSessionToken.ts:289-289` (`consumePortalDomainOtt`)
   - Check: Portal-domain one-time tokens can be consumed concurrently more than once
   - Fingerprint: `packages/auth/src/lib/PortalDomainSessionToken.ts#consumePortalDomainOtt`

   **Evidence**
   The investigation found this elsewhere in the admin-backed portal handoff path restored by PR #4223; the PR did not introduce it. `consumePortalDomainOtt` first reads and checks `consumed_at` (`packages/auth/src/lib/PortalDomainSessionToken.ts:253-287`), then performs an unconditional update by row ID (`packages/auth/src/lib/PortalDomainSessionToken.ts:289-295`). Under PostgreSQL's normal read-committed isolation, two concurrent requests can both read the token as unused; the second update waits for the first but still succeeds because its UPDATE has no `consumed_at IS NULL` condition. Both calls return the token record, and the public domain-session route consequently mints a valid authenticated session for each request (`server/src/app/api/client-portal/domain-session/route.ts:226-301`). An attacker who obtains a 90-second handoff token from URL leakage can race the legitimate browser so both attacker and victim receive sessions, defeating the token's single-use guarantee without visibly breaking the victim's login. Existing tests cover only sequential reuse, not concurrent transactions. The required risk check returned no accepted or same-file risks.

   **Suggested fix**
   Consume the token with one atomic conditional UPDATE scoped by token hash, portal-domain ID, `consumed_at IS NULL`, and `expires_at > now`, and issue a session only when exactly one row is returned. Add a behavioral database test using independent concurrent connections that proves only one consumer succeeds.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `9e3c6824-c888-537a-9dcf-43ce884506e8`: Security: crypto in getSecretKey

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4223** · merge `360ac1dee182` · review card `70656f98-702f-5889-beb1-a4daa61fa3a4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **crypto** · critical — `packages/auth/src/lib/tokenizer.tsx:12-12` (`getSecretKey`)
   - Check: Default deployments use a public JWT key, enabling forged password resets
   - Fingerprint: `packages/auth/src/lib/tokenizer.tsx#getSecretKey`

   **Evidence**
   The investigation found this elsewhere; PR #4223 did not introduce it. `getSecretKey` reads `SECRET_KEY` and falls back to the literal `default` when it is empty (`packages/auth/src/lib/tokenizer.tsx:9-12`). The Helm chart generates a random `TOKEN_SECRET_KEY` (`helm/templates/secret.yaml:130-133`) and mounts it separately, while setting `SECRET_KEY` from the undefined `crypto.secret_key` value (`helm/templates/deployment.yaml:659-667`; `helm/values.yaml:402-410`). Rendering the merged chart with `helm template pr4223 helm --set secrets.ALGA_AUTH_KEY=dummy` produced `name: SECRET_KEY` with `value: ""`, so the runtime uses `default`. An unauthenticated attacker can sign an HS256 JWT using `default` containing a victim's email and `user_type`, then submit it through the public password-reset page. `setNewPassword` accepts that token, locates the named account, and replaces its password without any further proof (`packages/auth/src/actions/useRegister.tsx:106-128`; `server/src/app/auth/password-reset/set-new-password/SetNewPasswordClient.tsx:130-140`). A local verification confirmed that a JWT signed with `default` is accepted with an arbitrary email and internal user type. The required risk check returned no accepted or same-file risks.

   **Suggested fix**
   Use the existing generated secret consistently, for example `getSecret('token_secret_key', 'TOKEN_SECRET_KEY')`, and throw if it is absent or empty instead of retaining a fallback. Remove the unused `SECRET_KEY` chart wiring or bind it to the generated secret, add startup validation, rotate the signing secret, and invalidate all outstanding registration/reset tokens.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6042b6f9-e73e-54ea-a80d-38f40f91b339`: Security: secrets in GET

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4218** · merge `c6b90f6be91c` · review card `a1a5a46c-7264-530d-a366-13bc3f12c64a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `server/src/app/api/auth/microsoft/callback/route.ts:146-146` (`GET`)
   - Check: OAuth callback sends mailbox tokens to a navigable opener without restricting its origin
   - Fingerprint: `server/src/app/api/auth/microsoft/callback/route.ts#GET`

   **Evidence**
   After persisting the Microsoft credentials, GET includes the access token, refresh token, authorization code, and state in its response payload (server/src/app/api/auth/microsoft/callback/route.ts:861-873). The callback sends that payload to window.opener using postMessage(payload, '*') (lines 111-167), and neither the route nor the application configuration sets Cross-Origin-Opener-Policy. A malicious site can open the authenticated Alga settings page in a child window, induce the victim to start Microsoft authorization, and then navigate that child WindowProxy back to the malicious origin while the OAuth popup is pending. The callback popup retains that WindowProxy as its opener, so the wildcard postMessage delivers the credentials to the attacker's document. The stolen refresh token has offline Mail.Read, Mail.Read.Shared, Mail.Send, and Mail.Send.Shared authority (shared/services/email/microsoftGraphEndpoints.ts:15-24). The legitimate receiver only inspects success and does not use any returned credentials (packages/integrations/src/components/email/MicrosoftProviderForm.tsx:449-465). The merged PR did not introduce this defect; the investigation found it in an adjacent Microsoft OAuth path.

   **Suggested fix**
   Do not place tokens, the authorization code, or state in the browser message; they have already been persisted server-side. Return only the minimal success/error status and send it to the configured application origin rather than '*'. The receiver should additionally require event.source to equal the popup it opened.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c1ce38ff-b71f-547c-857d-285b5ed6c6bc`: Security: authz in setUserPreference

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4217** · merge `8bb6383ee3d6` · review card `244f6eee-6a2e-5922-a757-56bcdbcd98a7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/user-composition/src/actions/userQueryActions.ts:457-457` (`setUserPreference`)
   - Check: Any authenticated tenant user can read and overwrite another user's preferences
   - Fingerprint: `packages/user-composition/src/actions/userQueryActions.ts#setUserPreference`

   **Evidence**
   The merged PR did not introduce this; it relies on these pre-existing preference actions. getUserPreference, getUserPreferencesBatch, and setUserPreference ignore the authenticated _user and accept an arbitrary userId (packages/user-composition/src/actions/userQueryActions.ts:398-474). withAuth only authenticates the caller and establishes their tenant context (packages/auth/src/lib/withAuth.ts:151-177), while UserPreferences.upsert merely verifies that the supplied target exists in that tenant (packages/db/src/models/userPreferences.ts:64-85). An authenticated caller who knows a peer UUID can therefore invoke setUserPreference(peerId, 'activitiesTableFilters', {types:{}}). The victim's hook loads that server value (packages/user-composition/src/hooks/useUserPreference.ts:111-123), the PR-updated filter state uses it directly (packages/user-activities/src/hooks/useActivityFilterState.ts:74-76), and ActivitiesTableFilters calls .includes on filters.types, crashing the page (packages/user-activities/src/components/filters/ActivitiesTableFilters.tsx:95-101). The getter actions similarly disclose any guessed preference key belonging to a peer.

   **Suggested fix**
   Make the self-service preference actions derive the user ID exclusively from the withAuth user and remove userId from their public arguments. If cross-user preference administration is genuinely required, expose it through a separate action with an explicit dedicated permission and target-user authorization. Apply the ownership rule consistently to single reads, batch reads, and writes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `26f15fd1-2203-527f-bb70-aef5e28bd4be`: Security: authz in GET

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3809** · merge `e84a06cb5263` · review card `7bae70df-3ba5-5d1e-880e-a26995065955`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/app/api/auth/google/callback/route.ts:101-101` (`GET`)
   - Check: Forged Google email OAuth state lets read-only users replace tenant mailbox credentials
   - Fingerprint: `server/src/app/api/auth/google/callback/route.ts#GET`

   **Evidence**
   Google OAuth initiation requires system_settings:create/update (packages/integrations/src/actions/email-actions/oauthActions.ts:39-47), but emits plain base64 state (lines 103-115 and 140-143). The callback decodes it without integrity, nonce, or freshness validation (server/src/app/api/auth/google/callback/route.ts:101-105), checks only that its tenant matches the current session (lines 116-134), and never verifies stateData.userId, permission, purpose, provider type, or ownership. A user with ticket_settings:read can obtain the provider ID, Google client ID, and redirect URI through getEmailProviders and its public projection (packages/integrations/src/actions/email-actions/emailProviderActions.ts:784-790,915-916; packages/integrations/src/actions/email-actions/toPublicProvider.ts:52-74,115-137), authorize an attacker-controlled Google account using forged state, and overwrite the chosen provider's access and refresh tokens and connected status (callback lines 210-235). The merged PR did not introduce this Google callback defect; comparison with its signed Microsoft email state machinery exposed the inconsistency.

   **Suggested fix**
   Use the signed, expiring, single-use state mechanism and relationship guard already used by Microsoft email. Bind tenant, initiating user, provider, purpose, client ID, and canonical redirect URI, then re-check update permission and provider ownership/type immediately before persistence.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b8417388-ee50-5247-ab6d-464fab0bb752`: Security: csrf in initiateCalendarOAuthImpl

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3809** · merge `e84a06cb5263` · review card `7bae70df-3ba5-5d1e-880e-a26995065955`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **csrf** · high — `ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts:198-198` (`initiateCalendarOAuthImpl`)
   - Check: Transferable calendar OAuth URLs allow consent phishing and token theft
   - Fingerprint: `ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts#initiateCalendarOAuthImpl`

   **Evidence**
   Calendar initiation verifies that the provider belongs to the caller (ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts:125-157), but its stored state omits the initiating user and expected opener origin (lines 198-224). The Microsoft and Google callbacks validate only the nonce and tenant/provider fields, without an authenticated Alga session or owner binding (Microsoft callback lines 143-227; Google callback lines 105-170). An authenticated tenant user can initiate OAuth for their own provider, open the returned authorization URL from an attacker-controlled page, and send that page to a victim. After the victim grants access, the callbacks persist the victim's grant into the attacker-owned provider (Microsoft lines 319-418; Google lines 251-316) and return the access and refresh tokens to whichever page opened the URL using postMessage with target origin '*' (Microsoft lines 82-87 and 441-454; Google lines 56-62 and 333-345). The requested Microsoft scopes include Mail.Read, Calendars.ReadWrite, MailboxSettings.ReadWrite, and offline_access (ee/packages/calendar/src/lib/utils/calendar/oauthHelpers.ts:34-39). The merged PR changed the Microsoft callback but did not introduce this shared, pre-existing state-binding flaw.

   **Suggested fix**
   Bind the server-side state to the initiating user, provider owner, callback purpose, and exact application origin. Require a matching authenticated session and re-check provider ownership before exchange and persistence. Return only status and provider ID to the opener, using an exact target origin; never send OAuth tokens through postMessage.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `79d6c905-ba3f-5012-8461-b06965800ead`: Security: ssrf in updateCalendarProviderImpl

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4228** · merge `8fa8b8c09978` · review card `b6810777-ce4e-5fb2-b22e-535193b2bd77`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **ssrf** · high — `ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts:357-357` (`updateCalendarProviderImpl`)
   - Check: Provider owners can poison Microsoft delta links for authenticated server-side requests
   - Fingerprint: `ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts#updateCalendarProviderImpl`

   **Evidence**
   This was found elsewhere in the touched calendar data flow; the merged PR did not introduce it. The authenticated update action accepts `vendorConfig: any` at ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts:42-48 and, after checking only provider ownership, forwards it wholesale at :353-357. CalendarProviderService explicitly permits caller-supplied `webhookSubscriptionId`, `webhookVerificationToken`, and `deltaLink` at ee/packages/calendar/src/lib/services/calendar/CalendarProviderService.ts:95-112 and persists them at :342-378. The owner can set attacker-chosen routing values and an absolute `deltaLink`, then POST a matching notification to the public Microsoft webhook. CalendarWebhookProcessor resolves those values and passes the stored link to `fetchDeltaChanges` at ee/packages/calendar/src/lib/services/calendar/CalendarWebhookProcessor.ts:361-412. MicrosoftCalendarAdapter uses that value directly as `requestUrl` at ee/packages/calendar/src/lib/services/calendar/providers/MicrosoftCalendarAdapter.ts:744-749, while its interceptor attaches the stored Graph bearer token to every request at :125-131. A local Axios probe using the same baseURL/interceptor pattern and an absolute loopback URL printed `Bearer proof-token`, confirming that the authorization header is sent to the attacker-selected origin. This permits authenticated SSRF into server-reachable networks and sends the stored Graph token to an attacker-controlled host.

   **Suggested fix**
   Remove synchronization tokens, delta links, webhook routing identifiers, and OAuth credentials from the user-writable provider DTO; only trusted adapter and maintenance code should update them. Additionally, validate every stored delta link and returned next link against the exact configured Microsoft Graph HTTPS origin and expected path before requesting it, and attach authorization only after a same-origin check.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `bd46c9d1-bcf0-5107-80cf-8e12012a4968`: Security: authz in consumeAuthCode

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4070** · merge `97a8094007f8` · review card `55841dea-9916-5a42-b61a-ce10b8489fee`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `ee/server/src/lib/mcp/oauth/grants.ts:136-136` (`consumeAuthCode`)
   - Check: Concurrent authorization-code exchanges defeat single-use enforcement
   - Fingerprint: `ee/server/src/lib/mcp/oauth/grants.ts#consumeAuthCode`

   **Evidence**
   `consumeAuthCode` reads an authorization-code row and checks `consumed_at` (`ee/server/src/lib/mcp/oauth/grants.ts:127-155`), but its update is unconditional and is not enclosed in a transaction or row lock (`ee/server/src/lib/mcp/oauth/grants.ts:156-165`). Two requests carrying the same code, redirect URI, client ID, and PKCE verifier can both read the unconsumed state, both mark it consumed, and both return a grant; `handleToken` then issues an access and refresh token set for each (`ee/server/src/lib/mcp/oauth/authServer.ts:280-289,312-324`). Thus a party that obtained a code and verifier can race the legitimate exchange and retain credentials without triggering the intended replay revocation. The merged PR did not introduce this defect; it was found while following the MCP token lifecycle.

   **Suggested fix**
   Consume authorization codes with a transactional row lock or an atomic `UPDATE ... WHERE consumed_at IS NULL RETURNING ...`; only the successful claimant may receive the grant, and a competing claimant should follow the defined replay-revocation policy.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `e3df1589-e229-55f7-aab8-4a0e24a46840`: Security: authz in GET

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3809** · merge `e84a06cb5263` · review card `7bae70df-3ba5-5d1e-880e-a26995065955`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `ee/server/src/app/api/auth/microsoft/entra/callback/route.ts:40-40` (`GET`)
   - Check: Entra Direct callback bypasses the permission enforced by OAuth initiation
   - Fingerprint: `ee/server/src/app/api/auth/microsoft/entra/callback/route.ts#GET`

   **Evidence**
   initiateEntraDirectOAuth requires system_settings:update (packages/integrations/src/actions/integrations/entraActions.ts:496-504), but the callback only base64-decodes attacker-controlled state (ee/server/src/app/api/auth/microsoft/entra/callback/route.ts:40-46) and verifies that the current session has the same tenant (lines 108-128). It never checks the state user against the session user, consumes no nonce, verifies no signature, and performs no RBAC check. A same-tenant user without update permission can obtain the non-secret client ID because listMicrosoftProfiles has no settings permission check (packages/integrations/src/actions/integrations/microsoftActions.ts:1469-1479), construct a /common authorization request with forged state, and authorize a suitable Microsoft partner account. The callback then stores the access and refresh tokens (lines 181-193), disconnects the active tenant-wide connection, inserts its replacement (lines 198-228), and records the forged state.userId as its creator (lines 224-225). The merged PR modified this callback for error classification and safer logging but did not introduce this pre-existing authorization flaw.

   **Suggested fix**
   Issue signed, expiring, single-use Entra state from the authorized initiation action and atomically consume its nonce. Require the callback session's tenant and user ID to match the stored initiator, re-check system_settings:update immediately before changing credentials, and derive the redirect URI server-side.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
