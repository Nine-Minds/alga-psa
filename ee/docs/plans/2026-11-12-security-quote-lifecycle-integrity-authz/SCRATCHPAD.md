# Scratchpad - Enforce quote lifecycle, ownership, approval and projection rules across quote actions and the quote API

- Plan slug: `2026-11-12-security-quote-lifecycle-integrity-authz`
- Created: `2026-11-12`

## What This Is

Working log for the consolidated quote security project. `source-findings.md` is the verbatim, lossless copy of the 16 source cards (do not edit). `PRD.md` and `features.json` are the working artifacts. Every finding is a judgment with evidence, not proof: confirm by reading code, fix + add a failing-without-the-fix regression test, or record why it is not real.

## Triage of findings against current main (2026-11-12, main at 88c634d5b5)

The findings were written against earlier merge commits. Status by feature (read-only code review; nothing was run):

| Feature | Card | Status on main | Notes |
|---|---|---|---|
| F001 | de4e55e2 | still present | `createQuoteAuthorizationKernel` `catch { return [] }` at quoteActions.ts ~324-336. `listQuotes` (~1011-1090) evaluates twice; second pass applies `decision.redactedFields ?? []` without checking `allowed`. Workflow runtime has the same swallow (`resolveBundleNarrowingRulesSafely` -> `runAuthorizationLookupInSavepoint(..., [])`, businessOperations/crm.ts ~918-938). REST `assertQuoteApproveAllowed` resolves rules without a catch. |
| F002 | caeea95a | still present (UI); REST fixed | REST `QuoteService.assertItemLocationsBelongToClient` exists (add/update/create). UI `addQuoteItem`/`updateQuoteItem` and `QuoteItem.create/update` have no location check (model has no location logic at all). `fetchQuoteItemLocations` (quoteAdapters.ts ~187) is not client-scoped. `publicQuoteView.loadPublicQuoteView` location query IS scoped by `client_id`. Also check `createQuoteFromTemplate` (~1313) which copies `location_id` via `copyQuoteItemsToQuote` onto a possibly different client's quote. |
| F003 | ec83750c | still present | `DEFINITIONS.quote.fields` has no cost/`internal_cost` entry. Also the action path `applyQuoteRedactions` only deletes top-level keys, so nested `quote_items[].cost` is never removed there either. |
| F004 | b8cd712f | still present | `archive()` ~706-725 returns `quoteService.archive` result raw. Same for update/create/approve/send/resend/cancel/submit/requestChanges/createRevision/remind/convert/addItem/updateItem/reorderItems. Only reads (`getById`, `list`, `listItems`, `listVersions`, `conversionPreview`) project. |
| F005 | 0e4c8e9d | still present | `Quote.update` (~313-340) and `updateIfStatus` (~369) revoke links only for cancelled/expired; `createRevision` revokes as `superseded` (~503-512); expire-on-read revokes (~80-91). `resolve` readOnly list = accepted/rejected/converted but no allow-list (quoteAccessLinks.ts ~274-297). `loadPublicQuoteView` rejects only template/draft; PDF route rejects only template/draft. Transition map: `rejected -> archived`, `expired -> archived`, `cancelled -> archived`, `draft -> archived` (only rejected leaves a live link). |
| F006 | 2bd73714 | still present (actions); REST not affected | Action schemas carry `created_by` (create base, line 49), `updated_by` (update, line 73), item `created_by`/`updated_by`. REST create/update schemas omit them and the service stamps `context.userId`. `selfApproval.ts` still only blocks when `ownerUserId` is a string equal to actor. `created_by` column nullable. |
| F007 | c040bf4b | still present | Revoke+mint transaction at quoteActions.ts ~716-726, no lock; migration 20261108000000 has only `uq_quote_access_links_token_hash` and non-unique indexes. Table is distributed on tenant only when `quotes` is distributed (migration comment). |
| F008 | b7517274 | still present | `decideQuote` stores `content_fingerprint` (hash) only; no snapshot anywhere (grep "snapshot" in decision/publicQuoteView/linkDecision services is empty). `updateClientLocation` is permissioned by client:update. |
| F009 | c60c8279 | still present | `QuoteService.updateItem/addItem/removeItem/reorderItems`, `QuoteItem.update/create/delete/reorder` and UI actions have no status check. Workflow action restricts to draft (moved to `shared/workflow/runtime/actions/businessOperations/crm.ts` ~1430-1465; the cited `handlers/crm.ts` path no longer exists). |
| F010 / F014 | edbc6e91 / e48bf14a | still present (REST send) | `QuoteService.send` ~559-580 has no approval-setting check. The second route in the card (generic PUT with `status`) is now closed for REST: `updateQuoteApiSchema` is `.strict()` without `status` and `QuoteService.update` throws BadRequest on `status` (alga-2026-0003002). The UI `updateQuote` still accepts `status` (F015). REST `resend` also calls `QuoteService.send`. |
| F011 | 0b23f4e6 | still present | REST `convert` ~839-860 checks `billing:update` + read-guard only. `QuoteService.convert` ~665. Actions require create+update but `assertQuoteReadAllowedForMutation` is a read decision. Workflow `crm.convert_quote` requires read+create+update but its record check is read. |
| F012 | 7de9beb4 | still present | `updateQuote`, `addQuoteItem`, `updateQuoteItem`, `removeQuoteItem`, `reorderQuoteItems`, `createQuoteRevision`, `deleteQuote` lack the `user_type === 'client'` rejection; `sendQuote`, `resendQuote`, `submitQuoteForApproval`, convert actions have it. |
| F013 | c68c8c7b | partly mitigated, `verifyFirst` | `opportunity_id` is still accepted by REST create/update and action create/update with no `opportunities:update`/existence/same-client check. But `QuoteService.update` no longer calls `onQuoteAccepted`; `onQuoteAccepted` now runs from `decideQuote` and `OpportunityService.linkQuote` only. Remaining effects to re-confirm: `recomputeAcceptedQuoteValues` queries `quotes` by `opportunity_id` (a forged link contributes to the target on the next recompute), `onQuoteSent` on send, action `updateQuote` status `sent` branch calls `onQuoteSent`. |
| F015 | 65026cea | still present (actions) | `updateQuote` accepts `status`; branches for `sent` (skips `approvalRequired`) and `accepted` (via `decideQuote` with an `msp_user` actor, no decision permission). `Quote.update` only checks the transition table. |
| F016 | 7743b9d7 | still present | Every REST mutation handler uses `assertQuoteReadAllowed` (resource billing, action read). `authorizeApiResourceAction` (authorizationKernel.ts) already supports an explicit action. |

