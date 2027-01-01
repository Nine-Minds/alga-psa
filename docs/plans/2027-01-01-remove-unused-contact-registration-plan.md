# Remove unused contact registration code

## Goal

Delete the unused contact registration form, its helpers and the duplicate copy in the users package.
Client portal access is by invitation, and nothing in the product renders this form.
Portal invitations and normal sign-in must behave as before.

## Usage check

Searched `server`, `ee`, `packages`, `shared`, `services` and `sdk` at `9a41f92d3b`.
The four later commits on `origin/main` (`6673599a80`) do not touch these files.

- No page, layout, API route or client component renders `RegisterForm`.
- `initiateRegistration` and `verifyContactEmail` in the auth package are called only by `RegisterForm`.
- The copies in the users package are called only by each other and by tests.
- `getUserClientIdForRegistration` has no callers.
- `server/src/app/auth/register` does not use any of this code. It is out of scope and stays unchanged.

No live page or customer flow depends on the code, so it can be removed.
Repeat the search before deleting. If a live use appears, stop and ask for a decision.

## Remove

Auth package:

- `packages/auth/src/lib/registrationHelpers.ts` (whole file)
- `packages/auth/src/components/RegisterForm.tsx` (whole file)
- The `RegisterForm` export in `packages/auth/src/index.ts` and in `packages/auth/src/client.ts`
- `checkRegistrationLimit` and `registrationLimiter` in `packages/auth/src/lib/security/rateLimiting.ts`.
  Keep the other limiters and `formatRateLimitError`, which invitations and password reset use.

Users package:

- `packages/users/src/actions/user-actions/registrationActions.ts` (whole file)
- `export * from './registrationActions'` in `packages/users/src/actions/user-actions/index.ts`.
  This barrel feeds `@alga-psa/users/actions` and `@alga-psa/users`.
- `verifyContactEmail` in `packages/users/src/actions/user-actions/userActions.ts`, plus imports it leaves unused
- `packages/users/src/lib/rateLimiting.ts` (whole file; its only importer is `registrationActions.ts`)

Left without callers by the above:

- `User.getForRegistration` and `USER_REGISTRATION_LOOKUP_REASON` in `packages/db/src/models/user.ts`
- The `auth.register` block in `server/public/locales/*/client-portal.json`, all locales.
  Keep `auth.registration`, and keep `auth.register.layout.title` in the `metadata` namespace.

## Update tests and baselines

| File | Change |
| --- | --- |
| `packages/auth/src/lib/registrationHelpersTenantScoped.contract.test.ts` | Delete |
| `packages/users/src/actions/user-actions/registrationActionsTenantScoped.contract.test.ts` | Delete |
| `packages/users/src/actions/user-actions/userActionsRegisterClientUserTenantScoped.contract.test.ts` | Drop the `verifyContactEmail` case; keep the `registerClientUser` case |
| `packages/users/src/actions/user-actions/userActionsUpdateRolesTenantScoped.contract.test.ts` | End the section at `export const registerClientUser` |
| `packages/auth/src/lib/security/rateLimiting.test.ts` | Drop the `checkRegistrationLimit` assertions |
| `packages/db/src/lib/userRoleWritePaths.contract.test.ts` | Drop the two deleted writers |
| `server/src/test/unit/contacts/ContactEmailDefaultConsumer.contract.test.ts` | Drop the registration assertions in T046; keep the invitation and recovery ones |
| `server/src/test/integration/userServicePortalContactOwnership.db.test.ts` | Drop the registration case and the `users/src/lib/rateLimiting` mock |
| `server/src/test/unit/product/support/permissionCoveragePinned.ts` | Drop the `initiateRegistration` entry |
| `server/src/test/unit/i18n/passwordPolicyCallSites.test.ts` | Drop `RegisterForm.tsx` |
| `server/src/test/unit/app/themeContract.paletteBaseline.ts` | Drop `RegisterForm.tsx` |
| `server/src/test/unit/clients/authOnboardingValidationCoverage.test.ts` | Correct the header comment |
| `eslint-plugin-custom-rules/ui-chrome-baseline.json` | Drop `RegisterForm.tsx` |
| `scripts/server-unit-durations.json` | Drop the two deleted test files |

Leave dated plans, archived documents and evidence logs as they are.

## Order of work

1. Write the two checks below. Run them on the unchanged code and record that both fail.
2. Delete the code and update the tests and baselines.
3. Run both checks again and record that they pass.
4. Push code and tests together, once the change is ready to merge.

### Check 1: source test

Add `server/src/test/unit/product/retiredServerActions.contract.test.ts`. It fails when:

- either deleted module, or `RegisterForm.tsx`, exists
- any non-test source file under `packages`, `server/src`, `ee/server/src` or `shared` exports
  `initiateRegistration`, `verifyContactEmail` or `getUserClientIdForRegistration`
- a package entry point exports `RegisterForm`

This runs in the normal unit suite on every pull request.

### Check 2: production build

Add `scripts/guard-retired-server-actions.mjs <nextDir>`. It reads
`<nextDir>/server/server-reference-manifest.json` and checks the `node` and `edge` maps.
It fails when an entry has one of the three retired names in `exportedName`,
or has a `filename` ending in `registrationHelpers.ts` or `registrationActions.ts`.
It also fails when the manifest is missing, has no entries, or has entries without those two fields,
so a change in the build format cannot pass unnoticed.

Cover the script with a small fixture test: one clean manifest, one with a retired entry, one malformed.

Run it after the build step in `.github/workflows/workflows-ee-build-guard.yml`.
Add the script, `packages/auth/**` and `packages/users/**` to that workflow's path filters so it runs for this change.
No workflow runs a guard on a CE production build today, so build CE once by hand and run the script on it.
The expected count of matching entries after removal is zero, in both editions.

## Verify

- Typecheck and build the auth, users, db and server projects. Run the affected unit tests and translation validation.
- Build production from the committed revision and run check 2 on it. Confirm the running revision with
  `alga-workspace-source check` before collecting evidence.
- Portal invitations, tests: the `PortalInvitationService` and `portalInvitationActions` suites, and
  `userServicePortalContactOwnership.db.test.ts`.
- Portal invitations, in the browser: send an invitation from a contact, open the link, set a password, and
  land in the client portal. Confirm that the used link is refused the second time.
- Client admin: invite or add a portal user from the client portal, then sign in as that user.
- Sign-in, in the browser: MSP and client portal password sign-in, sign-out, and password reset.
- Confirm that the sign-in pages have no missing text after the locale keys are removed.

## Risk and rollback

The code has no product callers, so the main risks are a missed import and a missed baseline.
Typecheck, the production build and the unit suite cover both.
There is no schema or data change. Reverting the commit restores the code.
