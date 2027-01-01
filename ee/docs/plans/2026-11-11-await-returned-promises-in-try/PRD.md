# PRD: Await returned promises inside try blocks

- Slug: `2026-11-11-await-returned-promises-in-try`
- Date: 2026-11-11
- Status: Application fixes implemented. The captain deferred CI enforcement.
- Origin: found while reviewing PR #4293 (plan 2026-11-10-authorization-client-scope-completion, slice S7). The asset-page instance was fixed there in commit 64f1132505.

## Problem

An `async` function that writes `return somePromise()` inside a `try` block that has a `catch` (or a `finally`) does not run that `catch` when the promise rejects. The function returns the promise before it settles, so the rejection passes the `try` and reaches the caller unhandled. A `finally` block runs before the promise settles instead of after it.

Server actions in Alga often depend on that `catch`. The pattern is:

```ts
export const someAction = withAuth(async (user, { tenant }, id) => {
  try {
    return withTransaction(knex, async (trx) => { /* may throw 'Permission denied: …' */ });
  } catch (error) {
    const expected = expectedXActionError(error); // turn it into a returned permissionError / actionError
    if (expected) return expected;
    throw error;
  }
});
```

When the transaction rejects, the `catch` never runs. A permission denial or a validation failure that should come back as a readable `permissionError` or `actionError` is thrown instead. Next.js hides thrown messages in production, so the user sees a generic failure such as "An error occurred. Please try again later.", and the real cause appears only in the server log.

The S7 review found one instance. With an out-of-scope asset in the MSP portal, `getAssetDetailBundle` threw its denial past its own `catch`, and the asset page showed its generic error instead of "Permission denied: Cannot read assets".

## Evidence

An AST scan on 2026-11-11, which skipped tests and declaration files, found 42 places where a transaction call (`withTransaction` / `knex.transaction`) is returned without `await` inside a `try` block that has a catch or finally, in an async function:

- `packages/billing/src/actions/contractActions.ts:416` — `knex.transaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:154` — `withTransaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:197` — `withTransaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:240` — `withTransaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:341` — `withTransaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:518` — `withTransaction`
- `packages/billing/src/actions/contractLineServiceActions.ts:689` — `withTransaction`
- `packages/billing/src/actions/renewalsQueueActions.ts:338` — `knex.transaction`
- `packages/billing/src/actions/renewalsQueueActions.ts:411` — `knex.transaction`
- `packages/billing/src/actions/serviceActions.ts:413` — `withTransaction`
- `packages/billing/src/actions/serviceActions.ts:1259` — `withTransaction`
- `packages/billing/src/actions/serviceActions.ts:1323` — `withTransaction`
- `packages/billing/src/actions/taxSettingsActions.ts:112` — `withTransaction`
- `packages/billing/src/actions/taxSettingsActions.ts:320` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-assets.ts:278` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-assets.ts:366` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-assets.ts:394` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-documents.ts:96` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-documents.ts:196` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-documents.ts:270` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-kb.ts:77` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-kb.ts:191` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-kb.ts:268` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-kb.ts:316` — `withTransaction`
- `packages/client-portal/src/actions/client-portal-actions/client-kb.ts:363` — `withTransaction`
- `packages/clients/src/actions/contact-actions/contactActions.tsx:2197` — `withTransaction`
- `packages/clients/src/actions/contact-actions/contactActions.tsx:2260` — `withTransaction`
- `packages/clients/src/actions/contact-actions/contactActions.tsx:2288` — `withTransaction`
- `packages/clients/src/actions/contact-actions/contactActions.tsx:2314` — `withTransaction`
- `packages/projects/src/actions/projectTemplateActions.ts:1851` — `withTransaction`
- `packages/scheduling/src/actions/scheduleActions.ts:1261` — `withTransaction`
- `packages/tickets/src/actions/ticketBentoActions.ts:174` — `withTransaction`
- `packages/tickets/src/actions/ticketBentoActions.ts:247` — `withTransaction`
- `packages/tickets/src/actions/ticketBentoActions.ts:307` — `withTransaction`
- `packages/tickets/src/actions/ticketBentoActions.ts:425` — `withTransaction`
- `packages/tickets/src/actions/ticketBentoActions.ts:484` — `withTransaction`
- `packages/tickets/src/actions/ticketBundleActions.ts:218` — `withTransaction`
- `packages/tickets/src/actions/ticketBundleActions.ts:393` — `withTransaction`
- `packages/tickets/src/actions/ticketBundleActions.ts:673` — `withTransaction`
- `packages/tickets/src/actions/ticketBundleActions.ts:707` — `withTransaction`
- `packages/tickets/src/actions/ticketLayoutPreference.ts:131` — `withTransaction`
- `packages/tickets/src/actions/ticketLayoutPreference.ts:182` — `withTransaction`

