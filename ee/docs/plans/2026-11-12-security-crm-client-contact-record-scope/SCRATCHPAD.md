# Scratchpad — Apply client/contact record scope to client and contact REST and action paths

- Plan slug: `2026-11-12-security-crm-client-contact-record-scope`
- Created: `2026-11-12`

## What This Is

Working notes for the implementer. `source-findings.md` is the lossless copy of the 13 source cards; do not edit it. Findings were written against earlier merge commits; the status below is from reading `origin/main` at c840595492 (2026-11-12). The local `main` checkout was 154 commits behind `origin/main` when this was written (it lacked `createClientScopeContext` entirely), so pull before implementing.

## Per-finding status on main (read-only check, 2026-11-12)

| Feature | Finding | Status on origin/main |
|---|---|---|
| F001 | deleteClient | PRESENT. `clientActions.ts:1161-1170` only `hasMspPermission(client, delete)`; lookup by id in its own transaction at ~1185; delete at ~1323; no `createClientScopeContext`/`permits`. |
| F002 | updateClient | PRESENT. `clientActions.ts:284-296` coarse `assertMspOrClientPortalOwnClientPermission`; `authHelpers.ts` internal users go straight to RBAC; load/update by id ~320/385. Scope is used only in the list actions (~766, ~934, ~1392, ~1554). |
| F003 | getClientPulse | PRESENT. `clientPulseActions.ts:1072-1123` coarse `client:read`, direct `clients` query by id; no scope context anywhere in the file. |
| F004 | deleteContact | PRESENT. `contactActions.tsx:495-520` coarse `contact:delete`, lookup by id; scope only used in getContactByContactNameId (~463), invitation list (~687), getContactByEmail (~1831). |
| F005 | updateContact | PRESENT. `contactActions.tsx:892-960` coarse `contact:update`, `ContactModel.getContactById` by id; destination client only checked for existence (~924). |
| F006 | getContactStats | PRESENT. `contactBentoActions.ts:177-211` coarse `contact:read` only; ticket summary does apply `createTicketReadScope` (row narrowing) but no `ticket:read` gate and no contact scope check; interactions and survey rows by contactId unscoped. |
| F007 | ClientService.list | APPEARS FIXED. `ClientService.ts:283-310` applies `clientNarrowing(...)` to data and count; `assertClientInScope` guards update/delete/location/merge. `verifyFirst`. Still check `create` (no create-in-scope check, ~405). |
| F008 | ContactService.list | APPEARS FIXED. `ContactService.ts:187-262` applies `contactNarrowing` to data and count; `getContactsByClient`, `getContactStats`, `exportContacts` also narrowed; update/delete call `assertContactInScope`. `verifyFirst`. REST `update` does not authorize a destination client (F016). |
| F009 | ContactService.update deactivation | PRESENT. `ContactService.ts:439-510` has no users update; web action does it at `contactActions.tsx:~1000-1004`. `visibility.server.ts` contact resolver has no `is_inactive` check; `clientDocumentAccess.ts:~93-110` checks only the user row. |
| F010 | exportContacts (location names) | PRESENT. `ContactService.ts:751-753` hand serializer, quotes only. |
| F011 | ContactService.exportContacts (stored formulas) | PRESENT, same sink as F010. `unparseCSV` (`packages/core/src/lib/csvParser.ts:91-107`) already neutralizes `=+-@\t\r`; a duplicate lives in `server/src/lib/utils/csvParser.ts`. |
| F012 | ContactModel.updateContact | PRESENT. `contactModel.ts:1093-1119` clientChanged cleanup covers manager and locations only; no migration adds `(tenant, contact_name_id, client_id)` to tickets; `ticketEmailSubscriber.ts:~316,~364` join contacts by `contact_name_id` only. |
| F013 | ApiClientController.getContacts | PRESENT. `ApiClientController.ts:83-140` `checkPermission` uses the controller resource (client) only, then `ContactService.list`. (`ContactService.list` now row-narrows but does not check `contact:read`.) |

Extras F014-F027 are added by the plan author for the shared mechanism and adjacent gaps; F016, F017, F020, F026, F027 are `verifyFirst`. F027 (REST/action contact create gate) was added after review.

## Decisions

- (2026-11-12, review 2) The PRD is now one PR (no slices, no follow-ups): the organizing mechanism is the client/contact command layer (authorizer, shared contact commands, scoped REST service seam, shared CSV encoder); lifecycle, move rule and notification joins are steps inside it; the migration is the last commit of the same PR. Hard requirement added: every clientLocationActions mutation is gated and cannot be on the F020 exception list (T025, T005). F007/F008 are explicit regression guards (T010, T011, T026 for the user-bound restricted key and apiKeyId narrowing, T027 mutation-style predicate guard). New tests: T025 location actions, T026 user-bound key, T027 narrowing guard, T028 client CSV import and merge, T029 non-ticket contact references on move, T030 every notification join site.
- (2026-11-12, review, superseded by review 2) PRD had a Delivery slices section: slice A (authorizer + record-scope gates) is the one PR; B contact lifecycle, C CSV export, D contact/ticket integrity are follow-up PRs under the same plan. Tests T021-T024 added for REST contact DELETE, transaction binding/row lock, contact create gate, and stats payload stability.

