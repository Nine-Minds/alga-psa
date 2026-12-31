# PRD — Security: Time-Entry Scope and Lifecycle

- Slug: `security-time-entry-scope-and-lifecycle`
- Date: `2026-11-12`
- Status: Draft
- Source: 9 security follow-up cards (12 findings), consolidated. The verbatim cards are in `source-findings.md`; `features.json` carries one feature per finding.

## Summary

Time entries are written and read through two surfaces that grew separately: UI server actions
(`packages/scheduling/src/actions/timeEntryCrudActions.ts`, `timeSheetActions.ts`, ...) and the REST
service/controller (`server/src/lib/api/services/TimeEntryService.ts`,
`server/src/lib/api/controllers/ApiTimeEntryController.ts`). Both converge on a shared write core
(`packages/scheduling/src/lib/timeEntryWriteCore.ts`: `persistTimeEntry`, `deleteTimeEntryCore`), and a
co-managed time-source seam (`server/src/lib/co-managed/timeSource.ts`) can intercept either.

The authorization bundle model (kernel + starter bundles such as Time Manager: `time_entry:read` is
`managed`, `time_entry:approve` is `managed` + `not_self_approver`) is only partly compiled into these
paths. Reads apply a *client-only* scope; writes check coarse RBAC and, for creates, a client-level kernel
check; approval and deletion ignore subject authority and workflow state. This plan closes the gaps with
one shared time-entry authorization core that both surfaces call, instead of twelve local patches.

## Problem

Twelve findings, grouped by shape (each finding is a judgment with evidence, not proof):

1. **Reads drop non-client rules** (list/count/getById, search, export): the client-only scope
   (`resolveTimeEntryReadScope` -> `resolveClientReadScope`) neutralizes `managed`, owner and assignment
   rules, so a manager with the Time Manager bundle can read or export every tenant entry. (F004, F005, F007)
2. **Reduced REST context** drops `apiKeyId`/principal metadata, so bundles assigned to a specific API key
   never narrow search/export/approve. (F003, and the same pattern in other controller methods)
3. **Approval bypasses subject authority**: REST approve (and request-changes, sheet approval) check coarse
   RBAC only, so a manager can approve unmanaged users' entries and their own. (F001, F008)
4. **Write admission is incomplete**: REST create checks coarse `ticket:read` + existence and never the
   ticket row, project task, or the actor's key assignments; update can reassign an entry to an out-of-scope
   work item because destination authorization exists only on the create branch of the write core; the write
   core also staffs the ticket (`ticket_resources` / `tickets.assigned_to`) with no ticket-record authorization.
   (F002, F006, F011)
5. **Lifecycle is caller-controlled**: `saveTimeEntry` accepts `approval_status` (a technician can self-approve
   invoice-eligible time) and `deleteTimeEntryCore` deletes entries on submitted/approved sheets. (F010, F012)
6. **Co-managed operational admission** accepts any private service-less customer ticket/task using an
   arbitrary relationship without requiring an effective shared grant. (F009)

## Goals

- One shared time-entry authorization core (read scope, mutation decision, work-item destination admission)
  used by REST, UI actions and the co-managed contributed writer.
- Reads (list, count, detail, search, stats, export) honor the full `time_entry:read` rule set for the
  subject, including bundles assigned to the API key.
- Approval, request-changes and sheet approval enforce `managed` and `not_self_approver` against each entry's
  real owner, atomically with the write.
- Create and update authorize the (destination) work item inside the write transaction; staffing side effects
  require ticket-update authority.
- Workflow state is a shared-core invariant: ordinary save cannot set `approval_status`; delete requires an
  editable sheet.
- Co-managed operational admission requires an effective shared grant, otherwise it is a miss.
- Every finding is either fixed with a regression test that fails without the fix, or closed with recorded
  code evidence that it is not real.

## Non-goals

- Redesigning the bundle/kernel model or adding new bundle templates (the kernel and
  `compileBundleReadNarrowingSql` already support `managed`, `own_or_managed` and the client templates).
- Changing the time-approval *policy* (who may self-approve by tenant setting). That is
  `2026-11-12-time-approval-policy`; this plan only makes the server, not the caller, the sole writer of
  `approval_status`, which that plan will build on.