The same scan found 1,653 places where a function call of any kind is returned without `await` inside such a `try` block. Most of these are synchronous (`NextResponse.json`, `permissionError`, `actionError`, …) and are harmless. Some calls that are not transactions do return promises; a scan without type information cannot tell them apart. The historical typed scan found additional thenable returns.

## Goals

1. Fix every place in the codebase where a promise is returned without `await` inside a `try` that has a catch or finally, so the existing `catch` handles the rejection.
2. Deferred: add a CI check for returned thenables inside error-handling blocks.
3. Preserve each action’s expected result, including mapped permission or validation messages and the client portal’s unavailable result for assets outside the user’s scope.

## Non-goals

- Changing the wording of any error message or adding new error UI. The returned `permissionError` / `actionError` text is used as it already exists.
- Turning on typed linting for the whole repo. It is turned off because it runs out of memory; see `eslint.config.js`.
- Rewriting the error-mapping `try`/`catch` that each action repeats into a mapper on `withAuth`. This is a real opportunity (see Open questions), but it is a separate change.
- Adding `await` to returns of synchronous calls.

## Users and flows

- MSP users with restricted scope (client portfolios, bundles, resolvers) who open a record outside their scope: they should see the permission message, not a generic error.
- Client-portal users receive asset data when they have access. An asset owned by another client is indistinguishable from a nonexistent asset. Both produce the same unavailable result (`null` from `getClientAssetById`). A user without a linked contact receives the existing mapped permission message. Document and knowledge-base actions keep their existing error mappings.
- Billing users whose contract, service, tax or renewal actions fail validation: they should see the validation message and not a generic error.

## Design

### Fix
At each flagged place, change `return <promise>` to `return await <promise>`. Inside a `try` this is the correct form, and it is what typescript-eslint's `return-await: in-try-catch` setting requires. It changes no behavior on success.

### Guard

CI enforcement is deferred. The design below records the original options.

Recommended: a type-aware check that flags a `return` whose value is thenable, in an async function, inside the `try` (or `catch`, when there is a `finally`) of a `try` statement that has a catch or finally. This matches the semantics of `@typescript-eslint/return-await` with `in-try-catch`. It should run per Nx project or per package tsconfig, the same unit as the existing typecheck, so it does not need the whole-repo typed program that runs out of memory.

Fallback, if a typed check per project is too costly in CI: a syntactic rule in `eslint-plugin-custom-rules`. It would flag returns without `await` inside such `try` blocks when the returned call is clearly asynchronous: the callee name matches `/transaction/i`, or an argument is an `async` function. It would autofix to `return await`. This catches the class found so far, but it can miss async helpers with other names.

The initial implementation used the per-project typed scan. See the scratchpad for its server measurements.

## Risks

- A `catch` that starts running for the first time may hide an error that used to reach a caller who relied on it, for example code that treated a thrown denial as a 500. Review each `catch` body while fixing its site; most map known errors and rethrow the rest.
- A `finally` that previously ran before the transaction finished, such as releasing a resource or clearing a flag, will now run after it. Check each site that has a `finally`.
- Size: 42 known sites, plus the additional sites from the typed scan. Each fix is mechanical, but needs the `catch`/`finally` review above.

## Rollout

The application fixes can land in one PR without a feature flag. CI enforcement is deferred.

## Open questions

1. Deferred: CI enforcement. See the scratchpad for historical typed-scan measurements.
2. Follow-up: give `withAuth` an error mapper so actions stop repeating `try { … } catch (e) { const expected = mapX(e); if (expected) return expected; throw e; }`. That would remove the place where this bug can occur. Record it as a LEVERAGE marker or a new card; do not do it in this plan.

## Acceptance criteria

- The identified promise returns use `await` where the surrounding handler must catch rejections or wait before cleanup.
- Representative billing and ticket actions return their mapped `permissionError` or `actionError` for expected asynchronous failures. The portal asset action maps expected permission failures and propagates unexpected errors.
- A migrated PostgreSQL fixture verifies that the portal asset action returns accessible asset data, returns `null` for both another client’s asset and a nonexistent asset, and maps a missing contact to the existing permission message. MSP permission denials retain their existing mapping.
- No change in behavior for successful calls.
