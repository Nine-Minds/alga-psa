# Scratchpad — Harden authentication, OAuth state/consent and user credential handling

- Plan slug: `2026-11-12-security-authentication-oauth-and-credential-handling`
- Created: `2026-11-12`

## What This Is

Working memory for the consolidated plan. Source findings are verbatim in `source-findings.md` (do not edit). Findings were written against earlier merge commits; the status below was checked by reading `main` at `88c634d5b5` on 2026-11-12 (read-only). Findings are judgments with evidence, not proofs: the implementer re-confirms each by reading code before fixing, and closes with a regression test or a cited refutation.

## Per-finding status on main (2026-11-12)

Status values: present = same defect at same/near location; moved = defect present but line numbers/structure changed; verify = could not conclusively confirm in a read-only pass.

- F007 completePasswordLoginSecondFactor (44180954): present. `passwordLoginGate.ts` still skips TOTP when `decision.allowKnownDeviceSkip` and `UserSession.isKnownDevice(tenant,user,generateDeviceFingerprint(userAgent))`; fingerprint is UA-parsed only (`deviceFingerprint.ts`). Missing-code path throws `TwoFactorRequiredError` without `onInvalidCode`. Lines moved to ~118-135.
- F008 isPasswordSessionRevokedByPolicy (ecf4a821): present. `authPolicy.ts` returns `(authIssuedAtMs ?? 0) < cutoff`, so post-cutoff credentials tokens survive; break-glass listed users return false without live eligibility. Policy cache TTL 15s still in `authPolicyStore.ts`. Marked verifyFirst because the break-glass half depends on session-validation call sites.
- F009 MCP authorize POST (6bbbce93): present. `authorize/route.ts` POST uses only `signed_request` + ambient session; `middleware.ts` `applyCorsHeaders` reflects Origin with `Allow-Credentials: true` (applied at many return sites incl. the `/api/mcp` exemptions). Session cookie `SameSite=None` under `TEAMS_IFRAME_SESSION_COOKIE=true` (`session.ts`).
- F010 updateClientUser (50eafcd5): present. `clientUserActions.ts` ends with `.returning('*')` and returns the row.
- F011 duplicate updateClientUser in portalInvitationActions: present (`.returning('*')` at ~1259-1264).
- F012 getReportsToSubordinates (7f1623ce): present. `select('*')` at ~170-174; skips user:read for self.
- F013 changePassword (3865eda2): present in `UserService.ts` (~619-624 uses `context.user` only). Act-as boundary not re-read in depth.
- F014/F015/F016 credential leaks (1403e09c): present. `getAllUsers` spreads `User.getAll` rows (users.*); `getUserWithRoles` (`packages/db/src/lib/getUserWithRoles.ts`) still `select('*')` and `getCurrentUser` returns it; `msp/tickets/page.tsx` passes `currentUser={user!}` to a use-client component; `getAllUsersBasic`, `findUserById`, `getUserWithRoles`, `getMultipleUsersWithRoles` return full rows. Note the central sanitizer already exists (`packages/types/src/lib/userResponse.ts`) and is used by ticket loaders (`LEVERAGE: pattern users-star-projection` marker in `optimizedTicketActions.ts`).
- F017-F020 role assignment (e41a756c): present. `policyActions.assignRoleToUser` checks only `user:update` (or `client:update` for pure client roles); `roleActions.assignRoleToUser` duplicate; `UserService.assignRoles` ensures `user:update` only; both `getRoles` actions list every role with no authz. Existing marker: `LEVERAGE: pattern role-assignment-user-type`.
- F021 consumePortalDomainOtt (36f856fc): present. Read-then-unconditional-update by row id inside a transaction (`PortalDomainSessionToken.ts` ~253-295).
- F022/F023 getSecretKey (9e3c6824): present. `tokenizer.tsx` returns `secretKey || process.env.SECRET_KEY || 'default'`; Helm `deployment.yaml` sets `SECRET_KEY` from `.Values.crypto.secret_key` while generating a separate `TOKEN_SECRET_KEY`. Helm not re-rendered during planning.
- F024 Microsoft email callback (6042b6f9): present. Success payload includes `accessToken`, `refreshToken`, `code`, `state` (~861-873); `postMessage(payload,'*')` in two places; `MicrosoftProviderForm` checks `event.origin` but not `event.source`. Note: callback now uses signed state and nonce consume (so the state-forgery class is already handled for Microsoft email).
- F025/F026/F027 preferences (c1ce38ff): present. `getUserPreference`, `getUserPreferencesBatch`, `setUserPreference` accept `userId`, ignore `_user`.
- F028/F029 Google email callback (26f15fd1): present. Callback still decodes plain base64 state and persists tokens after only a tenant comparison; postMessage to `'*'` at ~59 and ~317.
- F030/F031 calendar OAuth (b8417388): present. `initiateCalendarOAuthImpl` stores state via `storeCalendarOAuthState` without user binding; callbacks `consumeCalendarOAuthState(nonce)` only; both post to `'*'`. Callback source lives in `ee/packages/calendar/src/app/api/auth/*/calendar/callback/route.ts` (the `ee/server` route files re-export them).
- F032/F033 calendar update/SSRF (79d6c905): present. `updateCalendarProviderImpl` forwards `vendorConfig` wholesale; `CalendarProviderService` column map allows `deltaLink`, webhook ids/tokens, access/refresh tokens; `MicrosoftCalendarAdapter` uses `deltaLink` as `requestUrl` with a bearer interceptor.
- F034 consumeAuthCode (bd46c9d1): present. Read, then unconditional `update({consumed_at})`, no transaction.
- F035 rotateRefreshToken (new, same file): present in the same read-then-update shape; not in a source finding, verifyFirst.
- F036 Entra callback (e3df1589): present. `decodeState` is plain base64; callback checks only session tenant vs state tenant; `initiateEntraDirectOAuth` emits unsigned base64 state.