- (2026-11-12) One shared authorizer for client and contact mutations (F014) instead of patching actions: all four action findings and the REST write paths ask the same question (locked record + read prerequisite + action + destination on move).
- (2026-11-12) Concealment: out-of-scope target returns the existing not-found shape (matches `assertClientInScope`/`assertContactInScope` in REST).
- (2026-11-12) The two CSV findings stay separate features (F010, F011) with one shared fix (F022) so both source cards are closed explicitly.
- (2026-11-12) F007/F008 are not dropped though they look fixed: `verifyFirst` with a REST test as closing evidence.

## Discoveries / Constraints

- `createClientScopeContext` short-circuits via `probeTenantAuthorizationScope`; unscoped tenants pay one cached probe. Keep that property for the mutation gate.
- Kernel: delete inherits update rules through `packages/authorization/src/kernel/actionAliases.ts`; `authorizeRecordCreate` shows how to build an `authorizeMutation` evaluation against a candidate record with `rbacEvaluator: async () => true` (RBAC is already checked by the caller).
- REST: `subjectFromServiceContext(context)` (`server/src/lib/api/services/serviceContextSubject.ts`) folds the API key into the subject; `ApiBaseController.checkPermission` uses `hasApiContextPermission` per controller resource.
- `deleteEntityWithValidation('contact', ...)` runs in its own transaction; authorize in that transaction or lock earlier.
- Client portal users reach `updateClient`/logo actions through `hasClientPortalOwnClientPermission`; the gate must skip them (as `authorizeRecordCreate` does via `isClientUserType`).
- Existing authorization integration tests to copy fixtures from: `server/src/test/integration/authorization/clientContactScope.integration.test.ts`, `restMcpClientScope.integration.test.ts`, `createInScope.integration.test.ts`, `childRecordScope.integration.test.ts`.
- Sibling child-record actions in packages/clients (locations, notes, lifecycle, billing profiles, merge, avatar) have no scope reference on main (F020 inventory).

## Commands / Runbooks

- Read main without checking it out: `git show origin/main:<path>`; or `git archive origin/main <dirs> | tar -x -C <scratch>`.
- Integration tests (examples): `npx vitest run server/src/test/integration/authorization/clientContactScope.integration.test.ts` (needs the test DB; see repo test docs).
- Coverage gate for this plan folder: `python3 <scratchpad>/coverage.py 2026-11-12-security-crm-client-contact-record-scope @crm-client-contact-record-scope`.
- Find mismatched ticket/contact rows (counts only): tickets joined to contacts where `t.client_id IS DISTINCT FROM c.client_id` and `t.contact_name_id IS NOT NULL`.

## Links / References

- Source PRs (reviews): #4291, #4298, #4299, #4304, #4305, #4121, #4080, #3700.
- Key files: `packages/authorization/src/clientScopeAuthorization.ts`, `recordCreateAuthorization.ts`, `kernel/actionAliases.ts`; `packages/clients/src/actions/clientActions.ts`, `clientPulseActions.ts`, `contact-actions/contactActions.tsx`, `contactBentoActions.ts`; `server/src/lib/api/services/ClientService.ts`, `ContactService.ts`; `server/src/lib/api/controllers/ApiClientController.ts`, `ApiBaseController.ts`; `shared/models/contactModel.ts`; `server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts`; `packages/core/src/lib/csvParser.ts`.

## Open Questions

- See PRD "Open Questions" (move rule, 404 vs 403, ticket-entry paths that attach cross-client contacts).

## Draft implementation verification

Baseline `ecd1fe7b1a` is clean. The background client CSV row importer supersedes `importClientsFromCSV`. Both contact create entry points already use `createContactAs` with the candidate check. `getClientPulse` already performs the scope check ahead of its first client or child query.

- T020. From `server/`, `../node_modules/.bin/vitest run --config vitest.config.ts ../packages/authorization/src/recordMutationAuthorization.test.ts --coverage.enabled=false` passed all three cases.
- T022(a), T002 fast-path probe. `vitest run --config vitest.workspace-db.config.ts src/test/integration/authorization/recordMutationLock.db.test.ts --coverage.enabled=false` passed against disposable PostgreSQL database `crm_scope_card_65fd87eb`. A separate transaction hit PostgreSQL lock timeout on a competing contact move; the authorized transaction committed a write after the lock, and SQL capture recorded one cached tenant probe across two authorizations.
- `npm run typecheck -w @alga-psa/authorization` passed.