Additional observations (not separate source findings; folded into the features above):
- Action-side `getQuote` does not strip `quote_items` cost (F003 / F024).
- `QuoteService.resend` via controller == `send` (same-status `sent -> sent` write allowed by `canTransitionQuoteStatus`); confirm it does not re-fire `onQuoteSent`.
- `duplicateQuote` (~1446) copies `opportunity_id` from the source quote; decide whether that is an intended link (F031).
- Public view `readOnly` is computed in `resolve`; the decision path (`decideInTransaction`) returns `settledOutcome` for non-sent quotes.

## Decisions

- (2026-11-12) One plan, shared mechanisms first. The 16 findings share 7 mechanisms (guard, lifecycle command, mutability rule, projection registry, link/snapshot, opportunity command, conversion authorizer); implementing them once closes the whole class and removes the REST/action/workflow drift.
- (2026-11-12) Do not build a second fail-closed bundle provider. If `2026-11-12-security-authz-kernel-and-workflow-fail-closed` has landed its provider/adapter, consume it; otherwise add one local quote factory and swap later. Quote-specific work here is the *call sites* and the action semantics.
- (2026-11-12) Editable-status set is an Open Question (PRD OQ1): default draft-only, but verify against the quote editor UI before enforcing so legitimate editing of pending/approved/sent quotes is not broken.
- (2026-11-12) Snapshot backfill is best-effort and explicit (legacy flag); never fabricate a snapshot for a decision made before the migration.

## Discoveries / Constraints

