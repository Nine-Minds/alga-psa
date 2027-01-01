# Plan: remove Gmail Pub/Sub provisioning from the Server Action surface

- **Ticket:** alga-2026-0003775
- **Finding:** f1, critical, authz: `packages/integrations/src/actions/email-actions/setupPubSub.ts#setupPubSub`
- **Source:** security review of PR #4277 (merge `1bfd7b43dd04`)
- **Audited revision:** `origin/main` at `0e32eb5133`
- **Status:** design only; no product code has changed
- **Redacted:** this repository is public. Audit results outside this change are kept privately.

## Summary

The finding is real. The same exposure exists one level up, in `configureGmailProvider`, so fixing `setupPubSub` alone would leave the hole open.

Neither function has a browser caller. Both should leave `'use server'` modules and the action barrels and become server-internal services. Provisioning should derive the topic, subscription and webhook URL itself. The callers that serve people keep, or gain, the authorization check.

## 1. Defect confirmation and sibling audit

### 1.1 `setupPubSub`

- `setupPubSub.ts:1` is `'use server'`, and line 30 exports a plain async function with no `withAuth`, session or permission check.
- Lines 38-40 read `google_service_account_key` for the caller's `tenantId`.
- The caller's `projectId`, `topicName`, `subscriptionName` and `webhookUrl` reach topic creation, `setIamPolicy`, `modifyPushConfig` and `subscriptions.create`. The webhook URL becomes both the push endpoint and the OIDC audience.
- It is re-exported at `actions/index.ts:133-135` and `email-actions/index.ts:11`.

Impact: a caller who can invoke the action can redirect a tenant's Gmail notifications and stop its inbound email.

### 1.2 `configureGmailProvider` has the same defect

- `configureGmailProvider.ts:1` is `'use server'`; line 48 exports a plain async function that takes `tenant`, `providerId` and `projectId`. It is re-exported at `actions/index.ts:70-73` and `email-actions/index.ts:1`.
- It derives the webhook URL, so it cannot redirect notifications to an arbitrary host. It can still use another tenant's service-account key, change Pub/Sub in a chosen project, re-register the watch and write `status` and `error_message`.
- It calls `setupPubSub` before it proves the provider exists in the tenant. The provider check comes later, at watch registration.
- `permissionCoveragePinned.ts:181` already pins it as "no authentication helper reached".

### 1.3 Runtime confirmation

Checked against a production build of the audited revision on a development stack, without cookies and without calling Google:

| Action | Input | Result |
| --- | --- | --- |
| `configureGmailProvider` | empty object | Body ran and returned its own "Missing required parameters" result |
| `setupPubSub` | nonexistent tenant | Body ran as far as the tenant secret lookup, then failed because no key exists |
| `getEmailProviders` (control) | none | Failed; body is behind `withAuth` |

Both functions are in the build's server-reference manifest.

### 1.4 Disposition

| Module | Authentication | Authorization | Disposition |
| --- | --- | --- | --- |
| `setupPubSub` | **none** | **none** | **Fix here** |
| `configureGmailProvider` | **none** | **none** | **Fix here** |

The audit of other modules is not published here.

## 2. Callers

`setupPubSub` has one real caller: `configureGmailProvider.ts:112`. The import at `emailProviderActions.ts:30` is unused. There are no UI, script or EE callers.

`configureGmailProvider` has five call sites, all server-side:

| Caller | Tenant source | Authorization today |
| --- | --- | --- |
| `upsertEmailProvider`, `emailProviderActions.ts:1222` | session | MSP-only plus `ticket_settings:update` |
| `updateEmailProvider`, `emailProviderActions.ts:1447` | session | MSP-only plus `ticket_settings:update` |
| `POST /api/email/refresh-watch`, `route.ts:90` | session | MSP-only plus `ticket_settings:update` |
| Google OAuth callback, `route.ts:271` | state, must equal session tenant | **Session only; no user-type or permission check** |
| Watch renewal job, `googleGmailWatchRenewalHandler.ts:60` | job row | No user; trusted system work |

**Decision: remove both from the action surface instead of gating them.** Nothing in the browser calls them. Gating the function itself would break the renewal job, which has no session. Accepting an "already authorized" argument would recreate the defect.

## 3. Boundary design

### 3.1 Modules

```text
packages/integrations/src/services/email/
  gmailPubSubProvisioning.ts      provisionGmailPubSub({ tenant, projectId })
  gmailProviderConfiguration.ts   configureGmailProvider({ tenant, providerId, projectId, force })
```

- Neither file has a `'use server'` directive.
- Neither is exported from `services/email/index.ts`, because the package root re-exports that barrel. Callers use the deep path.
- Each opens with the reason it must stay out of action modules, following `lib/microsoftEmailAdminConsent.ts:1-5`.
- Do not add the `server-only` package; the job workers import this code outside Next.js.
- Delete the two old action files. A compatibility re-export from an action module would register the action again.

### 3.2 Trust rules

1. `provisionGmailPubSub` no longer accepts topic, subscription or webhook arguments. It calls `getGmailPubSubNames(tenant)` and returns those names for watch registration.
2. `tenant` comes from the session, the job row, or OAuth state that has been matched to the session.
3. `projectId` keeps its current sources: the tenant's `google_project_id` secret or the saved provider configuration.

### 3.3 Webhook URL and SSRF

No caller will be able to supply the URL, so there is no caller value to validate. `getGmailPubSubNames` already takes it from deployment configuration and requires a public HTTPS origin (`gmailPubSub.ts:227-249`). Google, not Alga, makes the push request, so the original risk is diverted notifications and not SSRF from Alga's network. Any future override must be a deployment setting, not an argument.