### Disposition of the source findings

| Finding | Resolution and evidence |
|---|---|
| F001 | `deleteClient` locks and authorizes before checking dependencies or cleaning up. T001 checks the concealed refusal and records the same PostgreSQL transaction ID for the successful lock and delete. |
| F002 | `updateClient` consumes the locked row from the shared authorizer. T001–T004 cover denied writes, the unscoped tenant, candidate creation and portal own-client editing. |
| F003 | Baseline `ecd1fe7b1a`, `packages/clients/src/actions/clientPulseActions.ts:1178`, already checks client scope before the first client or section query. T006 captures SQL for the denied request and exercises the admitted Pulse response. |
| F004 | `deleteContactAs` authorizes before running dependency validation and the shared cascade. T007 and T021 exercise child retention on refusal and cleanup on success. |
| F005 | `updateContactAs` checks the locked source and proposed destination before passing a patch to the model. T008 covers action and REST denials and admitted moves. |
| F006 | Contact scope precedes interaction, survey and ticket reads. Ticket aggregates require their own coarse permission. T009 and T024 cover the stable payload and bento composition. |
| F007 | Baseline `ecd1fe7b1a`, `server/src/lib/api/services/ClientService.ts:307`, already narrows data and count using the API-aware subject. T010, T026 and T027 pin that behavior. |
| F008 | Baseline `ecd1fe7b1a`, `server/src/lib/api/services/ContactService.ts:193`, already narrows data and count. T011 follows the PRD and F008 and expects the **narrowed** total. T026 covers both key principal shapes and T027 captures root SQL and the IDs supplied to hydration. |
| F009 | Shared contact commands update linked client users in the contact transaction. Portal visibility and document resolution use fresh state. T013 and T014 cover individual and bulk actions, the client-user filter, and fresh portal visibility checks. The existing-session document replay is pending Prepare Human Review. |
| F010 | Linked and primary location names pass through the same canonical CSV encoder as the other cells. T015 covers both location columns. |
| F011 | `ContactService.exportContacts` uses `unparseCSV`. T015 checks all six prefixes, quoted fields, embedded newlines and the header order. |
| F012 | Moves stop on live client-owned references. Merges move the parent records and contacts together. T016/T029 cover blocked and permitted moves, T017 covers the database invariant and ticket writes, and T018/T030 cover recipient selection. |
| F013 | The nested REST route requires `client:read` and `contact:read` before querying contacts. T019 checks 403, concealed 404 and the successful response. |

### Verify-first closure

- F007 and F008 use the baseline read paths and the regression evidence above. In a separate disposable database, a temporary copy of the REST suite stubbed `narrowing.apply` to return its input. T027 failed at the first restricted data query because the client predicate disappeared. The normal suite passed with production narrowing. The source implementation remained in place and the temporary test copy was removed.
- F016 and F017. The baseline REST services already called `assertContactInScope` and `assertClientInScope`. The write path now uses the locked mutation authorizer for read and action decisions, including each destination. T008, T012, T021, T022 and T026 exercise those paths. Client and contact DELETE controllers delegate existence and scope to the services.
- F020. `packages/clients/src/actions/crmMutationScope.contract.test.ts` enumerates exported writes, checks the two merge exports and four location exports, checks the portal bridge targets and checks the production client row importer. The allowlist names specific contract and interaction functions that write independently permissioned records. The tenant-level phone-type operation accepts type labels, checks `contact:update` and only deletes orphaned definitions. T005 pins those safeguards. See `packages/clients/src/actions/contact-actions/contactActions.tsx:642`.
- F026. `shared/models/contactMoveReferences.ts` rejects moves while a client-owned record refers to the contact, including indirect ownership through a related record. The existing invoice-copy recipient cleanup detaches those links in the move transaction. T029 checks the migrated schema inventory and exercises the direct and parent-reference queries in PostgreSQL, alongside constrained fixtures for tickets, interactions, projects, task comments, assets, billing-profile contacts, documents and contract acceptance. A contact-owned avatar stays with the contact.
- F027. Baseline `ecd1fe7b1a`, `packages/clients/src/actions/contact-actions/contactActions.tsx:604` and `:1327`, and `server/src/lib/api/services/ContactService.ts:341` already delegated to `createContactAs`. T023 exercises those action and REST commands with allowed and denied candidates.

### Ownership migration

The migration counts invalid ticket requester references, clears only the invalid `contact_name_id` values, and logs the mismatch count and the number of references cleared. It preserves tickets and existing null requester references. It creates the contact unique index before installing the deferred composite foreign key. Deferral lets a client merge reparent contacts and tickets in one transaction. Down removes the relationship and index. It does not restore cleared requester references.

