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

## Quote lifecycle repair after `900fa8acaa`

The portal authenticates the viewer and checks tenant, client and quote visibility before loading the decision snapshot. The current lifecycle status comes from the authorized quote. Decision-time content, location groups, totals and pictures come from the verified snapshot. The rejection comment comes from the decision audit row. The portal maps snapshot line and location references to its existing display keys. Sent quotes keep live optional-item selection, and decisions with no snapshot retain the legacy live view. A stored snapshot that fails validation causes the detail and image reads to fail.

The initial repair scoped location resolution by tenant and client in both calculators. It still treated an existing `tax_region` as an override. The follow-up below closes that gap for unowned location references.

Workflow submit and send use one read projection of the resulting quote for both the nested object and the response fields derived from it. A denied read leaves the schema's null and empty values and the `no_op` acknowledgement. A redacted status suppresses both status aliases. A redacted timestamp suppresses `sent_at` independently. Delivery response metadata respects redactions on recipient sources. The workflow still records the actual change in its activity, audit and lifecycle events.

| Original finding | Review evidence |
|---|---|
| F001 | T001 and T002 in `quoteDecisionService.integration.test.ts` exercise failed bundle lookups and list projection. `quoteActionAuthorization.test.ts` faults the read and mutation rule providers. |
| F002 | T003 and T004 cover item write admission, render and conversion-preview labels, and foreign versus same-client location tax in portal decisions and workflow recalculation. See `quoteDecisionService.integration.test.ts` and `quoteApiContract2902.integration.test.ts`. |
| F003 | T005 in `quoteApiContract2902.integration.test.ts` covers nested costs. `apiQuoteRedactionResponses.test.ts` covers preview fields and unrestricted controls. |
| F004 | T006 in `apiQuoteRedactionResponses.test.ts` and `quoteApiContract2902.integration.test.ts` covers response projections. The `projects the entire response` cases in `businessOperations.crm.db.test.ts` compare serialized results for approval submission and sending, including repeats. |
| F005 | T007 in `quoteAccessLinks.db.test.ts` checks archive rollback, committed revocation and opaque lookup. `quoteLifecycleSecurity.contract.test.ts` checks the external status allow-list. |
| F006 | T008 in `quoteDecisionService.integration.test.ts` verifies creator immutability and the two approver cases. |
| F007 | T009 in `quoteAccessLinks.db.test.ts` and `quoteDecisionService.integration.test.ts` exercises concurrent replacement and recipient uniqueness. Migration coverage from the previous round is recorded above. |
| F008 | T010 in `quoteDecisionService.integration.test.ts` compares the public view and signed PDF HTML after live edits. `quoteLineImages.integration.test.ts` exercises real image storage with accepted, rejected and converted portal reads. `client-billing.quote.test.ts` covers snapshot validation, authorization and legacy reads. |
| F009 | T011 in `quoteDecisionService.integration.test.ts` exercises decided and retired states, empty updates and the parent-row locking boundary. |
| F010 | T012 in `quoteApiContract2902.integration.test.ts` verifies that required approval blocks draft delivery and that an approved quote publishes once. |
| F011 | T013 in `quoteApiContract2902.integration.test.ts` verifies conversion scope and permission while preview remains readable. `orderedQuoteImport.integration.test.ts` covers the resumable authorization boundary. |
| F012 | T014 in `quoteDecisionService.integration.test.ts` exercises denied Client Admin authoring and allowed optional selection at acceptance. |
| F013 | T015 in `quoteDecisionService.integration.test.ts` verifies client matching, link permissions and cleanup of old opportunity evidence and value. |
| F014 | The send finding shares T012. The baseline generic PUT allegation is refuted at `ecd1fe7b1a` by `server/src/lib/api/schemas/quoteSchemas.ts:132–137` and `server/src/lib/api/services/QuoteService.ts:360–368`. `quoteUpdateLifecycle.test.ts` retains the dedicated REST update checks. |
| F015 | T016 in `quoteDecisionService.integration.test.ts` verifies strict lifecycle and provenance inputs. T008 verifies the named self-approval gate. |
| F016 | T017 in `quoteApiContract2902.integration.test.ts` verifies that a readable quote still requires the actual update or delete scope. The authorization parity contracts pin the shared guards in server actions and REST. |