- Time sheet lifecycle and contract-line scope findings beyond the approve/request-changes decision (tracked in
  `2026-11-12-security-time-sheet-lifecycle-and-contract-line-scope`).
- Tightening UI screens that deliberately use the client-only scope for the manager's own timesheet screens,
  unless a finding shows a concrete leak there.
- Audit logging, metrics or rollout flags.

## Users and Primary Flows

- Technician: logs, edits and deletes own time via UI or REST/API key. Must keep working in tenants with no
  bundles and in-scope work.
- Manager (Time Manager bundle): reads and approves time of managed users only; cannot approve own time.
- Restricted API key: a key whose owner has broad RBAC but whose key has a narrowing assignment must be
  narrowed on every endpoint.
- Finance / admin: has `time_entry:delete` but cannot delete entries on submitted/approved sheets or invoiced
  entries.
- Co-managed customer user: can log operational time only on work shared with them.

## Shared Mechanism

Placed beside the existing helpers in `packages/scheduling/src/lib/` (`timeEntryAuthorizationSql.ts`,
`timeEntryWriteCore.ts`); reuse `@alga-psa/authorization` rather than adding near-duplicates. Per
`docs/AI_coding_standards.md`, use existing components/helpers first; the pieces below mostly *compose*
existing ones.

### Full read scope

`resolveTimeEntryReadScope` is deliberately client-only (`clientReadScope.ts` neutralizes every other rule).
Add a sibling resolver (a separate function with a distinct meaning, not a flag on the existing one) that
resolves the subject (including `apiKeyId`), loads the bundle narrowing rules for `time_entry:read`, and
applies them through `createTimeEntryRelationshipSqlAdapter` (`ownerColumn = user_id`, `applyAssignedUsers`
for `managed`, `applyClients` via `polymorphicClientsHook`) and `compileBundleReadNarrowingSql`. If the
compiler reports `supported: false`, deny (`1 = 0`) or evaluate per row through the kernel; never run a
partial predicate. It keeps the probe-based fast path: a tenant with no published assignment pays nothing.
The same resolver feeds list, count (before pagination), getById, getWithDetails, search, statistics and
export, so they cannot drift.

### Mutation authorization

A helper that builds the `AuthorizationRecord` for a time entry (`ownerUserId` = entry owner,
`assignedUserIds` = `[owner]` so `managed` evaluates against the owner, `clientId` from the `work_item`
client resolver) and calls the kernel `authorizeMutation` for `create`, `update`, `approve`
(`mutation.kind = approve`, so `not_self_approver` applies) and request-changes. The existing
`assertCanApproveSubject` (UI approval) and `assertTimeEntryCreateInScope` (create) become callers or thin
wrappers rather than parallel implementations. Approval loads and locks each entry (`FOR UPDATE`) in the same
transaction as the UPDATE, and the UPDATE re-asserts the authorized predicate.

### Work-item destination admission

`assertTimeEntryWorkItemAccess(trx, subject, {workItemType, workItemId})` inside the write transaction:
ticket via `authorizeTicketRecordAccess` (read), project task via its parent project's policy, interaction and
other resolvable kinds via the `work_item` resolver plus the record's read policy; kinds with no client
(`ad_hoc`, `non_billable_category`) remain the actor's own. `persistTimeEntry` calls it for creates and for
updates whose merged `work_item_type`/`work_item_id` differ from the stored values. Automatic ticket/task
staffing in `persistTimeEntry` runs only when the actor also holds update authority on that ticket/task;
otherwise the entry is recorded without altering staffing.

### Request context propagation

Controllers must not rebuild a reduced `{ userId, user, tenant }` context. `assertManualProductAccess`
already builds the full context on `req.context` (`apiKeyId`, `viaPrincipalUserId`); every
`ApiTimeEntryController` method passes that object to the service. The service builds the authorization
subject with `subjectFromServiceContext` (including for create/update/`persistViaWriteCore`, whose actor today
is `context.user` without `apiKeyId`). `persistTimeEntry` takes an explicit actor/subject; no caller may omit it.

### Lifecycle invariants in the core