### 3.4 Order of work

1. Authenticate.
2. Reject client-portal users, then check permission.
3. Resolve tenant from trusted context.
4. Load the provider within that tenant; require `provider_type = 'google'` and a Google configuration row.
5. Derive names and URL.
6. Read the service-account secret.
7. Call Google.

Steps 1-3 belong to the callers. Step 4 is new in `configureGmailProvider`: a missing or foreign provider returns the existing failure result before any secret read, Google call or status write.

### 3.5 OAuth callback

The callback checks the session's tenant but not the user's type or permission.

After the tenant match and before `resolveGoogleMailboxOAuthClient`, call the existing `assertProviderMutationAuthority` (internal user plus `ticket_settings:update`). A refusal uses the callback's normal error message format.

## 4. Files and compatibility

### 4.1 Changes

| File | Change |
| --- | --- |
| `services/email/gmailPubSubProvisioning.ts` | New; body moved from `setupPubSub.ts`, names derived inside |
| `services/email/gmailProviderConfiguration.ts` | New; body moved, provider check moved ahead of provisioning |
| `actions/email-actions/setupPubSub.ts`, `configureGmailProvider.ts` | Delete |
| `actions/index.ts`, `actions/email-actions/index.ts` | Remove both exports and the result type |
| `actions/email-actions/emailProviderActions.ts` | Import from the service; drop the unused import and stale comment |
| `server/src/app/api/email/refresh-watch/route.ts` | Import path only |
| `server/src/app/api/auth/google/callback/route.ts` | Import path and authority check |
| `packages/jobs/src/lib/handlers/googleGmailWatchRenewalHandler.ts` | Import path only |
| `server/src/test/unit/product/support/permissionCoveragePinned.ts` | Delete the `configureGmailProvider` pin; the contract fails on stale pins |
| Tests that mock the old paths | Update: `emailProviderActions.security`, `emailProviderActions.trustedAuthservIds`, refresh-watch route, `emailProviderUI`, `gmailTenantOAuthClientRecovery`, `inboundAuthPauseReconnectSave` |
| `docs/inbound-email/architecture/pubsub.md`, `development/adapters.md` | Correct paths and state the boundary |

The first four rows are relative to `packages/integrations/src`.

### 4.2 Risks

| Risk | Handling |
| --- | --- |
| A mock left on an old path silently stops applying, so a test reaches real code | Search for both old paths; none may remain outside historical plans |
| The renewal job loses access | It calls the service directly; run its existing integration tests |
| Worker bundles cannot resolve the new path | Existing wildcard aliases cover `@alga-psa/integrations/*`; typecheck and build the workers to confirm |
| A role with `system_settings` but not `ticket_settings:update` can start OAuth but is refused at the callback | Intended: that role already cannot save a provider. See 6.2 |
| Browser tabs open during deployment | No browser code uses either action ID |

There is no migration, API schema change, new permission or edition difference. The code already lives in the shared package and stays there.

## 5. Regression tests, written first

### 5.1 Action surface: `gmailProvisioningActionSurface.test.ts`

Mock the session, database, secret provider and Google client, and configure a valid public base URL. Import every `'use server'` module under `email-actions/` plus both barrels.

- With no session, invoke every exported function with a hostile payload naming another tenant and an attacker URL. Assert no tenant secret read, no Google client and no Google call.
- Assert that neither provisioning function is exported by an action module or barrel.

Both assertions should fail on current main, because `setupPubSub` and `configureGmailProvider` reach the secret provider. This also catches a new unauthenticated sibling that reads secrets.

### 5.2 Refusals and control

Run through the real callers with the real guards. "Untouched" means no service-account secret read and no Google call.

| Case | Save actions | Refresh route | OAuth callback |
| --- | --- | --- | --- |
| No session | rejected, untouched | 401, untouched | refused, untouched |
| Client-portal user | denied, untouched | 403, untouched | refused, untouched; **expected to fail on main** |
| Internal user without permission | denied, untouched | 403, untouched | refused, untouched; **expected to fail on main** |
| Other tenant in payload or state | only the session tenant is used | provider lookup is session-scoped | refused, untouched |
| Authorized administrator | provisions | provisions | provisions |

For callback refusals, also assert no token exchange and no provider write. Existing passing cases are kept as guards and are not presented as proof of the fix.

### 5.3 Provisioning service

- The push endpoint and OIDC audience equal the canonical URL, and names are derived from the tenant. Extra `webhookUrl` or `subscriptionName` input has no effect.
- A provider belonging to another tenant, or not a Google provider, causes no secret read, Google call or status write. **Expected to fail on main.**
- The renewal job still provisions without a session.

### 5.4 Verification

1. Record the new tests failing on the audited revision, then passing with the fix.
2. Run the integrations tests, permission-coverage contract, Gmail recovery and pause integration tests, and typecheck.
3. Build for production and confirm neither function is in the server-reference manifest. Repeat the 1.3 probe with the old IDs; they must be unknown.
4. Live provisioning against Google is not available on the development stack. The Human Review guide must say so.

## 6. Human Review

### 6.1 Outcome to approve

Both functions stop being callable from outside the server. Gmail setup, refresh, OAuth and automatic renewal keep working for administrators.

### 6.2 Decisions

1. **Include the OAuth callback check?** Recommended: yes. Without it, client-portal and low-privilege users can still reach provisioning.
2. **Which permission?** Recommended: keep `ticket_settings:update`, as used by saving, refreshing and the HTTP OAuth initiator. `system_settings:update` was suggested, but would add a second rule for the same operation. `initiateEmailOAuth` already uses `system_settings`; aligning it is a separate choice.