- Citus: `quote_access_links` is distributed on `tenant` only if `quotes` is; `quote_decisions` is `scope: 'tenant'` in `server/migrations/utils/tenantDb.cjs`. A partial unique index must lead with `tenant`. Stale pre-distribution rows can break `CREATE UNIQUE INDEX` (see skill `citus-migration-gotchas`). Dedupe live duplicates inside the migration before creating the index.
- `quote_decisions` already has `content_fingerprint` and `agreement_version` columns (migrations 20261101130100/130200); the snapshot should bind to the decision row, not replace the fingerprint.
- `createQuote` currency resolution must keep respecting client/tenant defaults (no hardcoded currency).
- Do not render IDs in any UI added for this work (project rule).
- Existing tests to extend rather than duplicate: `server/src/test/unit/api/quoteAuthorizationParity.contract.test.ts`, `apiQuoteRedactionResponses.test.ts`, `quoteUpdateLifecycle.test.ts`, `quoteServiceTenantScoped.contract.test.ts`; `packages/billing/src/actions/quoteAuthorizationParity.contract.test.ts`, `packages/billing/tests/quoteAuthorization.contract.test.ts`, `packages/billing/src/services/quoteAccessLinks.db.test.ts`; integration: `server/src/test/integration/quoteLifecycle.integration.test.ts`, `quoteDecisionService.integration.test.ts`, `quoteLinkDecision.integration.test.ts`, `quoteSelfApproval.integration.test.ts`.

## Commands / Runbooks

- Locate callers: `grep -rn "assertQuoteReadAllowed\|assertQuoteReadAllowedForMutation\|authorizeQuoteRead" packages server/src shared`
- Verify no read-only guard on mutation paths after the change: contract test scanning `ApiQuoteController` mutation handlers and `quoteActions.ts` exports.
- Public-link repro for F005: mint link on a rejected quote, archive via REST `POST /api/v1/quotes/{id}/archive`, `GET /api/quote/{token}` and `/pdf` must fail.

## Links / References

- Source cards and PRs listed in `PRD.md` "Source cards"; verbatim in `source-findings.md`.
- Sibling plans: `ee/docs/plans/2026-11-12-security-authz-kernel-and-workflow-fail-closed`, `2026-11-12-security-api-key-principal-scope-propagation`.
- Key files: `packages/billing/src/actions/quoteActions.ts`, `packages/billing/src/models/quote.ts`, `packages/billing/src/models/quoteItem.ts`, `packages/billing/src/services/{quoteAccessLinks,quoteDecisionService,quoteLinkDecisionService,publicQuoteView}.ts`, `server/src/lib/api/{controllers/ApiQuoteController.ts,controllers/apiRecordProjection.ts,controllers/authorizationKernel.ts,services/QuoteService.ts,schemas/quoteSchemas.ts}`, `shared/lib/quotes/quoteStatusTransitions.ts`, `shared/workflow/runtime/actions/businessOperations/crm.ts`, `packages/authorization/src/kernel/selfApproval.ts`.

## Open Questions

- See PRD "Open questions" 1-5 (editable statuses, client change with located items, snapshot shape and PDF rendering, projection registry location, ownership transfer).
- Is `quotes:approve` the right transition permission for `markAccepted` by MSP users, or should there be a distinct decision permission? (F015 note.)

## December 27 draft and baseline review

The baseline is `ecd1fe7b1a`. The bundle narrowing provider and authorization subject resolver were already available. REST carried the API key ID and used `hasApiContextPermission` for the effective user and any delegated principal. The quote guard reuses these adapters and keeps the key ID in the authorization subject.