The saved isolated Citus 12.1 fixture passed against this migration file. It counted and cleared one fixture mismatch, preserved the null requester, refused cross-client inserts and updates, accepted the paired ownership move, and passed rerun and down. T017 exercises the same repair and enforcement on the PostgreSQL workspace schema. The fixture count is a test result.

### Acceptance runs

- **Migrated PostgreSQL**. The standard server Vitest config ran 11 suites with seed `1798411201985` against the disposable database `crm_scope_card_final_65fd87eb`. All 181 tests passed. The CRM action and REST suites cover both API-key principal shapes, concealed writes, narrowed and unscoped SQL, scoped location and bulk writes, and CSV encoding. The database cases cover the closed single-client bundle, a single cached probe for a bulk client lifecycle command, row locking, transactional cleanup, contact ownership, and the migrated ticket constraint. The notification cases check the full-ticket and bundle selectors, comment authors, and the direct and accumulated requester sends.
- **Regression suites**. The standard server Vitest config ran 89 suites with seed `1798423320872` and passed all 735 tests against the independent regression database when a connection was needed. The EE payment regression run passed 23 tests across three suites. It included a check that profile enrollment changes use the supplied transaction and notify the workflow after commit.
- **Resumed failures**. The saved shuffled suite shared a contact between the move, read and lifecycle tests. The move and lifecycle tests now provision disposable scoped contacts. The service and action regression fixtures use the current authorization seam, preserve their behavioral assertions, and run alongside real database coverage. The contact-writer inventory now follows the shared commands and their events.
- **Type and build checks**. The full server TypeScript check passed with a 14 GiB Node heap. Typechecks passed for authorization, clients, block content, portal shared, client portal, tickets and shared. Package builds passed for authorization, clients, core, portal shared and shared. The existing build scripts for block content, client portal and tickets invoke tsup without inputs or a tsup config at the baseline. Explicit builds of the affected entry points passed, with the client portal's Next-provided extension module and public font left for the app build.
- **Production build**. The Webpack attempt exhausted its 8 GiB Node heap. The workspace-root Turbopack attempt encountered the protected tenant-secrets directory while scanning the source tree. A clean source snapshot using the same workspace dependencies and no secrets directory completed the Turbopack production build with exit 0. Build-time database access used the disposable test database.

### Review follow-up

- **T013**. Both bulk deactivation actions treat a NULL contact lifecycle flag as active, write the contact flag to true, and deactivate the linked portal user. Explicit reactivation still selects contacts marked inactive. Both new PostgreSQL cases failed against the previous filter because it reported zero contacts deactivated.
- **T027**. The SQL capture requires a contact ID predicate for each phone, additional email, location, display tag, and avatar hydration query. It resolves the predicate's PostgreSQL placeholders and checks the bound IDs against the fixture's authorized contacts. Removing the location query's ID predicate caused T027 to fail at the missing-predicate assertion even though the visible response still matched. The production predicate was restored. The earlier root narrowing control remains recorded above.
- **Follow-up verification**. Both PostgreSQL suites passed all 54 tests on the restored implementation. The lifecycle and writer regression run passed all 85 unit tests, and the shared package typecheck exited 0. No application server was started for verification.

### Draft repair decisions

| Plan case | Repair and evidence |
|---|---|
| T017, T022 | REST PUT keeps its requester when the client UUID changes case. The same persisted ticket loses the requester when it changes clients without a replacement. A mismatched explicit requester still returns 400, and a matching replacement still persists. |
| T013, T022 | Bulk reactivation uses the locked inactive-to-active transitions for its count, portal account updates and events. The two-transaction tests wait for PostgreSQL to report that bulk is blocked by the individual transaction before that transaction reactivates the contact and independently disables the account. Both scoped and unscoped runs leave the account disabled and publish exactly the individual transition. |
| T002, T004, T013 | The authorized client lock is shared with its contact cascade. One contact and 16 contacts each use one cached scope probe, one client authorization lock and one ordered set lock for combined archive, combined reactivation and REST archive. Tests cover legacy NULL flags and REST synchronization of already inactive contacts. Scoped tenants still authorize contacts individually. |
| T005 | The inventory resolves the TypeScript export table, including named exports, aliases and barrel forwards. Every runtime export needs a classification. Checks cover the production CSV row importer and exclude location and merge writes from exceptions. Profile reads that can materialize a system-managed default are recorded as exceptions to the actor-directed mutation gate. Both direct getters now authorize the parent read before reaching that maintenance operation. |
| T024 | The real bento consumes the contact stats payload when ticket read is denied. Interaction details and the average survey rating and response count render. The ticket tile stays empty and the stats payload keeps its existing shape. |
| T018, T030 | The inventory checks the shared requester join and both callers, the comment author join, the escalation requester and both direct and bundled comment attachment audience lookups. It includes independent predicate-removal controls. PostgreSQL cases still verify matching and mismatched recipients across the subscriber paths and now verify the public comment attachment audience as well. |
| T013, F009, F023 | Account deactivation and fresh visibility checks have automated coverage. The earlier resolver-only assertion did not establish an existing authenticated session. The executable replay below supplies that check when the managed application is available. |