No finding was found fixed on main. If an implementer finds one fixed, keep the feature, leave `verifyFirst: true` and close it with evidence.

## Decisions

- (2026-11-12) One plan, six shared mechanisms (A-F in the PRD) so the 17 findings close by composition rather than 17 ad hoc patches.
- (2026-11-12) Sub-locations named inside a single finding (duplicate updateClientUser, two extra role-assignment paths, getRoles, Google/calendar opener payloads, delta-link validation) are separate features sharing the source card id.
- (2026-11-12) Extra features without a source fingerprint carry `"extra": true`; F035 (refresh rotation) and the Helm/startup validation are planning additions.

## Discoveries / Constraints

- `microsoftEmailOAuthState.ts` already implements signed/expiring state with `purpose`; extend rather than reinvent. Signing secret is `NEXTAUTH_SECRET` with secret-provider fallback.
- The calendar OAuth state is a random nonce stored server-side (Redis with in-memory fallback, `oauthStateStore.ts`); it is not signed and has no user binding. Reuse of the shared state helper needs a nonce store that works in all deployments (note the memory fallback is per-process).
- Middleware `applyCorsHeaders` is global; tightening only the MCP authorize pair needs a path-aware exception or an earlier return before CORS is applied.
- Two `updateClientUser` implementations exist (client-portal and portal-shared); both return raw rows.
- `getCurrentUser` is used widely server-side; changing its return contract is risky, so sanitize at the RSC/action boundary or add a safe variant.

## Commands / Runbooks

- Re-check a finding: `sed -n` the fingerprint file; `grep -rn "returning('\*')" packages/*/src/actions` to find sibling raw returns.
- Concurrency tests: use two independent knex connections and `Promise.all` on the consume function against the migrated test DB.
- Helm render check: `helm template x helm --set secrets.ALGA_AUTH_KEY=dummy | grep -A1 SECRET_KEY`.
- Plan coverage check lives outside the repo (orchestrator script); features carry the exact fingerprint strings.

## Links / References

- Source findings: `source-findings.md` (verbatim).
- Existing sanitizer: `packages/types/src/lib/userResponse.ts`.
- Existing signed state: `packages/integrations/src/utils/email/microsoftEmailOAuthState.ts`.
- Related skills: `citus-migration-gotchas` if any table is added.

## Open Questions

- See PRD "Open questions".

## Acceptance evidence to record (fill during implementation)