- `approval_status` is removed from ordinary save input (UI schema `timeEntrySchema` for the save action, the
  co-managed writer input). New entries are `DRAFT`; edits preserve the stored value. Transitions go through
  `updateTimeEntryApprovalStatus`, REST approve/request-changes and sheet operations, which authorize.
- `deleteTimeEntryCore` locks the parent time sheet (sorted lock order, as the write core already does for
  saves) and allows deletion only for `DRAFT`/`CHANGES_REQUESTED` sheets, and not for invoiced entries.
  Caller guards stay for actor-specific checks.

## Per-area Fix Approach

### Reads (F004, F005, F007, F013)
Swap list/count/getById/getWithDetails/search/statistics/export onto the full read scope. Detail reads apply
the same scope in SQL (record is read through the narrowed query) so an out-of-scope id behaves as not found.
Keep field projection/redaction rules from the bundle where `hide_sensitive_fields` applies (the compiler
treats them as non-denying; apply the projection over the page as other resources do).

### Controller context (F003, F007, F016)
Replace the literal contexts in `search`, `stats`, `export`, tracking, `approve`, `requestChanges`, templates
and bulk methods with the `assertManualProductAccess` result. Add a contract test so a new method cannot
regress.

### Approval (F001, F008, F017, F018)
`approveTimeEntries` and `requestChanges`: per entry, in one transaction, lock, build the record with the real
owner, `authorizeMutation(approve)`, then UPDATE with the same predicate. Denials become per-entry results
(consistent with the current partial-success contract: if every entry fails the endpoint still throws). Verify
`TimeSheetService.approveTimeSheet`/`requestChanges`/`bulkApprove` (`transitionTimeSheet`) and align with the
sibling time-sheet plan to avoid duplicate edits.

### Write admission (F002, F006, F011, F019, F020)
REST create/update call the shared helpers before any write, with the key-aware subject. Because the write
core is the shared choke point, put the destination check there so UI `saveTimeEntry`, stopwatch log and REST
all inherit it. REST update/delete additionally evaluate owner/managed through the mutation helper rather than
only `canManageTimeEntries` RBAC.

### Lifecycle invariants (F010, F012)
As above. Check every caller of the save schema (drawer, grid, inbound, stopwatch, import) so none relied on
sending `approval_status`; the REST create already pins `DRAFT` and REST update already preserves the stored
status.

### Co-managed admission (F009)
`admitOperational` enumerates all live (`active`, not ended) relationships, enters the customer boundary for
each, and requires `hasEffectiveSharedGrant(context.trx, context.resource)` (as `isSharedCustomerTicket`
already does for tickets; extend to project tasks) before returning a hit. No granting relationship: return
a miss so the native service-required rule and product-access rules decide. The co-managed contributed writer
obeys the lifecycle invariant (no caller-set `approval_status`).

## Ordering / Risk Notes

- Reads first (F013 and callers): additive narrowing only; verify the no-assignment fast path is query-free.
- The read-scope change affects managers' list views over REST only; UI timesheet screens keep the existing
  client-only scope unless a finding says otherwise. Confirm Time Manager users can still read managed users.
- `approval_status` removal from save input: search for any client code that posts it (drawer/grid bulk submit,
  inbound, import, tests, fixtures) and move those to the lifecycle operations before merging. The
  time-approval-policy plan will later set approved-on-save server-side; do not add a caller-controlled path.
- Delete lifecycle rule may surface in REST bulk delete and UI as new "sheet not editable" errors; map them to
  the existing expected-error responses (`timeSheetActionErrorFrom`, `mapStopwatchError`).
- Approving own time is the legitimate case for owner-operators under the self-approval default
  (`2026-05-21-timesheet-self-approval-default`): `not_self_approver` only applies when a bundle assigns it,
  which the kernel already models, so unbundled tenants keep today's behavior.
- No schema migrations are expected. If locking sheets in delete needs an index, add via a Citus-aware
  migration (see `citus-migration-gotchas`).
- Main has moved since the findings were written (see `SCRATCHPAD.md`): list/getById/search/export/stats/approve
  already apply the *client-only* scope, create already runs `assertTimeEntryCreateInScope`. Findings F005 and
  F006 are therefore partly mitigated; they stay `verifyFirst`.