#### Verification in this repair round

- From `server/`, `vitest run --coverage.enabled=false --maxWorkers=1` passed 181 tests across 13 PostgreSQL suites. This included the client/contact action and REST scope suites, ticket ownership, contact create and read variants, the client portfolio, related record scope, board escalation and AlgaPay payer autopay. The final focused run of `clientContactScope.integration.test.ts`, `restMcpClientScope.integration.test.ts` and `contactMoveOwnership.db.test.ts` passed 110 tests. After the profile getter repair, the T005/T002/T013 action rerun passed seven cases.
- The focused UI and contract run passed 101 tests across seven suites. T005 rejected all three forms of unclassified or ungated action exports. T030 rejected removal of each client predicate and removal of the common join at either of its call sites.
- A disposable copy with the earlier UUID and bulk lifecycle code failed the case-only requester check, both race checks at the persisted portal account assertion, and the client lock count check. The earlier layout failed the real component assertion at the missing survey rating. A separate T027 control removed the contact location ID predicate in the disposable copy and failed the hydration SQL check.
- `npm run typecheck --workspace=shared` and `NODE_OPTIONS=--max-old-space-size=14336 npm run typecheck --workspace=server` passed. `node --check` passed for the portal replay. An offline fetch stub checked the request order and frozen cookie header, then confirmed the script failed for a simulated post-deactivation file response.
- The workspace source timer and board health healing both restarted the server automatically during Draft. The card dev-server service and source timer were disabled, then the Compose server was stopped again. Verification used PostgreSQL, in-process route handlers and offline components. No live portal replay was run.

### Portal document replay for Prepare Human Review

Use the managed review app at the repaired revision. Re-enable the card's `dev-server` service with `alga-dev workflow-set-service-enabled --projectId=65fd87eb-b3d4-4ee1-9065-91ef872af9b5 --name=dev-server --enabled=true`. Resume the source timer with `systemctl --user start alga-workspace-source.timer`. Use a disposable client, active contact and password-authenticated portal user with `document:read`. Through the MSP client’s Documents section, upload a unique fixture file of at least 32 bytes, associate it directly with the client, and enable client visibility. Keep the original upload file available locally. Use a test API key with `contact:update` and scope on this client.

Prepare a local JSON fixture with mode `0600` outside the repository and the served review directory. Supply `baseUrl`, `tenantId`, `tenantSlug`, `portalUserId`, `portalEmail`, `portalPassword`, `contactId`, `documentId`, `expectedFile` (the original local file path), and `apiKey`. Run this from the repository root.

```sh
node ee/docs/plans/2026-11-12-security-crm-client-contact-record-scope/replay-portal-contact-deactivation.mjs /path/to/private-fixture.json
```

The script signs in through the credentials callback and verifies the issued portal identity. It checks HTTP 200 and an exact byte match for the first download, then deactivates the contact with the REST API. It repeats the identical document request with the cookie header saved at sign-in and requires HTTP 401 or 403, no attachment response and no fixture bytes. Record the two sanitized result lines and the review revision in the guide. Keep the private fixture, credentials, request cookies, and document contents out of evidence. Remove the disposable fixtures and revoke the test API key after recording the result.

### Translation and client ID case repairs

- **Translations**. `contactBento.surveyRating` had English plural forms only, which failed `validate-translations.cjs` with 24 errors. Added the forms to the nine other shipped locales and regenerated `xx` and `yy`.
- **Client ID case (T008)**. `PUT /api/v1/contacts/{id}` with the contact's own client ID in upper case returned 400 "still referenced by client records" for a referenced contact. PostgreSQL returns UUIDs in lower case and the REST schema accepts either case, so the string comparisons read it as a move. `canonicalUuid` (`packages/types/src/lib/uuid.ts`) now normalizes the incoming ID in `authorizeRecordMutation`, `updateContactAs` and `ContactModel.updateContact`, and `prepareTicketContactPatch` uses it too. The T008 regression failed with that 400 when the four source changes were removed.
- **Later covered**. Contact create, billing-profile contact writes, client merge and the record ID in `authorizeRecordMutation` were still comparing the caller's spelling at this point; the repair round after the `main` merge closed them (T033).
- **Results**. The five PostgreSQL suites (client/contact scope, REST/MCP scope, move ownership, mutation lock, import scope) passed 122 tests with `DB_PORT=5432` and a disposable `TEST_DB_NAME`; `.env.localtest` names port 5472, which nothing listens on. The T005, T024, T030 and related unit run passed 217 tests in 35 files, and the EE suites that use the contact model passed 139 in six files. Typechecks passed for authorization, shared and server. `validate-translations.cjs`, `find-missing-i18n-keys.cjs` and `test:i18n` exited 0. No application server was used.