| Finding | Baseline evidence and draft regression |
|---|---|
| F001 | `packages/billing/src/actions/quoteActions.ts:344–381,1085–1129` interpreted failed rule loads as an empty rule set and performed a second list decision. T001 forces rule loading to throw during database-backed action reads, list and update. T002 counts the decisions and checks the projected page and total. |
| F002 | `packages/billing/src/lib/adapters/quoteAdapters.ts:201–221,724` resolved locations by tenant and location ID. REST already checked client ownership in `server/src/lib/api/services/QuoteService.ts:155–185,430–441`. T003 verifies action and REST writes, including a client change. T004 injects a historical foreign location and checks the render payload. |
| F003 | `packages/billing/src/actions/quoteActions.ts:449–458` removed top-level keys. The projection descriptors did not map internal cost aliases to line cost and currency. T005 checks restricted and unrestricted projection and nested REST line costs. |
| F004 | Archive already reused its **pre-write** projection at `server/src/lib/api/controllers/ApiQuoteController.ts:749–751`. Convert returned its result directly at lines 893–895. The post-write authorization gap remained. T006 changes the client's scope during a write and verifies the acknowledgement. |
| F005 | `packages/billing/src/models/quote.ts:314–330` revoked links for cancellation and expiration alone, and `packages/billing/src/services/publicQuoteView.ts:156` excluded drafts and templates alone. T007 checks archive rollback and commit, resolver opacity and the public status allow-list. |
| F006 | `packages/billing/src/actions/quoteActions.ts:899,959` admitted caller provenance, and `packages/billing/src/models/quote.ts:312` wrote the supplied creation owner. T008 forges the owner, checks the persisted actor and exercises both outcomes of the sole-approver policy. |
| F007 | `packages/billing/src/actions/quoteActions.ts:767–776` revoked and minted without locking a stable parent. T009 races replacement and checks normalized database uniqueness and pre-distribution duplicate cleanup. |
| F008 | `packages/billing/src/services/quoteLinkDecisionService.ts:277,317` stored a submission fingerprint. `packages/billing/src/services/publicQuoteView.ts:155–189` rendered subsequent visits from live rows. T010 changes the address, tax and line content after a decision and compares the stored projection and PDF render input. |
| F009 | `packages/billing/src/models/quoteItem.ts:167–185,351–375,484–540` did not enforce parent state before writing. T011 covers terminal states and a competing parent state transition. |
| F010 | `server/src/lib/api/services/QuoteService.ts:585–604` wrote `sent` and ran the publication hook without the tenant approval setting. T012 verifies draft refusal and one publication when an approved quote is sent repeatedly. |
| F011 | `server/src/lib/api/controllers/ApiQuoteController.ts:881–895` applied the create permission only to sales-order conversion. T013 verifies preview and conversion with a read/update user and checks action-specific update scope and client principal refusal at the shared guard. |
| F012 | `packages/billing/src/actions/quoteActions.ts:937–956,1172–1283` checked billing permissions without rejecting client principals. T014 supplies a client-side role with read, create, update and delete grants, attempts the MSP writes and exercises the allowed portal decision. |
| F013 | Verified against `server/src/lib/api/schemas/quoteSchemas.ts:106,130–137` and `server/src/lib/api/services/QuoteService.ts:359–384`. A generic patch could assign the association. `packages/opportunities/src/lib/quoteLifecycleHooks.ts:75–99` sums accepted and converted quotes by that column. A forged association could therefore contribute at the next recomputation. REST relink at `OpportunityService.ts:660–680` ran the new hooks without the unwind at lines 684–711. T015 verifies permission and client ownership plus evidence correction and accepted-value transfer. |
| F014 | Same publish bypass as F010. Generic REST status updates were already refused by `server/src/lib/api/schemas/quoteSchemas.ts:132–137` and `server/src/lib/api/services/QuoteService.ts:360–368`. The existing status tests remain relevant. REST resend now requires an already-sent quote. |
| F015 | `packages/billing/src/actions/quoteActions.ts:962–997` dispatched status changes from generic update. T016 checks approval, send, acceptance, timestamps, conversion, provenance and relationships through the strict action schemas. |
| F016 | `server/src/lib/api/controllers/ApiQuoteController.ts:448,477,528,555,886` and `shared/workflow/runtime/actions/businessOperations/crm.ts:1122–1146` used read authorization for mutation admission. T017 checks excluded update and delete scopes with a readable quote and scans mutation entry points. |

## Implementation decisions