- Smoke test (T021, card 1403e09c): tested git revision `ffed45618aebd0d986b0c77b5fbfcd5a67839c78` (prod build of that revision, 2026-12-14). Canary user review.canary@emeraldcity.oz (hashed_password and two_factor_secret set to unique canary strings) in a seeded team with the QA admin. /msp/tickets: full document, `RSC: 1` flight response and hydrated `__next_f` chunks scanned. Settings > Teams: all 15 server-action responses captured in the browser while opening the Teams tab and the canary team. Result: no `hashed_password`, `two_factor_secret`, bcrypt hash or canary value in any response, while the canary user record itself was present in those responses (positive control). PASS.
- Source-string/import-presence tests are not accepted as regression proof for the credential-leak features (F014-F016); use real action invocations with recursive scans (T005, T006, T020).
- Token key rotation (F023): operator runbook step is verified by T026 (old-key and `default` tokens rejected after rotation).
- Token endpoint CORS (F009): decision on which MCP endpoints keep CORS is recorded here and asserted by T025.

## Implementation status (Draft Implementation, base main 1eeda5bb2d)

| F-id | Status | Evidence |
| --- | --- | --- |
| F001 | fixed | `shared/lib/oauth/signedOAuthState.ts`, `packages/integrations/src/utils/oauth/oauthNonceStore.ts`; signedOAuthState.test.ts, oauthNonceStore.redis.test.ts |
| F002 | fixed | `shared/lib/oauth/openerMessaging.ts`; openerMessaging.test.ts, useOAuthPopup.receiver.test.tsx |
| F003 | fixed | `packages/db/src/lib/atomicConsume.ts` (`claimSingleUse`); singleUseConsume.integration.test.ts |
| F004 | fixed | `packages/db/src/lib/roleAssignmentPolicy.ts`; roleAssignmentPolicy.db.test.ts |
| F005 | fixed | `UserService.hasContextPermission`; roleAssignmentPolicy.db.test.ts |
| F006 | fixed | `projectUserMutationResult` / `USER_MUTATION_RETURNING_COLUMNS` in packages/types userResponse.ts |
| F007 | fixed | remember-device token table `remember_device_tokens`; rememberDevice.test.ts |
| F008 | fixed | authPolicy.test.ts inverted; sessionPolicy.db.test.ts; getSession.test.ts |
| F009 | fixed | server/src/lib/mcp/corsPolicy.ts; mcpOauthCors.test.ts, mcpConsentBinding.test.ts |
| F010, F011 | fixed | userCredentialLeaks.integration.test.ts (fails without fix), ClientUserDetails.sanitizedDto.test.tsx |
| F012, F014, F015, F016 | refuted (already fixed on main) | F012 userQueryActions.ts:163-200 allow-list select; F014 userQueryActions.ts:~120-157 sanitizeUserForResponse; F015 getCurrentUser userQueryActions.ts:21-24 + msp/tickets/page.tsx:86; F016 packages/db getUserWithRoles.ts selects AUTHENTICATED_USER_FIELD_NAMES. Locked in with behavioral canary tests (no failing-without-fix proof) |
| F013 | fixed | roleAssignmentPolicy.db.test.ts (T007) |
| F017, F018, F019, F020 | fixed | policy + DB tests; also ApiUserController.replaceRoles routed through policy |
| F021 | fixed | singleUseConsume.integration.test.ts (8 racers), portalDomainSessionOtt.test.ts |
| F022, F023 | fixed | packages/auth tokenizer.test.ts; instrumentation startup assert; Helm SECRET_KEY env removed. Rendered with helm v3.16.4 at 229d05b1 (see Verification record) |
| F024 | fixed | microsoftEmailOAuthCallbackRoute.integration.test.ts |
| F025, F026, F027 | fixed | userPreferenceActions.ownership.test.ts, useActivityFilterState.normalize.test.ts |
| F028, F029 | fixed | googleEmailCallbackRoute.test.ts |
| F030, F031 | fixed | calendarCallbackRoutes.binding.test.ts |
| F032, F033 | fixed | calendarProviderHardening.test.ts |
| F034 | fixed | singleUseConsume.integration.test.ts |
| F035 | refuted | ee/server/src/lib/mcp/oauth/grants.ts:~195-210 already FOR UPDATE + conditional UPDATE, claimed!==1 = replay; concurrency test added confirms one winner |
| F036 | fixed | entraOAuthCallback.validation.test.ts |

