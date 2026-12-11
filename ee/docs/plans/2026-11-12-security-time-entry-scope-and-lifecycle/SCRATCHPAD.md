# Scratchpad — Security: Time-Entry Scope and Lifecycle

- Plan slug: `security-time-entry-scope-and-lifecycle`
- Created: `2026-11-12`

## What This Is

Rolling log of discoveries and decisions. Append as you implement; revise earlier notes when a decision changes.
`source-findings.md` is the verbatim source of truth for the 12 findings; do not edit it.

## Verification basis

Findings were written against earlier merge commits. The local `main` checkout was 154 commits behind
`origin/main` when this plan was written, so the code below was read at `origin/main` (c840595492, via
`git archive`, read-only). Line numbers on `origin/main` differ from the cited ones; they are given as
`origin/main ~:NNN`. Re-read on the commit you branch from.

## Per-finding status on origin/main (2026-11-12)

| Feature | Fingerprint | Status | Notes |
| --- | --- | --- | --- |
| F001 | `TimeEntryService.approveTimeEntries` | Still present, moved (~:922) | Applies only `narrowToReadScope` (client-only) to the SELECT; UPDATE (`approval_status: 'APPROVED'`) has no kernel decision, no lock; `managed`/`not_self_approver` neutralized by `clientReadScope.ts`. |
| F002 | `TimeEntryService.update` | Still present (~:449) | `merged = {...existing, ...dataWithoutBillable}` carries caller `work_item_*` into `buildSaveParams`; `persistTimeEntry` calls `assertTimeEntryCreateInScope` only in the `!entry_id` branch (~:313-316). |
| F003 | `ApiTimeEntryController.export` | Still present (~:295-302) | Literal `{ userId, user, tenant }`; `assertManualProductAccess` context (with `apiKeyId`) discarded. Same literal in search, stats, approve, requestChanges, bulk*, tracking, templates. |
| F004 | `exportTimeEntries` | Still present, partly mitigated (~:821-870) | Client-only `resolveTimeEntryReadScope(...).apply(query)`; `managed` still neutralized. |
| F005 | `TimeEntryService.list` | Partly mitigated, `verifyFirst` | list/count/getById now apply client-only read scope via `narrowToReadScope`; managed/owner/assignee rules and (for the full model) per-record kernel evaluation are still not applied. Context from controller carries `apiKeyId` for generic list; confirm. |
| F006 | `TimeEntryService.create` | Partly mitigated, `verifyFirst` | `assertTimeEntryCreateInScope` now runs (~:400) through `assertRecordCreateAllowed` (kernel create on a client-resolved record) but is passed `context.user` without `apiKeyId`; ticket path still only coarse `ticket:read` + existence; project_task only checks id presence; no row-level read of the ticket/task/interaction. |
| F007 | `ApiTimeEntryController#search` | Still present (~:140-146) | Literal context; service search applies client-only scope. |
| F008 | `ApiTimeEntryController#approve` | Still present (~:637-655) | Same as F001; requestChanges has the same gap (update filter `approval_status = SUBMITTED`, no owner decision). |
| F009 | `admitOperational` | Still present (:50-66) | `.first('relationship_id')` arbitrary relationship; `withCoManagedCustomerWork` does not call `hasEffectiveSharedGrant`; contrast `isSharedCustomerTicket` (:75-90) which does. |
| F010 | `saveTimeEntry` | Still present (UI + co-managed writer) | `approval_status` flows from `validatedTimeEntry` to `cleanedEntry`; co-managed writer `approval_status: entry.approval_status ?? 'DRAFT'`. REST create pins `DRAFT`, REST update preserves stored status (not affected). |
| F011 | `persistTimeEntry` | Still present (~:262) | Insert then ticket staffing (`ticket_resources` insert or `tickets.assigned_to` update) with no `authorizeTicketRecordAccess`; only client-level `assertTimeEntryCreateInScope`. |
| F012 | `deleteTimeEntryCore` | Still present (~:735) | No sheet lock/status check; REST `delete` only blocks entry `approval_status === 'APPROVED'`; UI guard checks delegation + invoiced. |

