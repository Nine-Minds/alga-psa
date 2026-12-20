# AlgaPay hosted onboarding review

Use the head of PR #4919, which includes the PSA implementation through `6ee91d721696de0595e18a59b9a2b597cbeb3628`. Pin private AlgaPay feature revision `af231a93b2412795cf6753ca4695e143a0eda9cf`, which includes hosted implementation `91ab77fe9910553a215736a3b67f85f8cac3c0b4` and the cross-repository test harness. Record both full deployment SHAs and the environment before capturing anything. The attached demo slides illustrate the Billing entry, checklist, outstanding items and Ready state. They predate the current private app.

## Set up and reset

1. Use an isolated tenant and a dedicated private AlgaPay PostgreSQL database. Apply private migrations 001–003 as the migrator, then use the runtime role. Follow **Try hosted onboarding locally** in the private README for the loopback sandbox. Keep the sandbox key stable during restart and recovery. Keep automatic approval off and use `ALGAPAY_ENVIRONMENT=sandbox`.
2. Set a stable test-only `ALGAPAY_INSTALLATION_ID`. In the PSA checkout, use `deriveInstallationRef` and `deriveTenantRef` from `packages/billing/src/services/algapay/connectionConfig.ts` with the sandbox config and isolated tenant ID. Register the resulting references, a display label and an optional locale in private `ALGAPAY_SANDBOX_INSTALLATIONS`. Enable the existing `alga-pay` flag for that tenant and point `ALGAPAY_BASE_URL` at the private sandbox's `/v1` URL.
3. The sandbox uses configured installation references, a simulated inbox and access keys, database-backed account and membership fixtures, fixture fees and versioned terms, and emulated Stripe Connect verification and capability updates. The browser provider has only synthetic confirmation controls. Configure provider scenarios through `ALGAPAY_SANDBOX_PROVIDER_OUTCOME` or update a reviewed or restricted submission using the private operator command. Keep reviewer keys private. Live mode is unavailable. Production identity delivery and recovery, memberships, approved fee and terms sources, and Stripe links and authenticated capability updates remain separate integrations.
4. Before a fresh journey, disconnect the previous connection in Billing and verify revoke. Use a fresh browser profile and isolated tenant or clear that tenant's test mapping using the environment's reset. Start with a new fictional username and a fresh dedicated database when testing first-time signup. During recovery preserve the existing mapping, merchant, consent and writer generation.

## Fresh administrator

- In Billing → Payments select **Open AlgaPay approval**. Keep Billing open and capture the trusted installation label and setup exit.
- Enter a fictional sandbox username and select **Create sandbox account**. Open the simulated inbox and verify with its code. Save the access and recovery keys privately, outside the recording. Confirm a fictional business with no prior merchant. Reload after verification and business confirmation to check that the request and staged business persist.
- Capture the same installation label, business, required permissions, invoice summary sharing, optional PDF control, fees in contract currency and terms version. Leave PDFs unchecked, accept the terms, then select **Approve AlgaPay access**. Verify one approved connection and one merchant after a repeat submission.
- Follow **Open sandbox provider**. Capture the transition and the synthetic business, representative and settlement confirmations. Submit, follow the provider return, and use **Check status** in the original tab or **Refresh status** if already linked. Reload both views and compare the business, readiness and enabled methods.

## Interrupted verification

- With the operator selecting `review`, approve and open the provider, then leave before submitting. In Billing finish the initial exchange and choose **Resume verification**. Verify a new session opens for the same merchant. Leave one session until its ten-minute expiry, then use **Start a fresh session**. Returning without submitting leaves payments disabled.
- Submit the synthetic confirmations to reach pending review. Recheck both views. Use the private operator tool `resolve-demo-review.ts` to apply a restriction, then resolve it with `ready` or resume with the configured ready outcome. Compare the user-facing actions and sanitized merchant, connection, mapping, consent, grants and writer generation before and after.
- Use **Recover account** with a reviewer-held recovery key, then select an eligible business. For a seeded account with two memberships, configure the `demo-admin` access and recovery keys as described in the private README. Verify changing the business clears the optional PDF choice, and switching accounts clears the draft and consent choices.
- Reopen a consumed approval URL from the original browser before and after expiry. Check for generic Billing recovery instructions while the canonical status and Billing-issued recovery remain available. Test cancellation, expiry and an unauthorized business choice with isolated records. Rejected attempts must leave no additional grant or usable connection. Start a fresh request and verify the valid path.
- If the hosted environment permits post-commit exchange fault injection, drop the first response before PSA stores credentials, then use **Check status**. The bound retry should restore the original connection with one mapping and one consent record.