### Human Review replay

1. In **Billing → Quotes** (`/msp/billing?tab=quotes`), create a draft for a test client. Add a regular line, an optional line, a product picture and a location owned by the client. Inspect totals and the document preview. Verify that an incompatible client change or another client's location is refused.
2. Require quote approval. Try to send the draft. Submit it, approve as another authorized user in **Quote Approvals**, then send it to an isolated delivery recipient. Compare publication and activity on the original send and on a repeat.
3. In **Client Portal → Billing → Quotes**, verify another client cannot open the quote. Open as the intended client, toggle an optional line and accept it. Use a fresh quote for rejection and verify the recorded comment. Change the address and tax configuration in the test tenant, then reopen the decided portal quote and the public review link. Compare line selection, totals, address and pictures with their decision-time values. An undecided quote should continue to show live details.
4. Download the accepted signed PDF and inspect the signature and totals. Convert the accepted fixture with a principal granted billing read, create and update for that quote. Reopen the converted quote from the portal and compare its content with the accepted view.
5. Replay the tax and workflow database cases for historical cross-client references and complete response redaction. Use the repaired PR revision for the HTML guide and attach it from **Prepare Human Review**. The walkthrough for `900fa8acaa` is historical evidence.

### Repair verification commands

Run from `/home/alga/alga-psa` with the workspace PostgreSQL host and port exported as `DB_HOST`, `DB_PORT` and `TEST_DB_PORT`. Supply the existing local DB secrets through the environment. Use a separate `test_*` database for each database command. The suites recreate those databases. The application server is unnecessary.

```sh
SKIP_DB_TESTS=1 npm exec -w server -- vitest run --maxWorkers=1 \
  client-billing.quote.test.ts QuoteDocumentView.test PublicQuoteReview.decision publicQuotePreview \
  quoteAuthorizationParity quoteActionAuthorization quoteLifecycleSecurity apiQuoteRedactionResponses \
  quoteUpdateLifecycle quoteServiceTenantScoped quoteConversionService.preview quoteCalculationService \
  publicQuoteView.test publicQuoteFingerprint quoteAcceptanceFinalization quotePdfGenerationService \
  publicQuotePage publicQuoteOutcome publicQuoteApiBoundary quoteStatusWritePaths

TEST_DB_NAME=test_quote_review_decision npm exec -w server -- vitest run --maxWorkers=1 --testTimeout=60000 \
  quoteDecisionService.integration quoteLineImages.integration quoteLinkDecision.integration \
  quoteLifecycle.integration quoteSelfApproval.integration quoteDecisionNotification.integration \
  quoteApiContract2902.integration quoteImportOrdered.integration orderedQuoteImport.integration \
  quoteRequestChanges.integration quotePermissionResource.integration

TEST_DB_NAME=test_quote_review_tax npm exec -w server -- vitest run --maxWorkers=1 \
  src/test/infrastructure/billing/quotes src/test/infrastructure/billing/tax/taxRoundingBehavior.test.ts

TEST_DB_NAME=test_quote_review_workflow npm exec -w server -- vitest run \
  --config vitest.workspace-db.config.ts businessOperations.crm.db
TEST_DB_NAME=test_quote_review_links npm exec -w server -- vitest run \
  --config vitest.workspace-db.config.ts quoteAccessLinks.db
SKIP_DB_TESTS=1 npm exec -w server -- vitest run --maxWorkers=1 \
  --config vitest.workspace-unit.config.ts index.startup.test.ts

npm run build -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck -w @alga-psa/client-portal
npm run build -w @alga-psa/client-portal -- src/actions/client-portal-actions/client-billing.ts \
  src/components/billing/QuoteDetailPage.tsx --format esm --external @alga-psa/product-extension-actions \
  --external /fonts/DigitalNumbers-Regular.ttf --out-dir /tmp/quote-repair-portal-build
npm run build --prefix services/workflow-worker
NODE_OPTIONS=--max-old-space-size=11520 npm run typecheck -w server
EDITION=community NEXT_PUBLIC_EDITION=community NEXT_TELEMETRY_DISABLED=1 \
  NEXT_DIST_DIR=.next-quote-repair-check NODE_OPTIONS=--max-old-space-size=10240 \
  npm run build:turbo -w server -- --experimental-build-mode compile
```

