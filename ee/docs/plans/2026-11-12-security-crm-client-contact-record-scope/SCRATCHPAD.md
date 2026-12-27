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
