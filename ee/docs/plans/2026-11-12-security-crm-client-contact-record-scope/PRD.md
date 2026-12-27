# PRD — Apply client/contact record scope to client and contact REST and action paths

- Slug: `2026-11-12-security-crm-client-contact-record-scope`
- Date: `2026-11-12`
- Status: Draft
- Source findings: 13 (verbatim in `source-findings.md`; one feature per finding in `features.json`, F001-F013, plus shared-mechanism features F014-F026)

## Summary

Client and contact records are narrowed by bundle scope (closed single-client bundles, client portfolios, selected clients) when they are listed or read: `createClientScopeContext` in `@alga-psa/authorization` compiles the subject's rules into SQL for lists and answers `permits(resource, id)` for detail reads. The mutation, aggregate and nested-REST paths were never brought onto the same seam. A user or API key that holds the coarse RBAC permission (`client:update`, `client:delete`, `contact:update`, `contact:delete`, `contact:read`) can therefore act on a client or contact outside their scope by supplying a known UUID, read a client or contact's aggregates by id, and enumerate contacts through a nested route that checks the wrong resource permission. Two further defects sit in the same area: contact CSV export is a spreadsheet-formula sink, and contact deactivation/moves leave dependent state inconsistent (portal users stay active, old-client tickets keep emailing a moved contact).

This plan applies one command layer (a shared authorizer in front of shared contact commands, one scoped REST service seam, one CSV encoder) to every client and contact write path and export (server actions and REST services share it), closes the by-id read gaps, and fixes the contact-integrity and export defects as steps of that same layer, in one PR.

## Problem

Findings fall into five groups (all judgments with evidence, not proofs; see "How findings are handled"):

1. **Client/contact record mutations skip record scope** (F001, F002, F004, F005, plus sweep F018-F020). `updateClient`, `deleteClient`, `deleteContact` and `updateContact` call only the coarse permission helper (`assertMspPermission` / `hasMspPermission`; for internal users `hasMspOrClientPortalOwnClientPermission` delegates straight to RBAC) and then load and write by caller-supplied id. A selected-client-restricted user, or a single-client technician (who holds `client:delete` by default), can alter or delete an out-of-scope record. `updateContact` can also move a contact into a client the caller cannot see.
2. **By-id reads and aggregates skip record scope or the sibling permission** (F003, F006, F013, F021). `getClientPulse` loads any client and returns contacts, locations, notes, billing, asset, inventory, document and ticket summaries. `getContactStats` returns interaction and survey data for any contact id and ticket aggregates without `ticket:read`. `GET /api/v1/clients/{id}/contacts` checks only `client:read`, so a principal denied `contact:read` still reads contact PII.
3. **REST list scope** (F007, F008, plus F016, F017). The original findings said `ClientService.list` and `ContactService.list` ignore bundle scope and API-key principals. On main both now apply `createClientScopeContext(...).narrowing(...)` built from `subjectFromServiceContext(context)` to the data and count queries; these appear fixed and are carried as `verifyFirst` features to be re-confirmed (and closed with evidence), including the rest of the service seam (detail, search, stats, export, create/update/delete).
4. **Contact lifecycle and integrity** (F009, F012, F023-F026). REST `PUT /contacts/{id}` with `is_inactive` does not deactivate linked client-portal users (the web action does), so a deactivated contact keeps a live portal session and document access. `ContactModel.updateContact` moves `client_id` without detaching tickets; the ticket FK covers only `(tenant, contact_name_id)`, and the ticket email subscriber joins contacts to tickets by contact id only, so later updates on an old-client ticket email its title/description/metadata to the contact now at another client.
5. **Export injection** (F010, F011, F022). `ContactService.exportContacts` hand-serializes CSV and only doubles quotes, so a stored name, email, role, client name or location name starting with `=`, `+`, `-`, `@`, tab or CR is evaluated by a spreadsheet. The canonical `unparseCSV` already neutralizes these prefixes.

## Delivery: one PR with one seam