The workflow and link runs used the workspace Vitest aliases and only `server/vitest.globalSetup.js`, since these suites bootstrap their own databases. For the before/after comparison, the Vitest config used a pre-load hook that returned `git show 900fa8acaa:<path>` for `client-billing.ts`, `quoteCalculationService.ts`, `crm.ts` and `crmWorkerDal.ts` at their original module paths. The new tests and all other modules were loaded from the working tree. Use the filters `decided quote reads|quote client’s locations|keeps portal content|projects the entire response` to repeat the baseline comparison.

### Repair results

- The final portal, decision and line-image run passed 98 tests across three files. It includes the signed PDF HTML regression, which verifies the renderer input after post-decision changes. The broader unit and contract run passed 207 tests across 22 files. The link database suite passed 13 tests and the worker startup suite passed 6.
- The four targeted PostgreSQL regressions passed with the repair and failed under `900fa8acaa`. The baseline preview took 3,000 minor units in tax from the other client's location where 750 was due. The baseline worker recalculation took 3,500 total tax where 1,250 was due. The baseline portal image action returned the live line's image key on both decisions. The portal action baseline comparison also failed all three snapshot-status cases and the invalid snapshot case, and passed the two live and legacy controls.
- The expanded integration pass before the final fixture correction returned 223 passes and 7 failures. REST contract coverage passed 25 tests, request-changes passed 8, link decisions passed 22, ordered imports passed 27, decision notifications passed 22, and decision service coverage passed 25. Two new image cases had incomplete location fixtures in this pass. The final 98-test run supersedes those two results. The other failures involved the older conversion permission expectation, two lifecycle fixtures, the cold API child process and an approval timeout. The approval refusal was exercised independently in the decision suite. Baseline comparison also reproduced the old expectation that this denial would contain “own quote.”
- The broad tax and conversion infrastructure run returned 169 passes and 27 failures. Item tax derivation passed 10 tests, preview parity passed 5, rounding passed 3, conversion tax source passed 8 and converted first invoice passed 8. The failing files were quote conversion (15), quote infrastructure (11) and rich terms (1). The baseline conversion fixtures also try to write content after leaving draft. The baseline revision fixtures hit that same write guard and baseline rich terms uses a field excluded by the REST schema.
- The extra unit and contract selection initially returned 215 passes and 11 failures. Baseline source reproduced all 11 failures across the signed-filing mock (3), worker item-tax mocks (6), and self-approval source-text checks (2). The signed-filing mock does not provide the decision table. The source-text checks pin the retired call sites. The signed document was also checked by the passing database-backed HTML comparison and PDF generation tests.
- Billing build and typecheck passed. Client portal typecheck and the scoped tsup build passed with Next-owned assets externalized. The default portal `build` script has no tsup entry points. A scoped server TypeScript check passed for the quote and opportunity controllers and services, public quote page and PDF route, and portal quote page. It used the existing `server/tsconfig.json` through a temporary config with those entry points in `include` and `noEmit: true`. Full server typecheck exhausted the 11,520 MB V8 heap. CE Turbopack compile stopped when its tracer tried to read the protected `secrets/tenants` directory.
- Early overlapping database runs hit PostgreSQL's connection limit. The repair regressions were rerun with isolated databases. The repair adds no migration. The migration runs, email delivery and browser walkthrough from the earlier revision remain historical. No browser walkthrough was run here.
- An additional baseline run passed 115 tests and reproduced 14 older failures across the two quote lifecycle cases, 11 revision fixtures and the REST rich-terms case. The baseline cold API suite passed in this run.
- The Seattle application server was running at intake. Compose dependencies and a workspace source reconcile started it again after it was stopped. All test runs used direct database or action calls, and the application container was stopped for handoff.
- The isolated cold API rerun passed all 7 cases with the repair. The fresh-process case took about 132 seconds in this workspace.
- The final workflow database run passed all 40 tests, including 20 full-response cases. The first baseline matrix failed 10 of 18 response cases and passed its 8 controls. The added billing-email case failed on the baseline transition because it returned the protected delivery data. The baseline repeat returned no delivery data and passed. The workflow worker build passed TypeScript, runtime import and native storage import validation.