No finding looked fully fixed. F005 and F006 are partly mitigated and kept `verifyFirst: true`; close them
with evidence of the residual gap (or refutation).

## Decisions

- (2026-11-12) One shared authorization core in `packages/scheduling/src/lib/` rather than patching each
  REST method: the write core is the choke point for UI, REST, stopwatch and co-managed.
- (2026-11-12) Full read scope is a sibling resolver, not a flag on `resolveTimeEntryReadScope`: the
  client-only meaning is relied on by UI timesheet screens (`timeSheetActions.ts`, `timeEntryTicketActions.ts`,
  `timeEntryWorkItemActions.ts`, `timeEntryCrudActions.ts` reads).
- (2026-11-12) Approval keeps partial-success semantics: per-entry denial results, throw only if all fail.

## Discoveries / Constraints

- `compileBundleReadNarrowingSql` already supports `managed`, `own_or_managed`, client templates, closed
  baseline, and treats `not_self_approver`/`hide_sensitive_fields` as non-denying for reads. `managed` in SQL
  maps to `adapter.applyAssignedUsers(managedUserIds)` (time-entry adapter: `user_id IN (...)`), and
  in-kernel evaluation of `managed` reads `record.assignedUserIds`, so build records with `assignedUserIds=[owner]`.
- `assertCanApproveSubject` (`timeEntryDelegationAuth.ts`) already runs `authorizeMutation` with
  `mutation.kind = 'approve'` for the UI path; the REST path just never calls anything equivalent.
- `authorizeRecordCreate` fast-paths (no published assignment and no built-in resolver) to allowed; keep
  that property in any new helper.
- `authorizeTicketRecordAccess({ trx, tenant, user, ticketId, action })` exists in
  `packages/authorization/src/ticketRecordAuthorization.ts` (throws on deny).
- Sibling plans touching the same files: `2026-11-12-time-approval-policy` (approved-on-save policy),
  `2026-11-12-security-time-sheet-lifecycle-and-contract-line-scope` (sheet lifecycle), and
  `2026-11-12-security-authz-kernel-and-workflow-fail-closed`. Rebase/coordinate; do not duplicate.
- Tests to extend or model on: `server/src/test/integration/coManagedTimeDeployFix.integration.test.ts`
  (:219-231, unshared ticket denial), `ticketBundleRestParity.integration.test.ts`,
  `ticketSearchClientScope.integration.test.ts`, `timeEntryPeriodPickerLock.integration.test.ts`.

## Commands / Runbooks