## Decisions on open questions
- Cross-user preferences: no action created.
- Role assignment: delegated kept in narrowest form (security_settings:update unrestricted; else user:update/client:update plus subset-of-own-permissions; no self-elevation). Removal paths unchanged.
- Remember-device: dedicated hashed table, 30-day lifetime.
- MCP CORS: authorize pair same-origin only; /api/mcp, token, revoke get explicit ACAO * without credentials.

## Outstanding
- T021 live smoke test: done in the browser at ffed45618a and repeated over HTTP on the 229d05b1 build (see Verification record).
- Teams callback still posts to '*' (handleTeamsAuthCallback.ts:101), out of scope.
- Remember-device revocation: done (wired into password change/reset, onboarding password and 2FA enable/disable/forced re-enrollment; see "Other follow-ups" below). A password change making the next sign-in ask for TOTP again was shown live in a real browser on build b80830c8 (review guide step 4); see Verification record. Reset, onboarding and forced re-enrollment are covered by DB tests of the shared helper only, not live.
- Operator: rotate token_secret_key (compose/appliance secret, Helm TOKEN_SECRET_KEY), restart server; outstanding reset/registration links die.

## Review round 1 follow-ups

### Without-fix proof for concurrency tests (ee/server singleUseConsume.integration.test.ts)
Each consume site was temporarily reverted to pre-fix code, the test run, then restored (git diff empty afterwards). Unmodified code: 5/5 pass.

| Feature | Mutation | Result |
| --- | --- | --- |
| F021 | PortalDomainSessionToken.ts back to transactional read-then-update-by-id | FAILS: expected 1 winner, got 8 |
| F034 | grants.ts consumeAuthCode back to unconditional update | FAILS: expected 1 winner, got 8 |
| F003 | claimSingleUse changed to first() + unconditional update | FAILS: helper test (4 winners), OTT (8), auth code (8), expired/wrong-domain not null |
| F035 | rotateRefreshToken without forUpdate/whereNull | FAILS with 8 winners (F035 stays refuted on main: the mutation was applied only to prove the test is meaningful) |

### Other follow-ups
- Remember-device tokens now revoked on password change/reset (User.updatePassword*, passwordResetActions, onboarding password, UserService.changePassword) and 2FA enable/disable/forced re-enrollment. Helper `revokeRememberDeviceTokens` in packages/db. Tests: packages/auth rememberDeviceRevocation.db.test.ts, server rememberDeviceRevocation.service.db.test.ts. Reset/onboarding/forced-enrollment actions are wired but only covered via the shared helper.
- ApiUserController.replaceRoles test: server/src/test/integration/apiUserReplaceRoles.db.test.ts (fails if the policy call is removed).
- Typecheck: ee/server and server `tsc --noEmit` clean with NODE_OPTIONS=--max-old-space-size=14000.

### Deferred / outstanding
- Teams callback still posts to '*' (ee/packages/microsoft-teams/src/lib/teams/handleTeamsAuthCallback.ts:101): out of scope, plan requires Teams iframes keep working.
- T021 live smoke test: PASS in the browser at ffed45618a and over HTTP on the 229d05b1 build (see Verification record).
- Operator key rotation (not performed): generate new token_secret_key (compose/appliance secrets/token_secret_key; Helm TOKEN_SECRET_KEY), restart server; outstanding registration/reset links die; the server now refuses to boot with no secret.

## Verification record (Prepare Human Review, 2026-12-24)

The card review guide is served at http://100.69.47.127:4780/ (outside this repo). Every run below names the build it ran on. The application code is identical across b80830c8, 229d05b1 and the commit that adds this section: those commits change only this file and tests.