### Historical stored tax regions

Both calculators persisted location-derived values in `quote_items.tax_region`, the column also used for overrides. The shared resolver now requires a referenced location to resolve under the quote's tenant and client before trusting the stored region. An unowned or missing referenced location uses the client region or existing tax fallback. A location can have changed since the value was stored, so comparing its current region to the stored value cannot establish provenance. Overrides retain precedence on owned locations and on lines without a location. There is no migration or update to existing signed snapshots.

T004 in `quoteDecisionService.integration.test.ts` covers two clients with distinct region rates. It seeds the foreign location and its formerly persisted region and rate independently of authoring validation. It checks the preview rate and amount, the workflow draft recalculation, the accepted quote and line amounts, and the stored snapshot totals. The controls cover a same-client location, an override on an owned location, an override on a line without a location, and foreign lines with no stored override.

At `55a187ea1a`, the two stored-region cases failed while the two null-region controls passed. The baseline preview charged 3,000 minor units on the foreign reference instead of 750. The workflow persisted 3,800 minor units of total tax instead of 1,550.

```sh
TEST_DB_NAME=test_quote_stale_region npm exec -w server -- vitest run --maxWorkers=1 --testTimeout=60000 \
  quoteDecisionService.integration quoteLineImages.integration
TEST_DB_NAME=test_quote_stale_region_tax npm exec -w server -- vitest run --maxWorkers=1 --testTimeout=60000 \
  quoteItemTaxDerivation.test quotePreviewParity.test quoteConversionTaxSource.test
TEST_DB_NAME=test_quote_stale_region_workflow npm exec -w server -- vitest run \
  --config vitest.workspace-db.config.ts businessOperations.crm.db --testTimeout=60000
```

The follow-up passed all 69 quote decision and line image tests, all 23 tax infrastructure tests, and all 40 workflow database tests. The existing signed snapshot and PDF rendering regressions passed in the decision and line image run. Billing build and typecheck, the worker build and runtime import validation, and the scoped server TypeScript check passed. The application container remained stopped.

### Merge-base comparison and existing-suite repair

Earlier entries call several failing quote suites baseline failures. Those comparisons used earlier commits of this branch. At the real merge base, `ecd1fe7b1a`, every one of them passed, and the branch had broken them.

- The self-approval refusal lost its reason. Staff and REST callers got `Permission denied for quote action` where the merge base said `Cannot approve your own quote`. The shared authorizer now reports a blocked self-approval and the shared command restores that message. No quote status or field is disclosed.
- REST subject resolution and rule evaluation share one request cache again.
- Conversion and revision fixtures added lines to sent or accepted quotes. They now seed lines in draft and restore the status under test.
- The accepted-event fixture relied on the transition recalculating totals. `decideQuote` persists totals before the transition, so the fixture now seeds them.
- The ordered-import case expected `billing:update` alone to convert to an invoice. F011 requires create and update for every conversion.
- The self-approval source check, approval-subject, signed-filing, rich-terms and client portal suites were repointed at the shared authorizer, the REST contract and the decision snapshot.

## 2026-12-29: API reference follows the refused opportunity field

- The OpenAPI create and update bodies still listed `opportunity_id`, which the strict REST schemas now answer with 400. The field is gone from the source and from the generated SDK, chat and MCP registries. The ordered import still accepts it.
- Convert, resend and opportunity link and unlink descriptions state the permissions and status they need.
- Added direct cases for the refused field, resending a quote that was never sent, unlinking without quote or opportunity rights, duplicating a linked quote and unknown input on `crm.create_quote`.

## 2026-12-28: client change on a saved draft with located lines

### Decision