## Accessibility and evidence

Prepare Human Review owns the fresh browser walkthrough. Start with the private welcome-to-consent sequence at 360 px. At 360 px and desktop, check keyboard navigation and visible focus through account access, business selection, consent, provider handoff, return and recovery. Exercise invalid usernames, incorrect verification codes, missing business names, unchecked terms and incomplete provider confirmations. Verify inline errors, first-error focus, announcements and safe input after a recoverable error.

Exercise `ALGAPAY_SANDBOX_PRICING_UNAVAILABLE=1` and `ALGAPAY_SANDBOX_TERMS_UNAVAILABLE=1` independently. Approval should remain blocked. After removing each override, check that the selected business and optional PDF intent survive a retry on that review. Decline PDFs before approving and verify that PDF transfer is absent. Cancel a separate request and verify it grants no access.

Record each test ID, journey, deployment SHAs, viewport, fixture boundary and sanitized before/after counts. Use reviewer-local aliases for record comparisons. Redact all personal and banking data, keys, credentials, tokens, private identifiers, approval URLs and provider session links. The emulator Chromium check is fixture evidence. Use fresh captures of the private hosted pages for browser acceptance.

## Draft verification

| Test | No-server evidence | Features |
| --- | --- | --- |
| T001 | Private direct handlers register and verify an account, approve and exchange, and confirm hosted readiness and the same merchant and enabled methods in the v1 response. The cross-repository harness uses the actual PSA Billing service and v1 client against private handlers and verifies the matching merchant and enabled methods. | F001, F003–F005, F007–F009, F011, F014–F015 |
| T002 | Postgres tests cover registered and existing identities, recovery, membership enforcement, duplicate registration and concurrent approval. They check persisted membership, merchant, consent and terms. | F003–F006, F009 |
| T003 | Migrated handler tests cover unknown installation pairs, unauthorized merchant selection, unrelated exchange proofs, cancellation, expiry, same-browser spent-link replay, canonical status access and a fresh success. | F001–F002, F006, F009–F010 |
| T004 | Independent commercial outages block approval. Retrying preserves scoped review input, and approval with PDF declined grants only the connection permissions. Cancellation leaves no grant. | F007–F010, F017 |
| T005 | Private provider routes and Billing recovery tests preserve the original merchant, scope and writer generation. Expired sessions refresh, stale submissions fail, redirects leave readiness unchanged, and provider review, restriction and resolution affect enabled methods. | F011–F015 |
| T006 | Private static markup and DB failure injection cover inline validation, first-error autofocus, announced errors and restored safe inputs. The PSA emulator Chromium check covers its fixture at 360 px. | F016–F017 |
| First exchange response loss | The cross-repository Billing harness starts with zero credentials and mappings after simulated committed exchange response loss. The retained verifier recovers the original scope and one mapping. Private Postgres tests also check retry against persisted credential digests, unrelated reuse and invalidation after credential refresh. | F002, F009, F015 |

Private `npm test` with `ALGAPAY_TEST_HANDLERS=1` passed 12 tests using the runtime role. Two network tests were skipped because they require a served app. Migration 001–003 application, empty replay, runtime DDL denial, `npm run typecheck` and `npm run build` passed. The build emitted a workspace-root lockfile warning and completed.

At PSA implementation revision `6ee91d721696de0595e18a59b9a2b597cbeb3628`, the hardcoded currency contract passed 10/10. The emulator passed 34/34 with its optional Chromium fixture enabled. The affected Billing connection service, actions and component suites passed 123/123. Emulator and Billing builds and typechecks passed. Billing typecheck required an 8 GB Node heap after its default-heap attempt exhausted memory.

The private `scripts/verify-billing.ts` harness passed 1/1 against migrated PostgreSQL 16 using the actual PSA Billing connection service and v1 client, direct private handlers and an in-memory PSA store and secret store. It covers the post-commit first-exchange response loss followed by provider recovery, review, restriction and matching card-only readiness. The private README gives the harness invocation.

The PSA AlgaPay integration suite passed 49/49 across 11 files against disposable PostgreSQL 16 with a clean migration and the test secret provider configured to read the environment. The initial PostgreSQL attempt used the checkout's secret provider and hit fixture authentication errors. The separate Citus 12.1 attempt also hit the existing workflow data-store migration's `workflow_runs` colocation prerequisite with the CE-only migration directory. Citus was left unverified in this run. The PostgreSQL rerun includes the CE and EE sandbox scenarios.