This plan is one PR. Its single organizing mechanism is the **client/contact command layer**: one place where a client or contact record is authorized, locked, changed and cleaned up, shared by the server actions and the REST services. Everything below is a step inside that seam rather than a separate deliverable:

- the record-mutation authorizer (F014) is the front door of the layer;
- the shared contact commands (F015) run update, move, delete and deactivate/reactivate behind that front door, so portal-user deactivation (F009, F023) and the client-move rule (F012, F026) are steps of the same transactional core that already holds the locked, authorized record, not separate mechanisms;
- the contact read/export surface of `ContactService` (F010, F011, F022) goes through the same scoped service seam as F007/F008 and emits through the shared `unparseCSV` encoder;
- the contact/ticket relationship (F012, F024, F025) is the invariant that the move rule in the shared command protects: the move rule is the write-side guard, the composite FK is the database guard, and the notification joins fail closed on any residue.

Commit order inside the PR (reviewable one commit at a time; each commit leaves the tree green):

1. Authorizer and its unit tests (F014, T020, T022a).
2. Client actions and `ClientService` onto the authorizer, including every location mutation (F001, F002, F017-F020).
3. Contact commands (update incl. move, delete, deactivate/reactivate), REST and actions onto them (F004, F005, F009, F015, F016, F023, F027), plus `getClientPulse`, `getContactStats` and the nested contacts route (F003, F006, F013, F021).
4. `ContactService` read/export confirmation and the `unparseCSV` export (F007, F008, F010, F011, F022).
5. Move rule and fail-closed notification joins (F012, F025, F026).
6. Migration: repair, then composite relationship (F024). Last, so the code that stops new mismatches is already in the same release (see Rollout).

The group-level acceptance criteria below are met when that PR merges. There is no deferred follow-up: nothing in this plan is carried to a later PR, and no feature is exempt from the authorizer except where a test-backed, file:line justification is recorded (see F020).

## Goals

- One shared, transaction-bound record-mutation authorizer for clients and contacts, used by every server action and REST service write, enforcing the action and its read prerequisite on the target (and, for a move, the destination) and concealing denied records as not found.
- Close every by-id read gap in the Pulse and Contact bento actions and the nested contacts route; add the missing sibling permission checks.
- Make contact lifecycle and client-move transitions single code paths shared by UI, REST and bulk operations, and make the contact/client/ticket relationship a database invariant with fail-closed notification joins.
- Route contact CSV export through the shared formula-neutralizing encoder.
- Re-confirm F007/F008 on main, close them with evidence, and extend their service seam to the rest of the REST surface.

## Non-goals

- Changing the bundle/rule model, adding rule templates, or changing how list narrowing is compiled (reuse `clientScopeAuthorization`, `clientScopeSqlAdapters`, the kernel and `recordCreateAuthorization` as they are).
- Client-portal own-client behavior (portal users update their own client through the existing `assertMspOrClientPortalOwnClientPermission` path, which stays).
- Ticket/asset/project/document record scope (separate plans own those resources).
- Redesigning portal sessions beyond rejecting a user whose contact is inactive.
- Production-readiness extras (metrics, audit logging, feature flags) unless asked.

## Users and Primary Flows

- MSP internal users with scope-restricted bundles: must see and change only in-scope clients and contacts, by UI, by direct action call, and by any REST/MCP key they own.
- API keys bound to a restricted user or assigned a selected-client bundle: same, via REST.
- Unrestricted MSP users and tenants with no published bundle assignment: no behavior change and no extra queries beyond the single cached tenant probe.
- Client-portal users: own-client edits unchanged; a deactivated contact's portal user loses access immediately.
- Managers opening contact CSV exports: cells are inert text.

## Shared mechanism (design)

**Record-mutation authorizer** (new, in `packages/authorization`, beside `clientScopeAuthorization.ts` and `recordCreateAuthorization.ts`). Signature shape: `authorizeRecordMutation(trx, { tenant, user|subject (with apiKeyId), resourceType: 'client'|'contact', action: 'update'|'delete', recordId, destination?: { clientId } })`.