- The editor's edit save was one transaction per call: `updateQuote`, then each line. `updateQuote` refused a new client while stored lines still pointed at the old client's locations, so the re-sited lines were never sent. Writing lines first fails the same way against the stored client.
- `saveQuoteWithItems` now saves the header and full line list of an existing quote or business template in one transaction: delete removed lines, clear locations on kept lines when the client changes, `Quote.update`, write lines (non-discount first), reorder. Every submitted location is still checked by the write core against the new client.
- Every stored line must be named exactly once, as kept or removed. A line the editor never loaded fails the save with a "refresh and try again" error.
- The shared guard is unchanged (PRD open question 2): a header-only client change on a quote with located lines is still refused in `updateQuote`, REST and the workflow update. Create and create-from-template saves are unchanged.

### Evidence

- At `c462965eb2`, a database probe making the editor's first call (`updateQuote` with a new client on a draft with a located line) returned `Quote item location_id must belong to the quote client`.
- Database cases are in `quoteDecisionService.integration.test.ts` under `editor save of a stored quote`; component cases are under `QuoteForm saving a stored draft`.

### Tax region after a client change (not changed)

Draft line of 10000 minor units. Client A and its site are US-NY (10%), client B and its site are US-CA (5%). After moving the quote to client B and re-siting the line, the line keeps `tax_region` US-NY, rate 10, tax 1000 (total 11000). A new line at the same site gets US-CA at 5, so 500 was expected. Merge base `ecd1fe7b1a` produces the same numbers, measured by running its quote actions, models, calculator and schemas with `updateQuote` then `updateQuoteItem`. The stored region cannot be told apart from a deliberate override, so tax rules were left alone.

## 2026-12-28: editor save must not overwrite hidden fields

- At `0bf65ada70`, a user with the Finance Reviewer redactions (`internal_cost`, `margin`) who changed only a draft's title zeroed every line price and cleared every cost. The editor receives no `unit_price` or `cost` and sends 0 and null. At merge base `ecd1fe7b1a` only top-level quote keys were deleted, so lines arrived intact.
- `saveQuoteWithItems` now asks the read policy, on the stored quote and before writing, which header and line fields the user cannot read, and drops them from the header patch and each `QuoteItem.update`. It asks about the field, not the value, so a visible null still clears. New lines keep the entered values. A value typed over a hidden one is ignored.
- Columns the write path derives from each other are dropped together (terms text and block, unit label and code). On a client change, a hidden location or contact ends as null because it belongs to the old client.
- Cases: `fields the editing user cannot read` in `quoteDecisionService.integration.test.ts`.

## 2026-12-29: hidden prices are never stood in for with 0 (PR #5137)

### Decision

- A value the user cannot read is left out: of the draft (`price_hidden`, `cost_hidden`, no `unit_price`/`cost` keys) and of both save payloads. The editor shows "Hidden" with no control, and so do line totals, discount amounts, location, cadence, monthly and sidebar figures that rest on a hidden price. This replaces the earlier rule that a value typed over a hidden one is ignored: `saveQuoteWithItems` now refuses a submitted hidden price or cost on a stored line.
- Create-from-template rows carry `template_item_id` (an id, or null for a row the user added). The server fills unreadable fields from that template line under the template's read decision. It refuses an unknown or repeated id, an unmarked row while a price or cost is hidden, and a rule that serves no template lines (`quote_items`, `quote_item_id`).
- A restricted create keeps the stored template cost, even where the product's catalog cost has changed. An unrestricted create still takes the current catalog cost, so the two can differ.
- Currency: hidden prices are not copied into another currency, or when the template's currency is itself hidden. The create is refused.
- The projection has no rule that hides cost and leaves price readable: price derives from margin, which derives from cost. `internal_cost` hides both.
- `template_item_id` is checked for every caller, so a template line deleted between picking the template and saving now refuses the create for unrestricted users too.

### Not changed

- Editing a stored quote's currency keeps the stored numbers, hidden or not.
- `QuoteDetail` (the read view) still formats line money without a hidden state.
- A line keeping its tax region after a client change, and rules hiding `quote_items`/`quote_item_id` blocking edit saves.