| Claim | Build / revision | Review guide section |
| --- | --- | --- |
| Helm: `helm template` (v3.16.4, 13 value variants) of deployment.yaml, deployment-dev.yaml, dev-env/code-server/deployment.yaml and hosted-env/code-server/deployment.yaml; every server and code-server container binds a non-empty TOKEN_SECRET_KEY from the generated Secret; no SECRET_KEY entry | chart at 229d05b1 | step 10 (`#b10`), commands and output inline |
| Remember-device in a real browser over HTTPS: cookie set after TOTP, next sign-in skips TOTP, own password change brings TOTP back | b80830c8 | step 4 (`#b4`) |
| Remember-device over the credentials endpoint (issue, skip, forged cookie refused) | 229d05b1 | step 4, r7 transcript |
| New Gmail provider from the CE and EE forms; access and refresh tokens stored | b80830c8 | step 6 (`#b6`) |
| Google and Microsoft calendar popup connect; replayed callback refused | b80830c8 | step 7 (`#b7`) |
| Client-portal user save returns no credential fields | b80830c8 | step 8 (`#b8`) |
| Entra Direct connect with signed state; tamper and replay refused | 229d05b1 | step 11 (`#b11`) |
| Forged state refused at all five callbacks; MCP CORS split | 229d05b1 | C1 (`#c1`), C3 (`#c3`) |
| MCP consent bound to the session; code replay refused and grant revoked; 8 concurrent exchanges give one winner | 229d05b1 | C3, C5 (`#c5`) |
| Role self-elevation refused (403), in-authority assignment allowed | 229d05b1 | steps 1-3, C2 (`#c2`) |
| Require-SSO with break-glass | 229d05b1 | step 9 (`#b9`) |
| Credential canary (T021) over HTTP | 229d05b1 | step 5 (`#b5`) |
| Calendar provider user update (F032): form edits persist; vendorConfig keeps only client/calendar columns; DB test server/src/test/integration/calendar/calendarProviderUserUpdate.integration.test.ts (fails with the picker removed); Microsoft delta sync over the msgraph emulator (paging and stored delta link, no resetRequired) | 229d05b1 + this commit | step 12 (`#b12`) |
| T008 role actions with the real policy (server/src/test/integration/roleAssignmentActions.db.test.ts): policyActions and roleActions assignRoleToUser refuse MSP Admin to a user:update-only caller for self and others, assign an in-authority role, let a security_settings:update holder assign Admin; both getRoles hide Admin from that caller; a client-portal admin assigns a client role to a same-company portal user. Removing either authorizeRoleAssignment call or either filterRolesVisibleToUser call fails the suite | d39ccf42 (DB run; application code as d51f2115) | step 13 (`#b13`) |

Not demonstrated live: Gmail and Google calendar against real Google (a local stand-in was used); Microsoft against real Entra (algasim emulator); Require-SSO through a real SSO provider (policy written directly); portal-domain one-time tokens (DB test only); operator key rotation.

### Open review defect (for Draft Implementation)
T008 is red in 6 cases at d39ccf42. MSP callers without security_settings cannot manage pure client-portal roles: loadHolder gives an MSP caller only MSP-flagged permission keys, and authorizeRoleAssignment / filterRolesVisibleToUser compare them with the client-flagged keys of the client role. Before this change, user:update, or client:update for a pure client role, was enough. In the review tenant, MSP Finance (client:update) cannot assign client User, Finance or Admin, and Project Manager cannot assign client Finance or Admin; both also lose those roles from getRoles. Client-portal admins are unaffected. Fix and acceptance criteria: review guide section D (`#defect`).



### 2026-12-24 Fixed: open client-portal role defect (repair round, PR #4647)
`packages/db/src/lib/roleAssignmentPolicy.ts`: `Holder` now carries `isMspPrincipal`. In `decideForSubject`, an MSP principal skips the permission-key subset check for pure client roles (`client && !msp`); the gate is unchanged (`security_settings:update`, else `user:update`, else `client:update` when every added role is pure client). MSP roles, mixed roles and every role added by a client user stay subset-checked. `filterRolesVisibleToUser` shows an MSP principal holding `user:update`/`client:update` all pure client roles (flags read from `roles` by id), keeps MSP and mixed roles subset-filtered, and leaves `security_settings:read/update` and client-user behaviour as before. Result: `roleAssignmentActions.db.test.ts` 20/20 (was 14/20); the four mutations (drop `authorizeRoleAssignment` in either `assignRoleToUser`, drop `filterRolesVisibleToUser` in either `getRoles`) still turn the MSP Admin tests red. New cases in `apiUserReplaceRoles.db.test.ts`: a `client:update`-only MSP user assigns a pure client role (200) and is refused an MSP role (403). Note: `UserService.assignRoles` still gates on `user:update` itself, so a `client:update`-only caller can only reach the policy via the PUT /users/:id/roles path.

