# Keep co-managed board guards working when the capability is off

Card `8883bc3f-6c41-53ce-8141-04a5253f1162` · ticket alga-2026-0003766 · finding `f1` from the security review of PR #4326 (merge `2b859aae8b7e`).

Code references are to `0e32eb5133`, which was `origin/main` and the card branch head when this was written.

## 1. Defect confirmation and sibling audit

**Confirmed by reading the code. Not yet reproduced at runtime;** the failing-first run in section 6 does that.

Both board counters in `packages/core/src/config/deletion/index.ts` ask the release gate before they look at any row:

- `countLiveCoManagedEscalationsForBoard`, line 91: `if (!(await isCapabilityServed('co-managed', tenant))) return 0;`
- `countCoManagedBoardScopes`, line 116: the same line.

`isCapabilityServed` is false in four situations where live rows can exist (`packages/core/src/lib/capability.ts`, `servesBatch`):

| Situation | Reason | Cached |
| --- | --- | --- |
| `FORCE_CAPABILITIES=co-managed:off` | `forced-off` | no, read per call |
| `FORCE_CAPABILITIES` has a bad value for the key | `forced-malformed` | no |
| Participation resolver throws | `participation-error` | yes, 30 s by default |
| Resolver not registered in the process | `resolver-unregistered` | yes, 30 s by default |

For the gate, "false" safely means "do not serve this surface". The counters turn it into "nothing depends on this board", which permits the mutation.

### Where the false zero lands

The finding cites `boardActions.ts`. Commit `f535e3c108` (2026-11-22) moved that logic to `packages/tickets/src/services/boardLifecycle.ts`:

- `updateBoardCore`, lines 339-345: the deactivation guard passes and the board is made inactive.
- `deleteBoardCore`, lines 652-671: the `BOARD_IN_CO_MANAGEMENT` refusals are skipped. The board is deleted at line 912, or at 819 through `deleteEntityWithValidation`, whose board config uses the same two counters (`index.ts` lines 1089 and 1095) and so repeats the wrong answer.

The REST `BoardService` calls the same two functions, so it is affected too. The setup wizard deletes through `deleteBoard`. The generic reference-data delete refuses boards. No other production code was found that deletes a board or sets `is_inactive` on one, apart from whole-tenant deletion.

The tables have no foreign keys (`20261028130000_create_co_management_foundation.cjs`), so the database does not catch it. `readCoManagedAcceptanceScope` then rejects the inactive or missing board.

### Has main fixed it?

No. The two gate lines are present at the merge commit and unchanged at `0e32eb5133`. They came from `b92749d036` (2026-10-28), so PR #4326 did not introduce them. No open PR was found that touches the affected files.

### Siblings

| Guard | Gated? | Decision |
| --- | --- | --- |
| `countCoManagedBoardScopes` | yes | fix here |
| `countLiveCoManagedEscalationsForBoard` | yes | fix here |
| `countLiveCoManagedWorkspacesForClient` (client delete, merge) | no | already correct; the pattern to follow |
| `countLiveCoManagedSeatArrangementsForClient` (client delete, merge) | yes, `co-managed-seat` | open decision, section 4 |
| `assertClientPatchKeepsSeatArrangement` (client deactivation) | yes, `co-managed-seat` | open decision, section 4 |

The other `serves` and `isCapabilityServed` callers were listed by search. By call site they gate pages, actions, jobs, notifications and ticket handling. None is a deletion or deactivation guard, and each was not audited in depth.

## 2. Mechanism

Remove the gate from the two board counters. The live rows alone decide:

- Shared board: a scope row for the board whose relationship has `ended_at IS NULL`.
- Escalation queue: a provisioning operation for the board whose allocation is not `released`.

These queries already exist below the gate and do not change. They stay tenant-scoped and run in the caller's transaction.

**Query errors already fail closed once the gate is gone.** The counters have no `catch`. A rejected query leaves `updateBoardCore` or `deleteBoardCore` before the board write, and `withTransaction` rolls back. No new error handling is needed, and none should be added that returns a number.

**The `hasTable` checks stay.** A database without the co-managed tables cannot hold a dependency, so zero is correct there. A failing `hasTable` query rejects like any other. One limit: `hasTable` reads `information_schema`, which hides tables the role cannot access, so a missing grant would look like a missing table. `app_user` has `SELECT` on all four tables in this workspace.

**The capability gate itself does not change.** Failing closed is right for serving surfaces.

## 3. Implementation steps

1. `packages/core/src/config/deletion/index.ts`
   - Delete the gate line and its "Neutrality" comment in both counters.
   - Delete the unused `isCapabilityServed` import.
   - Add one short comment per counter: the rollout state must not decide this, because the rows outlive it.
2. `packages/tickets/src/services/boardLifecycle.ts`, step 3d comment: remove "The counters issue no co-managed query for a tenant that does not participate", which stops being true. No logic change.
3. `packages/core/src/config/deletion/index.test.ts`: replace `issues no co-managed statement for a tenant that does not participate`. It asserts the defect. See section 6.
4. Add `server/src/test/integration/coManagedBoardGuards.db.test.ts`.

No migration, API, message or translation change.

## 4. Non-goals and follow-ups