### Contact page sibling reads

- **Gap (T009)**. `getContactPortalSummary` and `getContactRelatedWork` checked only `contact:read`. A restricted user could read portal sign-in state, projects and quote totals for a hidden contact by ID. Found while preparing Human Review; the PRD goal covers every by-id read in the contact bento actions. The T009 regression failed on the previous code with the portal summary returned.
- **Fix**. All four contact bento reads share one contact scope check. Related work also requires `project:read` for projects and `billing:read` for quotes, the permission the quote actions use. A caller without one of them gets an empty list for that section.

## Repair round: merge of `main`, contact groups, requester audit, client ID case

### Merge decisions (first merge, `main` at `fc4bfb24c5`)

- `portal/visibility.server.ts` selects both sides' columns (`client_id`, `is_client_admin`, `is_inactive`).
- `contactActions.tsx` keeps the shared-mailbox rules and `main`'s contact group membership. Single and bulk updates go through `updateContactAs` with `source` `ui` and `bulk_update`; CSV import passes `records_import` and REST `rest_api`, so the audit keeps actor and source.
- `ContactService` keeps `main`'s group links on every response. The update path reads groups only, because the command already read locations.
- `ticketEmailSubscriber.ts` keeps the requester client match, adds `main`'s `contact_group_id`, and keeps the `main_stream` refusal for named conversation threads.
- `visibilityGroupActions.integration.test.ts` stays deleted. The branch's only addition there was mock scaffolding, so no assertion was lost.
- Contact move references added by `main`: group memberships are removed in the move transaction (audited). Contacts, contact locations and invoice copy recipients are cleaned. Direct and parent references, project task comments and acceptance requests block the move. Acceptance decisions, contact emails and phones, marketing tables, portal invitations and users are not client-owned. Conversation tables hold no contact reference.
- Migration `20261227220000_enforce_ticket_contact_client.cjs` keeps its filename.
- Client change and notifications: `main` expected the requester to be notified of a client change. That requester belongs to the old client and is now cleared, so only staff are notified.

### Contact groups

MSP membership writes and `main`'s group actions use `authorizeRecordMutation`: group writes on the owning client, membership writes on the client and then the contact, in the lifecycle command's lock order. Portal admins keep the own-client path. `main`'s REST `ContactGroupService` applies the same rule to every write, with one request cache per command; affected contacts (including those `replaceMembers` removes) are locked in ID order. Its reads keep the read scope.

### Requester audit

`tickets.client_id` is `NOT NULL`, so a ticket with no client cannot be stored and no path needs that case. The shared rule is in `TicketModel` (`shared/models/ticketModel.ts`, create about line 1182): `requesterPolicy` is `refuse` or `drop`, and defaults to `drop` only for `boardFieldPolicy: 'fallback'`. A drop writes the internal activity `TICKET_REQUESTER_DROPPED` (`shared/lib/tickets/droppedRequesterTrace.ts`). On update, a drop keeps the current requester.