1. Run inside the caller's write transaction; `SELECT ... FOR UPDATE` the target row (tenant-scoped) so the decision and the write see the same record.
2. Read prerequisite: `createClientScopeContext(trx, tenant, user).permits(resource, id)`. False means not found (concealed), and nothing downstream (dependency inspection, cascade, events) runs.
3. Action decision: evaluate the action (kernel `authorizeMutation` with the locked record's `clientId`, same construction as `authorizeRecordCreate`; delete inherits update rules through `actionAliases`).
4. Move: when a contact's `client_id` changes, also evaluate the proposed destination client (read prerequisite plus update on the contact against the destination).
5. Fast path: a tenant with no published bundle assignment (`probeTenantAuthorizationScope`) returns allowed with one cached probe, exactly like the list narrowing. A fault while resolving subject or rules propagates and denies (fail closed).
6. REST callers pass `subjectFromServiceContext(context)` so the API key's bundles are folded into the subject; REST and actions evaluate identical policy.

**Shared contact commands** for update (including move), delete and deactivate/reactivate so UI actions and `ContactService` run one transactional core: authorize, perform, deactivate linked client users on deactivation, clean children, then emit events after commit.

**Shared CSV encoder**: contact export builds row objects and calls `unparseCSV(rows, headers)` (neutralize leading `=+-@\t\r` before RFC 4180 quoting). `server/src/lib/utils/csvParser.ts` duplicates `packages/core/src/lib/csvParser.ts` (LEVERAGE duplicate-code marker); keep them in lock-step or collapse to one.

LEVERAGE note: the same "locked-record + scope + action" shape will be needed by ticket, asset and project mutations; keep the authorizer resource-generic in signature even though only client/contact adapters are wired here.

## Per-area fix approach

| Area | Finding(s) | Approach |
|---|---|---|
| `updateClient`, `deleteClient` | F001, F002 | Call the mutation authorizer after the tenant lookup, inside the write transaction (re-do the lookup under the lock for delete; today it uses a separate transaction before the delete transaction). Out-of-scope returns the existing not-found shape. Client-portal own-client path untouched. |
| Other client mutations | F018, F019, F020 | Apply the same gate to `createClient` (candidate record via `authorizeRecordCreate`), `importClientsFromCSV` (each candidate row) and `clientMergeActions` (both source and target client), logo upload/recrop/delete, deactivate/reactivate/mark-inactive/active with contacts, `updateContactsForClient`, and **every `clientLocationActions` mutation (create, update, delete, set-default and any other exported write): these are hard requirements, not eligible for the exception list** (tests T004, T025, T028). Inventory the remaining sibling note/lifecycle/billing-profile/avatar actions (T005): each is gated, or recorded on the exception list with a file:line reason that it is already reached only through a gated parent. |
| `getClientPulse` | F003 | `createClientScopeContext` once in the transaction; `permits('client', id)` before the client row or any child section; reuse the admitted client; not-found when out of scope. |
| `deleteContact`, `updateContact` | F004, F005, F015, F016 | Mutation authorizer in the transaction before dependency inspection; authorize source and destination client on a move; REST `ContactService.update` gets the destination check too; REST `ContactService.delete` asserts scope on the write transaction (test T021: out-of-scope DELETE is 404, nothing deleted). |
| `getContactStats` | F006, F021 | `permits('contact', id)` first (not found); require `ticket:read` before `fetchTicketSummary`, else omit ticket aggregates (stable payload shape, bento UI consumers tolerate an empty ticket section; test T024). |
| `ContactService.create`, `createContact` | F027 | `authorizeRecordCreate` for the candidate contact's client in the create transaction, with the API-key subject on REST (test T023). |
| `ClientService.list`, `ContactService.list` | F007, F008, F016, F017 | `verifyFirst`, carried as explicit **regression guards**: these already pass on main, so the tests (T010, T011, T026, T027) pin the behavior rather than fail-before-fix. Cover both principal shapes (an API key assigned a selected-client bundle, and a key bound to a restricted user), with the subject carrying user and `apiKeyId` into data, count, detail, search, stats and export queries. T027 is a mutation-style guard: it asserts the narrowing predicate is present on both the data and count SQL (and every hydration query), and the plan's check is that stubbing the narrowing to a no-op makes T027 fail. |
| `ApiClientController.getContacts` | F013 | Require `client:read` and `contact:read` via a reusable resource-specific check before the nested query; keep `clientService.getById` (scoped) for the path client. |
| Contact deactivation | F009, F023 | One lifecycle helper deactivates linked client users in the same transaction for UI, REST and bulk; portal visibility resolver also fails closed for inactive contacts. |
| Contact client move | F012, F024, F025, F026 | One documented rule in the shared contact command: reject the move while client-owned records reference the contact, or detach/reassign them transactionally. The rule is table-driven over every contact-referencing table with a client owner (tickets, interactions, project/task contact references, contracts and billing-profile contacts, assets, documents) and T029 exercises each table, so the "beyond tickets" requirement cannot ship untested. Add the composite relationship `(tenant, contact_name_id, client_id)` on tickets to contacts with a data repair. Every notification join that resolves a contact from a ticket requires both contact id and client id: all recipient-selection sites in `ticketEmailSubscriber.ts` (~316, ~364, ~1336, ~1677, ~2245, ~2598, ~3028, ~3686) are covered by a per-site test plus a static inventory check (T030). |
| Contact CSV export | F010, F011, F022 | `unparseCSV` for every cell; behavioral test with formula-prefixed name/location/role/client/email. |

## Ordering and risk notes

- Within the PR, commit the shared authorizer first (F014), then actions, then REST. Every caller is a legitimate path: the gate must be a no-op for unscoped tenants (assert the single-probe cost in a test).
- `deleteClient` today reads the client in one transaction and deletes in another; move the decision into the delete transaction to avoid a time-of-check gap. `deleteEntityWithValidation` for contacts opens its own transaction: pass the authorizer into it or run the authorization first in the same transaction. Acceptance (F001, F004, F014, F016; test T022): the lookup, row lock (`FOR UPDATE`), authorization and write share one transaction handle, and a concurrent move or scope change cannot slip between decision and write.
- Return shapes: preserve each action's existing not-found/permission-denied result types (e.g. `DeletionValidationResult` `NOT_FOUND`) so callers and UI do not change.
- A subject that cannot be resolved denies; do not catch and fall through.
- Existing data: moving a contact today silently leaves tickets pointing at it. The migration (F024) must count mismatches first, pick a documented repair rule and run on Citus: the unique index on `contacts(tenant, contact_name_id, client_id)` must exist before the FK; stale pre-distribution rows can break unique index creation (see the citus-migration-gotchas skill). Tickets with a null contact are unaffected.
- A composite FK may reject writes that legitimately set a contact on a ticket of another client (data entry paths). Audit ticket create/update paths that set `contact_name_id` before enabling.
- Deactivation cascade: confirm the user-type filter (`user_type: 'client'`) and that reactivation does not silently reactivate users unless the existing web behavior does.
- Rollback: gates are code-only and revert cleanly; the migration should be additive (constraint added NOT VALID then validated, if the Citus version allows).

## Data / API / Integrations

- No new endpoints or response shapes. `GET /api/v1/clients/{id}/contacts` can newly return 403 (missing `contact:read`) and 404 (out-of-scope client). Mutating REST/action calls on out-of-scope ids return the existing not-found shape.
- Migration (F024): ticket/contact mismatch repair and composite relationship; no UI change.
- `ticketEmailSubscriber` joins (F025) add a client-id equality.

## Security / Permissions

Every finding is a judgment with evidence, not a proof. The implementer confirms each by reading the code on current main and then either (a) fixes it and adds a regression test that fails without the fix, or (b) records why it is not real (file:line fact) for the captain. Findings that appear already fixed on main (F007, F008, and the REST update/delete scope assertions) must not be dropped: re-confirm with a test, record the evidence, and close. The tests in `tests.json` are written to fail without each fix (authorization-denied, concealed-not-found, inert-cell, session-rejected, notification-not-sent behaviors).

Standards: `docs/AI_coding_standards.md`; use existing shared helpers (`createClientScopeContext`, `authorizeRecordCreate`/`assertRecordCreateAllowed`, `subjectFromServiceContext`, `hasApiContextPermission`, `unparseCSV`, `tenantDb`/`tenantScopedTable`) rather than new near-duplicates.

## Rollout / Migration

Everything ships in this one PR. The code gates, the move rule and the fail-closed notification joins are commits 1-5; the ticket/contact migration is the last commit, so within the release the code that stops new mismatches is in place when the migration repairs existing rows and adds the composite relationship. During a rolling deploy an old pod can still attempt a cross-client move after the constraint exists; that write is rejected by the FK (fail closed), not silently corrupting. If the migration must be deployed separately for operational reasons, it stays in this PR but is gated behind the code commits being live; it is never reordered ahead of them. Report the number of repaired rows (counts only, no identifiers) in the PR.

## Open Questions

- Move rule for contacts referenced by client-owned records: reject the move, or detach? (Default proposed: reject while referenced by tickets/interactions/projects etc.; allow when only unowned references exist.)
- Should a restricted REST principal see 404 or 403 for out-of-scope writes? (Proposed: 404, matching the existing `assertContactInScope`/`assertClientInScope` behavior.)
- Does any ticket-entry path legitimately attach a contact from another client? (Check before enabling the FK.)

## Acceptance Criteria (Definition of Done)

- Every one of the 13 source findings is accounted for: fixed with a regression test that fails without the fix, or closed with pinned code evidence that it is not real or already fixed on main. `features.json` `implemented` flipped accordingly; `verifyFirst` features carry the closing evidence in `SCRATCHPAD.md`.
- A scope-restricted internal user and a restricted API key cannot update, delete, move, deactivate, or read aggregates for an out-of-scope client or contact through any action or REST path; the same operations still work for in-scope records and for tenants with no bundle assignment.
- Every client location mutation (server actions and REST), client CSV import and client merge refuse an out-of-scope client for a restricted principal (T025, T028, T012).
- `GET /api/v1/clients/{id}/contacts` is 403 without `contact:read`.
- Contact deactivation through UI, REST and bulk paths deactivates linked client users in the same transaction; an existing portal session is rejected immediately.
- A contact client move can no longer cause old-client ticket content to be emailed to the moved contact; mismatched rows are repaired and the relationship is enforced.
- Contact CSV export emits formula-prefixed values as inert text.
- DB-backed integration tests run against the migrated schema; typecheck and the existing client/contact suites pass.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| 3e65adad-6d73-522d-8893-1830f5bf01c2 | Security: authz in deleteClient | #4304 |
| 30a834ba-514a-51e6-bfb2-638641588f2a | Security: authz in updateClient | #4291 |
| bfe80f5a-1a70-5f8c-8b3b-c61db7537008 | Security: authz in getClientPulse | #4298 |
| dd6d8388-ff1c-5e8e-b32d-de53ab0a6427 | Security: authz in deleteContact | #4305 |
| e13051d7-a406-5da5-813a-ee99652a3e64 | Security: authz in updateContact | #4291 |
| fde7eee5-1cc3-5d61-ad94-47355e4909f2 | Security: authz in getContactStats | #4298 |
| e4b3d4fc-b62f-5b4c-8ce7-2b5433b687c5 | Security: authz in ClientService.list | #4291 |
| 4e3c3f7c-1886-5eda-b8f1-e82f991dd7f1 | Security: authz in ContactService.list | #4291 |
| bf962261-d51e-5acb-8b30-2b1397cdfb76 | Security: authz in ContactService.update | #4080 |
| e6e9540e-7928-56db-b16e-499dd9e70103 | Security: injection in exportContacts | #4121 |
| 2b582bbd-c597-56e2-9560-53e1a367eedd | Security: injection in ContactService.exportContacts | #4299 |
| 3e864043-be86-5388-ba0b-6e649eaca7a5 | Security: authz in ContactModel.updateContact | #3700 |
| e9835eb4-1538-50bb-a7c3-3002f9c25197 | Security: authz in getContacts | #4121 |