## Acceptance Criteria (Definition of Done)

- A manager with the Time Manager bundle sees only managed users' entries in REST list, count, detail, search,
  statistics and export; an API key's own assignment narrows the same endpoints.
- REST approve/request-changes deny unmanaged and own entries under that bundle, atomically; allowed entries
  still approve; unbundled tenants are unchanged.
- Create/update cannot associate time with a ticket, task or interaction the subject may not read; no
  assignment/staffing side effect occurs for read-only authority.
- No ordinary save path can set or change `approval_status`; deletion on submitted/approved sheets or of
  invoiced entries fails in the shared core for UI and REST.
- `admitOperational` returns a miss for unshared private work; shared work remains admitted.
- Every finding has a regression test that fails without the fix, or a recorded refutation with file:line
  evidence (`verifyFirst` findings closed with evidence either way).
- `features.json` all `implemented: true`, `tests.json` covered, standards in `docs/AI_coding_standards.md` followed.

## Confirmation Procedure

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code at
its fingerprint on current main, traces the data flow, then either fixes it with a regression test that fails
without the fix or records why it is not real (file:line facts) and puts it to the captain. Findings that look
already fixed keep their feature with `verifyFirst: true`; close them with evidence rather than dropping them.

## Source Cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `fd6a7546-b3fa-5007-9389-9fe54e29d55a` | Security: 2 findings in TimeEntryService.ts | #4305 |
| `4f6ea18f-684c-519e-85ba-1762e3047963` | Security: authz in ApiTimeEntryController.export | #4299 |
| `d744bcd0-b08b-57e5-a4f8-37d36e3ebcdf` | Security: authz in exportTimeEntries | #4299 |
| `c7b8bd8e-4f2e-578a-96ce-d02b03811d10` | Security: 2 findings in TimeEntryService.ts | #4286 |
| `c2cf85d4-3b0d-517c-b3ca-41baed863bf7` | Security: 2 findings in ApiTimeEntryController.ts | #4010 |
| `56fb9164-bf4e-5046-8de0-8c10eccfccb3` | Security: authz in admitOperational | #4049 |
| `384ab692-5fd4-53e3-9c43-cda3e9d2ee95` | Security: authz in saveTimeEntry | #4049 |
| `926ed732-a8c9-5aba-b381-19f3da183617` | Security: authz in persistTimeEntry | #4205 |
| `f7c316ff-c5ad-518b-97d9-43274fa20956` | Security: authz in deleteTimeEntryCore | #3792 |

### Finding to feature map

| Feature | Card | Finding fingerprint |
| --- | --- | --- |
| F001 | `fd6a7546` | `TimeEntryService.approveTimeEntries` |
| F002 | `fd6a7546` | `TimeEntryService.update` |
| F003 | `4f6ea18f` | `ApiTimeEntryController.export` |
| F004 | `d744bcd0` | `exportTimeEntries` |
| F005 | `c7b8bd8e` | `TimeEntryService.list` |
| F006 | `c7b8bd8e` | `TimeEntryService.create` |
| F007 | `c2cf85d4` | `ApiTimeEntryController#search` |
| F008 | `c2cf85d4` | `ApiTimeEntryController#approve` |
| F009 | `56fb9164` | `admitOperational` |
| F010 | `384ab692` | `saveTimeEntry` |
| F011 | `926ed732` | `persistTimeEntry` |
| F012 | `f7c316ff` | `deleteTimeEntryCore` |

F013-F020 are shared infrastructure and adjacent-path features the PR needs (full read scope, mutation helper,
destination admission, controller context, request-changes, sheet approval, key-aware actor, REST owner/managed
write checks).

## Open Questions

- Should REST update/delete of another user's entry (today gated by `canManageTimeEntries` RBAC) require the
  `managed` relationship when a bundle is assigned, or stay RBAC-only? This plan assumes the bundle governs
  (F020).
- Should stats/aggregate endpoints expose counts for out-of-scope rows? This plan assumes they use the same
  scope (no aggregate leakage).
- Time sheet approve/request-changes ownership: this plan vs the sibling time-sheet plan (F018).