### Evidence

- With `packages/` at `a5d675ee04` and the old form's payload, the Finance Reviewer template case stored `unit_price` 0 on every line and null on the hand-set costs. It passes with the change.
- `quoteDecisionService.integration` and `quoteLineImages.integration`: 150 passed. Billing quote unit and component suites: 617 passed. Billing build passed.
- Cases: `creating from a template` and `refuses a submitted hidden value` in the decision suite, `QuoteForm with prices and costs the user cannot read`, `QuoteLineItemsEditor with prices the user cannot read`, and `drafts of lines with unreadable values`.
- Follow-up: the `QuoteForm` conversion preview treats a missing amount, null or absent, as "Hidden"; a real 0 stays $0.00.
- Conversion preview redaction (action and REST): under `margin` and `internal_cost` rules the preview served real line `unit_price`/`total_price` and discount amounts while `getQuote` hid them. `policySource` carries redaction scopes, not field dependencies, so the preview item and discount sources now include `quoteSensitiveFields`. A rule that hides a line price now also nulls the carried discount's `discount_type` and `percentage`, as `unit_price` rules already did: both are resolved from prices. Descriptions, quantities and grouping stay.
- Evidence: a probe over 136 rule spellings found 52 that hide the line price in `getQuote`; 46 of those leaked in the preview before and none after. At `8064c04950` the eight `margin`/`internal_cost` cases of `serves no price anywhere in the conversion preview` (`restReadRedaction.test.ts`) and `hides the same prices in the conversion preview as in getQuote` (decision suite) fail; all pass with the change. Authorization 388, server projection/redaction units 531, decision and line-image database suites 151, CRM workflow database 49, `QuoteForm` suites 62. Authorization, billing and worker builds and the authorization, billing and server typechecks passed.

## 2026-12-29: merge of main 7726ee141f and QuoteDetail hidden state

### Merge decisions