- Business quote content edits require draft status. Business templates continue to have a null lifecycle state and remain editable. The editor already gated non-draft editing at baseline `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:1381`. Cancel now uses a named action. Change requests and revisions provide the paths back to a draft.
- A client change fails if a located item would point outside the new client. It also fails while an opportunity is linked. Creating from a business template clears inherited locations that the destination client cannot use. Explicit item overrides go through ownership validation.
- Generic create and update reject lifecycle, actor, conversion and opportunity fields. Opportunity-origin quote creation uses a dedicated command in the same transaction. Duplicates start without an opportunity. Ordered quote import uses the shared link command for its explicit association.
- Linking and unlinking apply opportunity read and update scope to both the previous and target records. A denied old opportunity blocks relinking because the operation would also change its evidence and accepted value.
- Approval and change requests use the scoped approve grant. The sole active approver exception applies to approval. MSP-marked acceptance retains the existing billing update permission and runs through the decision service.
- Ordered imports check the update decision when they mark the quote accepted and check the conversion grant in each conversion step. Acceptance can be committed before a conversion is refused. A caller with the necessary scope can resume the existing import.
- Projection descriptors live in the authorization package. The controller and actions recheck read access after writes. A restricted reader can request a fresh projected quote render. Stored PDF file IDs are withheld when a read decision has field redactions.
- Decisions store a versioned JSON snapshot, ID and digest on the tenant-distributed audit row. The snapshot includes the public payload and document template, model and line images. Decided views load it by default. Missing snapshots remain explicitly legacy. Legacy public rendering can still use current data. Creating a new signed file for a legacy acceptance fails when its snapshot is unavailable. The snapshot is append-only through application writers. Citus 12.1 rejects triggers on distributed tables, so the migration enforces snapshot completeness and the reader verifies the digest.
- REST send publishes a quote, and the MSP send action also handles delivery. Resend and remind do not re-publish. Replacement links serialize on the quote row, with retry limited to the new normalized-recipient unique index. The transaction covers the live link change. Email delivery remains outside that transaction.
- Links on accepted, rejected and converted quotes remain read-only. Other statuses, including superseded quotes, return the unknown-token outcome. A replaced link on a still-visible quote retains its existing replacement outcome.
- Email-link decisions lock the quote before claiming the link, in the same order as replacement and revocation. They validate the fingerprint and capture the snapshot under repeatable read and retry serialization failures. This keeps mutable address and tax inputs consistent during signing.

## Test matrix evidence

| Test | Regression entry point |
|---|---|
| T001 | `quoteDecisionService.integration.test.ts` faults rule lookup on action get, list and update. `quoteActionAuthorization.test.ts` faults the read and mutation phases independently. |
| T002 | The action list database case counts evaluations and verifies the total and redaction from the retained decision. |
| T003 | `quoteDecisionService.integration.test.ts` and `quoteApiContract2902.integration.test.ts` cover item admission and an incompatible client change. The template and duplicate tests exercise the same model adapter. |
| T004 | The action render database case keeps a local address and omits the historical foreign address. PDF rendering shares the adapter. |
| T005 | The REST read database case and projection unit suite verify cost, cost currency and margin aliases on nested records and unrestricted reads. |
| T006 | `apiQuoteRedactionResponses.test.ts` covers individual mutation shapes and denied follow-up reads. The REST client-change case verifies a genuine post-write scope change. |
| T007 | `quoteAccessLinks.db.test.ts` verifies rollback, archive, expiration and revision revocation. `quoteLifecycleSecurity.contract.test.ts` pins the allow-list, including unknown statuses. |
| T008 | The database action case attempts to overwrite the creator and creation timestamp in the model and exercises both the blocked and sole-approver paths. |
| T009 | The action database case races resend and reminder after an initial delivery. The link database case races replacement, the retry unit case injects a Citus-suffixed uniqueness conflict, and the migration suite checks direct duplicate insertion and retention of the newer link. |
| T010 | The decision database case changes address, tax and line content after signing and checks equality of the public projection and the signed PDF HTML passed to Chromium. The link-decision suite exercises fingerprint mismatches. |
| T011 | The database writer case covers all retired and decided states, all four line writes, header edits and a competing parent-row update. |
| T012 | The REST database case checks approval-required draft send and resend and publication once. The billing send suite exercises draft publication with approval disabled. |
| T013 | The REST conversion database case preserves preview and denies conversion with no create permission. Guard tests exercise client and update scope denials. The ordered-import case verifies the real conversion gate and resuming the accepted quote after refusal. |
| T014 | The database action case gives a Client Admin billing rights, checks denied authoring and verifies portal acceptance with optional item deselection. |
| T015 | The opportunity database case checks both grants, client matching, authorization to update the old opportunity, evidence correction and accepted value on both opportunities. |
| T016 | Action integration and REST schema/service tests reject lifecycle and provenance fields. The sole-approver database case covers named approval. |
| T017 | The REST database case checks the API-key identity passed into bundle evaluation and verifies refusals for header update, delete, item add/update/delete/reorder, send, cancel, archive, submit, revision and conversion on a readable quote. Action and REST contracts verify the mutation admission paths. |
| T018 | The shared lifecycle contract pins command mappings, status constants and guard use across billing actions, REST and workflow. The worker retains its existing persistence adapters and uses the workflow publisher permission lookup. |