| Path (create unless noted) | Person waiting | Requester from another client |
|---|---|---|
| Inbound email `emailWorkflowActions.ts:1206` (callers `processInboundEmailInApp.ts:2885`, `registerEmailWorkflowActions.ts:566,612`) | No | Drop, trace |
| Portal `client-tickets.ts:1730` | Yes | Refuse; `toClientTicketActionError` returns `client-portal:errors.tickets.contactClientMismatch` |
| Recurring `generateRecurringTicketsForTenant.ts:461` | No | Drop, trace |
| Template API `ApiTicketTemplateController.ts:265` | Yes | 400 `BAD_REQUEST` from the template reference check (`ticketFieldReferences.ts`), before the model |
| Workflow `tickets.create` `businessOperations/tickets.ts:626` | No | Drop, trace |
| Workflow asset maintenance `assetMaintenance.ts:259` | No | An explicit contact is refused up front (`main`'s behavior); a default contact is filtered |
| Workflow update `tickets.ts:1017,1196` | No | `TicketModel` rule for the call's options |
| Workflow `contacts.assign_to_ticket` (`contacts.ts`), `clients.assign_to_ticket` (`clients.ts:2104`), update | No | Refuse the explicit input; a client change clears the old requester |
| Renewal `renewalTicket.ts:126` | No | Sets no contact |
| RMM alert `shared/rmm/alerts/ticketCreator.ts:135` (direct insert) | No | Filtered before insert, trace, primary contact may replace it |
| Huntress `huntress/incidents/ticketCreator.ts:85` (direct insert) | No | Same as RMM |
| Missed or completed call `autoTicketFromCall.ts:154` | No | Drop, trace |
| Create from call `telephonyActions.ts:1657` | Yes | `partyMismatch` |
| Teams guest intake `teamsGuestIntake.ts:277` | No | Drop, trace |
| Teams action `teamsActionRegistry.ts:1359` | Yes | Teams validation error, now also for a contact with no client |
| Service request `ticketOnlyExecutionProvider.ts:391` | No | Drop, trace |
| CSV ticket import `ticketRowImporter.ts:88` | Yes | Contact cleared with the existing `contactCleared` row warning (`ticketImportReferences.ts`), now also for a contact with no client |
| Migration job `entityAppliers.ts:890` | No | Drop, trace, job warning |
| Quote import `orderedQuoteImportService.ts:528` | Either | REST input is refused earlier; a stored contact is dropped |
| Inbound webhook `inboundActions.ts:157,261` (create, update) | No | Drop, trace |
| UI `ticketActions.ts:540,817,1281,1713`, `optimizedTicketActions.ts:3243` (create, duplicate, update) | Yes | Refuse with `features/tickets:errors.action.contactClientMismatch` (`ticketActionErrorFrom`, matched by error name); duplicate copies a consistent source |
| REST `TicketService.ts:2142,2370,2963` (create, update, from asset) | Yes | 400 validation error |
| Client merge | n/a | Moves tickets and contacts together under the deferred foreign key |

`shared/services/emailService.ts:388` also inserts a ticket, but the method has no callers and names columns that do not exist. Left unchanged.

### Second merge of `main`

`main` moved to `d65fb55e96` (93 commits, mostly full tenant export and import, AlgaPay and settings UI) while the first round of tests ran. It merged without conflicts as `30f15772f2`.

### Third merge of `main`

`main` moved again to `8beba6372b` (15 commits, mostly project screens and list columns). It merged without conflicts as `66ba6619ce`. On that commit the PostgreSQL set below gave the same 1675 passed and 5 skipped, EE RMM and Huntress 36 passed, the unit files 6336 passed, 3 failed, 3 skipped (`threecx`, `ticketResponsibilityActions`, `nativeTicketDataSource`, all of which also fail on `main`), EE unit 514 passed and the same 16 failed, typechecks passed for projects, server and ee/server, and `build:enterprise` succeeded. The `main` comparisons were run at `d65fb55e96`. The transfer suites were not repeated.

### Results after the second merge (code at `30f15772f2`)

- PostgreSQL suites, notification suites and `server/src/test/unit/migrations`, run serially with `DB_PORT=5432`, `TEST_DB_PORT=5432` and a disposable `TEST_DB_NAME`: 1675 passed, 5 skipped (192 files passed, 1 skipped). These include client/contact scope, REST/MCP scope, import scope, move ownership, mutation lock, the T005 inventory, `main`'s contact group suites, client merge, recurring tickets, the requester drop cases and `main`'s transfer table-coverage checks. EE RMM and Huntress integration: 36 passed.
- Unit files referencing touched modules, server config: 6334 passed, 2 failed, 3 skipped (576 files). Both failures (`ticketActions.moveToBoard`, `nativeTicketDataSource`) depend on test order and fail the same way on `main`. Other runs also hit `ticketResponsibilityActions` (same cause), `threecx` smoke (fails on `main`) and `webhook-sink` smoke (passes alone).
- EE unit: 514 passed, 16 failed. The same 16 fail on `main` (unresolved package subpaths and component imports).
- `main`'s transfer suites against a disposable CE+EE database: the eight files in `vitest.amp-workspace.config.ts` gave 78 passed and 2 failed; `tenantImport`, `ampWorkspaceBillingDetail` and `ampWorkspaceDirection` gave 12 passed, 11 failed, 16 skipped. The same failures occur on `main` (no authenticated user in the test setup), and none involves `tickets_contact_same_client_fk`.
- Negative controls (run before the second merge): the new requester tests (7) failed without the fix; the client ID case regressions failed when the contact create, billing contacts and merge engine changes were reverted one at a time; the from-asset check returned 500 without the error mapping.
- A fresh CE+EE database migrated (1654 migrations) and `tickets_contact_same_client_fk` is deferred. `validate-tenant-management.ts` passed. `generate-tenant-manifest.ts --check` still reports drift for marketplace, co-managed, email OAuth and migration attachment keys that `main`'s snapshot lacks; this branch adds only its own line.
- Typechecks passed for server and ee/server on the merged code, and for shared and the touched packages before the second merge. Translation validation passed. The enterprise production build (`build:enterprise`) succeeded on `30f15772f2`. No application server was used and no live replay was run.

### CI failures at `c8b06ee598`

The pull request's checks first ran once it was mergeable. What they found, and the fix:

- `contacts.add_to_client` and `contacts.move_to_client` (workflow actions) wrote `contacts.client_id` directly, so they skipped the contact move rule. They did so at `45282333c4` too. Both now lock the contact and call `assertContactCanChangeClient`; a referenced contact fails with `CONTACT_STILL_REFERENCED`.
- A new `shared` to `tags` dependency closed a cycle. `deleteContactAs` now takes `deleteTags` from its caller.
- Migration lint flagged `20261227220000`. The file keeps its shape and carries `migration-lint: allow` notes with the reasons. In production it takes locks: one unbatched repair while ticket writes wait, an index build while contact writes wait, and a foreign key validated in one statement (Citus) that scans `tickets` under lock.
- Generated `yy` pseudo-locales, the authorization entry point list and pinned read coverage, a source-text test for Teams guest intake, a clients Vitest alias, and tests whose fixtures or expectations assumed behaviour this branch changes.

Behaviour changes these tests exposed:

- A contact with service request submissions can no longer be moved to another client. `main`'s visibility test expected the move to succeed.
- A workflow client change that names no contact now clears the old requester.
- The REST time entry CSV quotes only the cells that need it.

`contractLineServiceMembershipAuthz` ("keeps a client whose usage was recorded while its deletion waited") was first recorded here as failing on `main` too. That was wrong: `main`'s CI passes it. `ClientService.delete` now authorizes through `authorizeClientWrite`, and the test stubbed only `assertClientInScope` for an actor with no user row. It now stubs both (33 passed).

Other "fails on `main`" notes below come from local comparison runs that may have used this checkout's built packages. Treat them as unconfirmed; CI is the better evidence.

### Fourth merge of `main`

`server/src/lib/utils/csvParser.ts` conflicted: `main` rewrote the parser in both the server and `packages/core` copies, which are identical on `main`. The server file stays the branch's re-export of `@alga-psa/core/csvParser`, and core carries `main`'s parser with the branch's header escaping.

### Results on the fourth merge (code at `9efa118e40`, `main` at `ec866f4d9e`)

- PostgreSQL suites, notification suites and `server/src/test/unit/migrations`, serial, disposable database: 1700 passed, 5 skipped (193 files passed, 1 skipped).
- Workflow client and contact action suites (`vitest.workspace-db.config.ts`): 37 passed. EE RMM and Huntress integration: 36 passed.
- Unit files changed by this branch: server 296 passed (39 files), EE 30 passed. `server/src/test/unit/product`: 766 passed. `packages/clients`: 1250 passed (173 files).
- Rerun of the server files that failed CI: 462 passed, 1 failed (the `contractLineServiceMembershipAuthz` case above, fixed afterwards). The two workflow suites in that list do not load under the server config and are counted in the workspace run.
- Typechecks passed for shared, clients, portal-shared, core, tickets, microsoft-teams, server and ee/server. `build:enterprise` succeeded.
- Artifact drift, `test:migration-lint`, `test:nx`, `test:i18n` and the circular dependency check passed.
- The wider set of unit files referencing touched modules was last run on `66ba6619ce`, not on this commit.

`4f087c38c7` in CI: two further failures. One was the `contractLineServiceMembershipAuthz` case. The other was `packages/clients` timing out at 5 seconds: `contactActions.workArrangement` (its first test loaded the action module inside the timeout; it now loads in `beforeAll`) and three `Contacts.serverPaging` tests, which this branch does not change and which pass locally.

### Review round: UI errors, auto-close warning, REST contact groups

- A mismatched requester reached the MSP UI and the portal as an unhandled error; both mappers now return an action error.
- The auto-close warning loaded the requester named by the event payload by ID alone. It now also requires the ticket's current `client_id`, and sends the requester nothing when the ticket is gone. Contact group copies are unaffected.
- Other requester lookups in notification code were checked. `internalNotificationSubscriber` and `webhookTicketPayload` read `contact_name_id` from the stored ticket row (not the event payload), which the foreign key covers; adding the explicit client match there is a follow-up. `surveySubscriber` also reads the stored row.

### Repair: client gate in `setContactGroupsForContact`

The MSP path authorized only the contact, because `resolveContactAndVerifyPermission` does. It now has its own gate, `authorizeContactGroupsWrite`: coarse contact update, then the client and then the contact through `authorizeRecordMutation` with one cache, refusing if the contact's client changed in between. The shared helper is unchanged for its other callers, and portal administrators still use it. T035 covers this. With the client step removed, both T035 cases and the T005 pin failed.

A test that polls `pg_stat_activity` must not do it inside the lock-holding transaction: the view is frozen at the transaction's first read.