- Read code at a commit without touching the checkout: `git archive origin/main <paths> | tar -x -C <tmp>`.
- Locate rules: `packages/authorization/src/bundles/starterBundles.ts` (`time-manager` bundle).
- Integration tests run against a migrated DB (see the repo's integration-testing skill / `alga-test-env-setup`).

## Links / References

- Source cards and PRs: see the Source Cards table in `PRD.md` (#4305, #4299, #4286, #4010, #4049, #4205, #3792).
- Key files: `server/src/lib/api/services/TimeEntryService.ts`,
  `server/src/lib/api/controllers/ApiTimeEntryController.ts`,
  `packages/scheduling/src/lib/timeEntryWriteCore.ts`,
  `packages/scheduling/src/lib/timeEntryAuthorizationSql.ts`,
  `packages/scheduling/src/actions/timeEntryCrudActions.ts`,
  `packages/scheduling/src/actions/timeEntryDelegationAuth.ts`,
  `server/src/lib/co-managed/timeSource.ts`, `server/src/lib/co-managed/timeEntryWrite.ts`,
  `packages/authorization/src/clientReadScope.ts`, `recordCreateAuthorization.ts`,
  `ticketRecordAuthorization.ts`.

## Open Questions

- Resolved (2026-12-07):
  1. **REST update/delete under managed bundle (`F020`):** Enforced via `assertCanMutateExistingEntry` in `TimeEntryService` (reusing `assertCanActOnBehalf` + kernel `authorizeTimeEntryMutation` for `update`/`delete`). Replaces the stub `canManageTimeEntries()` (which previously returned `false`), preserves owner and unrestricted admin access, and prevents restricted managers from editing/deleting unmanaged users' entries in single and bulk flows. Also fixed `bulkUpdateTimeEntries` to report `{ success: false }` instead of `{ success: true, data: null }` when `this.update` returns `null`.
  2. **Statistics / aggregates (`T002`):** `TimeEntryService.getStatistics` applies `resolveFullTimeEntryReadScope` before cloning into all 6 aggregate subqueries (`getBasicTimeStats`, `getEntriesByType`, `getEntriesByStatus`, `getEntriesByUser`, `getEntriesByService`, `getTopWorkItems`).
  3. **Time-sheet approval REST paths (`F018`):** Enforced in `server/src/lib/api/services/timeSheetStatus.ts#assertTransitionCapability` (invoking `authorizeTimeEntryMutation` with `action: 'approve'` whenever `descriptor.capability === 'approve'`), and propagated full `apiRequest.context` (`apiKeyId`) from `ApiTimeSheetController` for `approveTimeSheet`, `requestChanges`, and `bulkApprove`.

## Implementation Verification on HEAD `5702e88b5a` (2026-12-07)

- All 12 findings (`F001`–`F012`) were re-verified and confirmed present on base `HEAD 5702e88b5a`, including the residual gaps on the two `verifyFirst: true` items:
  - `F005` (`TimeEntryService.list`/`getById`/`getWithDetails`): client-only `resolveTimeEntryReadScope` neutralized `managed`, `own`, `assigned`, and closed-bundle rules.
  - `F006` (`TimeEntryService.create`): `assertTimeEntryCreateInScope` received `context.user` (dropping `apiKeyId`), ticket admission checked only coarse `ticket:read` + tenant-wide existence (never `authorizeTicketRecordAccess`), and `project_task` checked only non-empty ID presence.
- Additional defects caught and fixed during real-Postgres integration testing:
  - `packages/authorization/src/ticketRecordAuthorization.ts:124` previously read only `user.api_key_id`, dropping camelCase `apiKeyId` produced by `subjectFromServiceContext`. Fixed to read `user.apiKeyId ?? user.api_key_id ?? null`, and `serviceContextSubject.ts` sets both.
  - `packages/scheduling/src/actions/timeEntryDelegationAuth.ts` previously passed `managedUserIds: []` when coarse RBAC granted `time_sheet:read_all`, which broke bundle `managed` rules for managers who also held `time_sheet:read_all`; fixed by lazily loading `managedUserIds` inside `BundleAuthorizationKernelProvider.resolveRules` only when bundle rules exist (preserving zero DB queries for unbundled `read_all` callers tested by `delegationAuth.test.ts`). Also added an optional `explicitTenant` parameter to `User.getReportsToSubordinateIds` so REST callers outside AsyncLocalStorage tenant context resolve subordinates reliably.
  - `server/src/lib/co-managed/timeSource.ts#removeCore` also enforces `assertTimeEntryDeletableInTrx` so co-managed deletes obey the same immutable-sheet and invoiced guards (`F012`).
- Note on `co_management_relationships` schema: Postgres enforces `co_management_one_live_sponsor UNIQUE (tenant) WHERE ended_at IS NULL`, so a customer tenant can hold at most one live relationship at a time alongside historical terminated relationships; `admitOperational` still enumerates all `state = 'active'` and `ended_at IS NULL` rows (mirroring `isSharedCustomerTicket`) and requires `hasEffectiveSharedGrant` inside the customer boundary.
- Note on `npm run guard:no-bidi-control-chars`: the host `rg` binary is built without PCRE2 (`rg --pcre2` fails); all changed files were verified clean of Unicode bidi control characters (`U+202A`–`U+202E`, `U+2066`–`U+2069`, `U+200E`, `U+200F`, `U+061C`) via Node script (0 hits).