## Verification record

- The focused authorization and projection suites passed 24 tests. The action, REST projection and lifecycle contracts passed 125 tests. The additional link retry and lifecycle checks passed 20 tests. The worker startup suite passed 6 tests.
- The final focused authorization, projection, lifecycle and public page unit run passed 57 tests.
- The final isolated PostgreSQL run passed 131 tests across quote decisions, link decisions, line images, REST and ordered imports. The separate link lifecycle and concurrent replacement suite passed 13 tests. The action-level delivery race used real quote and link tables, with email delivery and PDF storage stubbed.
- The PostgreSQL workflow suite passed all 19 tests. A focused rerun verified the conversion command after its state check moved into the shared lifecycle module.
- Both migrations passed the isolated fixture on PostgreSQL and single-node Citus 12.1. The fixture starts with duplicate links before distribution, checks the surviving recipient link and verifies the snapshot completeness constraint on new writes. Migration lint exceptions document why dedupe and uniqueness share a transaction and why the legacy snapshot columns already satisfy the new check.
- Authorization, opportunities and billing workspace builds and typechecks passed. The workflow worker build completed TypeScript compilation and runtime import validation. A targeted TypeScript check of the quote and opportunity controllers and services and both public quote routes passed.
- The full CE Turbopack build failed because its file tracer tried to read the protected workspace tenant-secrets directory. The Webpack recovery reached its configured Node heap limit. The full server TypeScript check reached its heap limit at both the default and 10.5 GB. No successful full application build or server-wide typecheck is claimed.
- The PDF regression exercised the production HTML rendering path with the browser boundary replaced by a capture of the rendered HTML. It verified signed content rather than PDF byte equality.
- `git diff --check` passed for the final staged patch. The repository PRD and source findings match the supplied files byte for byte.

## Review follow-up

| Finding | Behavior and regression evidence |
|---|---|
| F017 and F033 | Copy operations authorize source reads and destination creation separately. The destination carries the selected client, new creator and initial status. The shared create evaluator applies any client-scoped read rules to the destination too. The action database test exercises denied source and destination scopes, a newly owned duplicate, and creation of a clientless template. The workflow database test checks separate published read and create rules and verifies that denials leave no copied record. |
| F024 and F025 | Conversion actions return a success acknowledgement when quote read access is lost after conversion or when either read decision restricts fields. The acknowledgement carries no quote or destination record data. Action tests cover unrestricted nested invoice charges, source and result redactions, and loss of result read access. |
| F020 and F019 | Empty generic updates require an editable quote. Lifecycle-only transitions preserve stored amounts, and the decision service calculates final amounts before changing status. The database regression changes tax rates after acceptance and checks persisted header and line amounts after attempted edits, cancellation and archive. The REST integration verifies an empty update returns 409. Schema and action tests check that item actors come from the authenticated user and the original creator survives edits. |

The follow-up passed 122 unit and component tests, 135 PostgreSQL integration tests, 20 workflow database tests and 10 quote tax infrastructure tests. The billing build and typecheck, worker build and targeted server typecheck also passed.

### Conversion preview locations

F002 and F023 use the same tenant and client ownership boundary for conversion preview labels as for quote rendering. Billing and workflow previews share the location lookup. Historical foreign references and quotes without a client have null location labels. Locations owned by the quote client retain their names and address fallback.

The T004 regressions in `quoteDecisionService.integration.test.ts` and `quoteApiContract2902.integration.test.ts` exercise the action, workflow builder and REST controller against real quote and location rows. Both integration suites passed all 48 tests. The preview and projection unit suites passed all 33 tests. Billing typechecking and the workflow worker build also passed.