**Open decision for the captain: the seat guards.** The two `co-managed-seat` client guards have the same shape, so a client with a live seat arrangement can be deleted, merged or deactivated while that capability is off. That behaviour was chosen: `coManagedSeatLifecycleGuards.db.test.ts` has a test named "does not refuse a tenant the co-managed-seat capability does not serve, whatever rows it holds".

Recommendation: keep it out of this card and open a follow-up. It reverses a tested product rule, touches every client deactivation path, and is outside the finding. If the captain wants it here, it is the same edit plus an inverted test, but the guard has no `hasTable` check and would need one.

Follow-ups, not fixed here:

- **Boards in a seat arrangement have no guard.** Neither `updateBoardCore` nor `deleteBoardCore` checks `co_managed_seat_board_scopes`. This is true with the capability on or off.
- **Race between check and write.** `updateBoardCore` and `deleteBoardCore` read the board without a lock. Sharing the board (`replaceCoManagedCustomerScope`) or reserving it as an escalation queue takes a share lock on the board row. A share committed after the count but before the board write is missed. Locking the board row before counting would close it.
- **Dead code** in `boardActions.ts` (unused counter imports) and `boardActionErrors.ts` (a duplicated condition).

## 5. Risks and compatibility

- **Extra queries.** A tenant with no co-managed rows now pays up to six small statements per guard pass: four `hasTable` lookups, one relationship read and one join count. The non-forced delete path runs the pass twice. This happens only when a board is deleted or changed from active to inactive. The PRD's zero-query rule covers ticket list, ticket detail, comment and time-entry paths, which do not call these counters.
- **Boards can stay blocked while the capability is off.** The departure and policy actions are gated on `serves`, so an admin cannot end the relationship or unshare the board until the capability is back. This is the intended trade: a blocked cleanup can be retried, a deleted shared board cannot.
- **Refusal text names co-managed IT while the capability is off.** Only tenants that hold live rows see it.
- **Boards already deleted or deactivated during a past switch-off are not repaired.** Whether any exist is unknown; it needs a production query.
- **Rollback** is a code revert.

## 6. Regression tests

### Unit: `packages/core/src/config/deletion/index.test.ts`

The file already mocks `isCapabilityServed`. For both counters:

1. **Gate closed, live row present:** the count is still returned, and the mock was never called. Replaces the current neutrality test.
2. **Query rejects:** the counter rejects with the same error. Cover a failing `hasTable` and a failing count.
3. **Tables absent:** still zero (existing test, unchanged).

### Integration: `server/src/test/integration/coManagedBoardGuards.db.test.ts`

Real Postgres, the real counters, the real gate, and the real `updateBoard` and `deleteBoard`. Mock only auth, the event publisher and `createTenantKnex`, as `boardDeletionDependencyCleanup.integration.test.ts` does. `boardActions.coManagedDeactivation.test.ts` cannot show this defect because it mocks the counters.

Use an isolated database, `CAPABILITY_CACHE_TTL_MS=0`, and `snapshotCapabilityRegistry()` to restore resolvers. Restore environment variables in `afterEach`.

Fixture: a customer tenant with a board shared through an active relationship, and its sponsor tenant with an escalation board on an unreleased allocation. Neither board is the default or has tickets, so nothing else blocks it.

Run each case for both boards:

| Posture | `updateBoard({ is_inactive: true })` | `deleteBoard(force)` |
| --- | --- | --- |
| Served (control) | refused | `BOARD_IN_CO_MANAGEMENT` |
| `FORCE_CAPABILITIES=co-managed:off` | refused | `BOARD_IN_CO_MANAGEMENT` |
| Participation resolver throws | refused | `BOARD_IN_CO_MANAGEMENT` |

After every refusal, read the board back and assert that it exists and is still active. In the last two postures, first assert that `serves('co-managed', tenant)` is false with the expected reason, so a case cannot pass because the gate was open.

**Negative controls**, with the capability forced off and again with the resolver throwing. Each must succeed, which proves the guard does not simply block everything:

- the relationship has ended, or the allocation is released;
- a board in the same tenant that is not shared;
- a live scope row with the same board id under another tenant.

**Query failure:** in the isolated database, rename `co_management_board_scopes.board_id` so the table exists but the count fails. Both actions must reject and the board must be unchanged. Restore the column in `finally`. Repeat with `co_managed_provisioning_operations.escalation_board_id`.

### Failing-first proof

1. Add the tests without the source change and run them. The forced-off, resolver-failure and query-failure cases must fail. For forced-off and resolver failure, the board must be shown as deactivated or deleted. The query-failure case must run with the gate closed, because with it open the old code already rejects. The served control and the negative controls must pass.
2. Apply step 1 of section 3 and rerun. Everything passes.
3. Restore only the two gate lines and confirm that the same cases fail again.
4. Save the output of all three runs with their commit ids for the human review guide.

Also run the existing suites that reach this code: `boardActions.coManagedDeactivation`, `boardActions.mutationGuard`, `boardDeletionDependencyCleanup`, `boardMutationAuthz`, `itilBoardLifecycle`, `itilBoardDeletionCleanup`, `coManagedSeatLifecycleGuards`, and the capability contract tests in `server/src/test/unit/capability`.