### 2026-12-31 Repair round 2 (PR #4647): merge of origin/main, reset revocation, creation role check
- Merged origin/main (1520dd9a29) once. Conflicts and resolutions: `ee/server/src/lib/mcp/oauth/grants.ts` (kept main's imports and the atomic `claimSingleUse`; the claim and the replay revoke now use main's tenant-scoped `revokeGrantById`), `passwordResetActions.ts` (took main's `redeemResetToken` flow; the revoke moved there), `policyActions.ts` (`getRoles` and main's new `getInspectableRoles` both pass through `filterRolesVisibleToUser`, then main's `omitManagedRoles`/served-capability filters), `clientUserActions.ts` (union of imports), `useActivityFilterState.ts` (main's address filters plus this branch's stored-value normalisation), `userQueryActions.ts` and `useUserPreference.ts` (self-only `getUserPreference(name)` and `getUserPreferencesBatch(names)` on main's cached reader; main's `getCurrentUserPreference*` kept as aliases of them), `roleActions.ts` (both sides: `managed_by IS NULL` and the visibility filter), `middleware.ts` (main's acceptance paths with this branch's `cors()` wrapper), `MicrosoftCalendarProviderForm.test.tsx` (both imports), `vitest.config.ts` (both aliases).
- `shared/lib/oauth/openerMessaging.ts` and its test did not conflict: commit `1a70c951` is not reachable from origin/main, so there is a single copy. Main's IMAP OAuth routes already carry their own signed, single-use state.
- Password reset: `revokeRememberDeviceTokens(trx, ...)` in `writeResetPassword`'s transaction. DB test `packages/auth/src/lib/passwordReset/redeemResetToken.db.test.ts`; mutation (call removed) turns it red.
- Migration re-dated to `server/migrations/20261231150000_create_remember_device_tokens.cjs` (main's newest: `ee/server/migrations/20261231140000_...`). No ee copy exists. Only the two rememberDevice DB tests referenced the old name.
- `loadDirectoryShell` now calls `getUserPreferencesBatch([...])`.
- User creation: `authorizeRoleAssignment` in `addUser` (actor) and `UserService.createUsingTransaction` (effective user and act-as principal; covers `create`, `bulkCreateUsers`). Skipped only for the system context and invitation acceptance (`invitationToken`). `addUser` has no act-as principal (server actions carry no via-principal). Tenant onboarding and first-admin creation do not go through either entry; onboarding's team-member `addUser` runs as the signed-in admin. MSP staff creating a pure client-portal user are handled by the policy's own rule (`isMspPrincipal`), not by a skip. DB test `server/src/test/integration/userCreateRoleAuthorization.db.test.ts` (9 cases); each new call removed turns its cases red. Existing suites whose fake actor held no role were given an Admin actor or a stubbed policy.
- Not routed through the helpers: co-managed seat role writes (`packages/co-managed/src/seat*.ts`) are system lifecycle with no human actor.
- Remaining for Prepare Human Review: refresh the review guide on the new head.

### 2027-01-01 Repair round 3 (PR #4647): second merge of origin/main, migration re-date, red checks
- Merged origin/main (bc19a9d0d8) once. Only conflict: `server/src/middleware.ts`. Kept both sides: this branch's `mcpAuthorize` / `mcpBrowserClient` / `cors()` helper, and main's `extensionCorsAllowlist` -> `corsAllowed`, now passed through `corsPreflightResponse(origin, corsAllowed)` and `applyCorsHeaders(res, origin, corsAllowed)` (the `cors()` helper forwards it). No other file conflicted. Main moved afterwards; not merged again.
- Migration re-dated from `20261231150000_create_remember_device_tokens.cjs` to `server/migrations/20261231170000_create_remember_device_tokens.cjs` (main newest: `20261231163500_backfill_system_managed_default_contract_currency.cjs`). References updated in the three `packages/auth` DB tests. Earlier lines in this file that name `20261231150000` are history. `check-migration-freshness` and migration-lint pass.
- C1 Citus: `remember_device_tokens` added to `scripts/lib/citus-shape-manifest.json` as distributed.
- C2 Tenant tables: the scope moved out of the manifest entry into `tenantTableMetadata.ts` (like `password_reset_tokens`), which keeps the "15 manifest-only scopes" assertion true. Golden counts bumped (db 717->718, temporal 752->753) with an explicit `toContain('remember_device_tokens')`. Transfer coverage: the table is listed in `tablesNotDeclaredByTransfer.json` under "Credentials, sessions and connections" (not carried, like `password_reset_tokens`).
- C2 `workspaceTransferPreflight` `not-carried:details:invoices`: root cause is on main, not this branch. Main's ad41b29d11 added `invoices` to `UNCARRIED_DETAILS`, so `details:invoices` is now a legitimate accepted id, but the test still lists it as an "invented" id. Test and source are byte-identical to main (no diff); the same test fails the same way on a clean checkout of origin/main. Left as is.
- C3 Preference signatures: no production caller passes a user id first (hooks, tickets page, directory shell, contacts page all call the self-only form). Tests updated to the new `(key)`, `(keys)` and `(key, value)` signatures.
- C4 `internalUserSeatAdmission.paths.test`: the `@alga-psa/db` mock lacked `authorizeRoleAssignment`; stubbed as allow (same as `roleActions.permission.test` and `userServiceBulkCreate.contract.test`). The policy itself is covered by `userCreateRoleAuthorization.db`.
- C5 `managedSeatRoleVisibility.db` T003: fixture. The acting user had no role, so `filterRolesVisibleToUser` (correctly) showed nothing; the test's mocked `hasPermission` does not reach the policy. `actAs` now gives the user the tenant's Admin role. Code unchanged.
- C6 Calendar form T010: delivery is fine. The calendar callback posts `{type, provider:'microsoft', resource:'calendar', success:false, error:'pending_admin_consent'}` (code from `MICROSOFT_OAUTH_FAILURE_ERROR_CODES`, kept by the opener allow-list); the form accepts it only from the popup it opened at the same origin, which the test's `consentFailure` reproduces. Failure was test order dependence: it relied on `createCalendarProvider` / `initiateCalendarOAuth` mocks set by earlier tests (reproduced by running it alone). `consentFailure` now sets them.
- C7 `packages/auth/vitest.config.ts` excludes `*.db.test.*`; the workspace DB runner already includes `../packages/**/*.db.test.*`.

### 2027-01-01 Repair round 4 (PR #4647): third merge of origin/main, red checks on 856901dca3 (run 53114606915)
Sorting of the 8 red checks:
- Fail identically on a clean origin/main worktree (327898c4b8, `cd server && npx vitest run <file>`):
  - `server/src/test/unit/migrations/workspaceTransferPreflight.test.ts` (shard 3): "lists what an operator may accept losing…" fails on main.
  - `server/src/test/unit/docs/servicePeriodFirstBillingPlan.contract.test.ts` T003 (shard 4): fails on main.
  - `packages/billing/src/components/invoice-designer/designerLocaleParity.test.ts` (shard 6): 12 of 13 fail on main (`expected [ …(2) ] to deeply equal []`).
  - No commit on main since 13fa14f6a0 fixed any of the three.
- Follow the above, not a separate defect: "Server unit execution complete", "Integration execution complete" and "Production regression readiness" (its log shows only the server-unit and integration aggregates failing).
- Caused by this branch, both fixed in the test, not in the route:
  - Shard 1, `googleEmailCallbackRoute.test.ts` (4 tests) and shard 4, `gmailProvisioningAuthorization.integration.test.ts` "saves tokens and provisions for an administrator". The Google callback route now also requires an internal user with `ticket_settings:update` (`assertProviderMutationAuthority`), and the fixtures had neither. The unit test now models that gate (internal session user, `@/lib/auth/rbac` mock) and gains three refusal cases (client-portal user, no `ticket_settings:update`, failing lookup). The integration test built an unsigned base64 state, which the signed-state route rejects, so its "refuses" cases passed only because the state was invalid. It now issues a real signed state (in-memory nonce store), grants `system_settings` to all three users so that the provider-mutation gate is the reason for the refusal, and asserts `error: 'forbidden'` for a signed-in caller. Route unchanged.
- Nothing else in the run was red: Citus, Temporal, repository inventory and the packages/auth suites passed on that head.

Merge of origin/main (327898c4b8) into 856901dca3 (merge commit 54b4bcb213). Conflicted files:
- Calendar OAuth, taken from main in full (main merged the same fix, commits 80bbe3c951 / f34447441e, as a superset: `authorizeCalendarCallback` + `assertCalendarProviderStillBound`, `callbackErrors.ts` with redaction, errorDescription shown in the opener page): `ee/packages/calendar/.../google/calendar/callback/route.ts`, `.../microsoft/calendar/callback/route.ts`, `GoogleCalendarProviderForm.tsx`, `MicrosoftCalendarProviderForm.tsx`, `callbackBinding.ts`, and their tests `calendarCallbackRoutes.binding.test.ts`, `calendarCallbackRoutes.errorState.test.ts`, `MicrosoftCalendarProviderForm.test.tsx`. This branch's `evaluateCalendarCallbackBinding` is gone (no remaining reference); main's version enforces the same checks (same user, tenant, provider owner and type) and also re-checks ownership immediately before saving.
- `shared/lib/oauth/openerMessaging.ts` and `openerMessaging.test.ts`: taken from main (keeps the HTML-escaped `errorDescription`, the PR #5037 reconciliation).
- `packages/types/src/interfaces/calendar.interfaces.ts`: comment only.
- `packages/auth/src/actions/policyActions.ts` (`getRoles`) and `packages/users/src/lib/roleActions.ts` (`getRoles`, `assignRoleToUser`): both sides kept. Main's gate (`user:read`, or `client:update` for a portal caller; client-only filter for portal callers; `checkClientPortalRoleScope` with `checkElevation`) runs first, then this branch's `filterRolesVisibleToUser`; in `assignRoleToUser` this branch's `authorizeRoleAssignment` runs first and main's client-portal scope check after it. A role is shown or assigned only if both pass. (`policyActions.assignRoleToUser` merged without a conflict and carries both.)
- Follow-on fix: main's new `policyActions.clientScope.test.ts` mocks `@alga-psa/db` without `authorizeRoleAssignment` / `filterRolesVisibleToUser`; stubbed as allow, like the other policy suites (the policy is covered by `roleAssignmentActions.db` and `userCreateRoleAuthorization.db`).
- Migration: `check-migration-freshness --base origin/main --head HEAD` passes on the merge result (main newest: `20261231194243_add_service_request_submission_execution_recovery.cjs`), so `20261231170000_create_remember_device_tokens.cjs` was not re-dated.

#### Correction (same round): role picker for MSP callers with only client:update
The entry above first accepted an empty `getRoles` for an MSP caller with `client:update` but no `user:read`, and changed `roleAssignmentActions.db` to expect `[]`. That reintroduced the defect fixed in baa4b23c (the contact Portal role picker, `ContactPortalTab`, fills from `getRoles`). Reverted: `policyActions.getRoles` and `roleActions.getRoles` now give (a) client-portal callers only client-only roles, and only with `user:read` or `client:update`, else [] (main's rule, unchanged); (b) MSP callers with `user:read` every role (main's rule, unchanged); (c) MSP callers with `client:update` but not `user:read` only the pure client roles (`CLIENT_ONLY_ROLE_FILTER`); (d) anyone else []. Every case still passes through `filterRolesVisibleToUser`. `roleAssignmentActions.db` again asserts 'Portal User' is listed and 'MSP Admin' is not; new cases cover the exact list for that caller and [] for an MSP user with neither permission. Other `getRoles` callers and `getInspectableRoles` (no gate, unchanged) were checked; `policyActions.clientScope`, `policyActions.permission` and the users role suites pass.