- `orderedQuoteImportService`: main's `optionPermissions` also serves `orderedQuotePermissions`, so the `billing:read` requirement for `draft_contract` and `sales_order` moved into it. `authorizeQuote` still runs before each step; the steps take main's `mapping.metadata` signatures.
- `opportunityActions`: main's `createOpportunityInTransaction` plus this branch's `changeQuoteOpportunity`.
- The quote migrations are now `20261231150000_require_one_live_quote_access_link` and `20261231150100_add_quote_decision_snapshots` (renamed again on 2026-12-31, see below; on 2026-12-29 the old stamps collided with main's conversation migrations; a first choice of 09:00 was later than the CI clock, which the ESLint migration rule rejects). The card database's two `knex_migrations` rows (ids 1629, 1630) were renamed to match.
- Salesbuildr `applyInbound` needs no change. A `forbidden` refusal, also one after acceptance committed, parks the order as `attention/forbidden`; a retry continues the saved import. `QuoteAuthorizationRulesUnavailableError` marks the order `failed/internal`, which the next sync offers again.
- Generated OpenAPI, registry and pseudo-locale files regenerate with no difference. Quote create and update do not offer `opportunity_id`.

### QuoteDetail

- Line, location subtotal, summary and conversion preview amounts that are null or absent show "Hidden" (`quoteForm.sidebar.hidden`); a real 0 is still $0.00. `ProjectedConversionPreview` is shared with `QuoteForm`.
- Existing bug, not changed: line, location subtotal and preview amounts are minor units passed to the major-unit formatter, so they display 100x too large. Summary figures are correct.
- Cases: `QuoteDetail amounts the user cannot read`. Six of the seven fail on the previous component.

### Branch regressions found in the merge check

- Four cases in `unit/api/authorizationKernel.test.ts` and `kernel.ceMigratedFlows` T028 failed at `d5653aa4bf` and pass on main. Earlier rounds did not select either file. Quote reads use `createQuoteActionAuthorizer` since `db9c2111e7`; the tests now drive it.
- Six cases in `crmWorkerDal.quoteItemTax` and one in `businessOperationsCrmActionsTenantScoped.contract` also failed at `d5653aa4bf` and pass on main. The earlier entry calling the six worker mock failures baseline compared with a commit of this branch. The harness now has the row lock and draft status; the contract follows the reads that moved to shared resolvers.
- Comparisons with main need a worktree with its own copy of `node_modules`: a symlinked one resolves `server/…` back into this checkout.

### Evidence

- Authorization 606; billing quote suites 627; opportunities 222; `ee-salesbuildr` 114; every DB-less test file naming a changed source file, 2666 in 195 files (server config).
- Databases: migration 1, quote suites 341, quote and tax infrastructure 196, CRM workflow 49, access links 13, four REST/MSP redaction suites 61, Salesbuildr integration and unit 260.
- Authorization, shared, billing and worker builds; typechecks for authorization, billing, opportunities, client-portal and server (18 GB). Migration lint against origin/main passes.
- The full DB-less server suite (7,286 files) was not run to completion.

### Test environment notes

- `quoteLifecycleIntegrityMigration` is skipped unless `QUOTE_MIGRATION_TEST_URL` is set.
- Salesbuildr integration suites need a merged CE+EE directory in `TEST_MIGRATIONS_DIR`. On this VM they also need `inventory`, `reporting`, `tenancy`, `jobs/handlers` and the emulators resolved from source, through a temporary Vitest config, because the prebuilt `dist` folders do not resolve. `unit/integrations/salesbuildr/actions.test.ts` fails the same way on origin/main with those folders.
- CI `Validate Translations` on `8a69f9d613` found two earlier branch defects: `quoteDetail.banners.convertedTitle` had no locale entry, and three Afrikaans hidden-price errors used `jou` instead of `u`. Both are fixed; `npm run test:i18n` passes.

### CI follow-up on the pushed merge

- Fixed: two client-portal/migration ESLint errors, two intentional OpenAPI removals declared in `artifact-drift-allow.json`, `createQuoteActionAuthorizer` registered in the read-coverage contract (17 quote actions), and the quote migration test now runs without `QUOTE_MIGRATION_TEST_URL`.
- **Closed (2026-12-29):** workspace transfer carries signed quote snapshots as AMP 2.14. Contract: the package holds the content and signing hash unchanged; export and import verify them; import rewrites an explicit list of ids and file links, then rehashes. The destination hash is therefore not the signing hash. Paths are listed in `docs/reference/amp/spec.md` and `packages/jobs/src/lib/migrations/quoteSnapshot.ts`; coverage is `server/src/lib/migrations/ampWorkspaceQuoteSnapshot.db.test.ts`. A field added to the snapshot that names a record must be added to those paths.
- Not from this branch: `clients` `Contacts.serverPaging` timed out once; `Server unit shard 4` hung in checkout and ran no tests.

## 2026-12-31: merge of main 54e31f1ad3

- Migrations renamed to `20261231150000_require_one_live_quote_access_link` and `20261231150100_add_quote_decision_snapshots`, after main's newest at the time; the current names follow main's `20261231130100`. The card database's `knex_migrations` rows 1629 and 1630 were renamed to match.
- Main moved quote row tax into `shared/billingClients/quoteRowTax.ts`. The client-scoped location lookup and `resolveQuoteItemTaxRegion` live there now.
- The editor asks the server for draft tax. A hidden price is left out of the request and every figure resting on it shows "Hidden". `calculateQuoteDraftTax` refuses client principals.
- Main took AMP 2.14 to 2.17, so signed quote snapshots are AMP 2.18, stamped only when a decision holds snapshot content.
- Main's public-link submit recomputes a sent quote's stored totals through the tax engine before the fingerprint check. Kept as main has it.

## 2026-12-31: main's client-change tax release (#5257, #5258) and located lines

- A header-only client change on a draft with located lines stays refused (PRD open question 2). Main's header write cleared those sites; this branch keeps the refusal.
- `saveQuoteWithItems` clears kept sites first, then the header write releases and reports the old client's tax areas.
- A header-only change on a draft with no foreign site releases and reports tax areas as on main. `cleared_locations` is therefore empty in the client-change activity.
- The "Tax region after a client change" item above is resolved by main's release.
