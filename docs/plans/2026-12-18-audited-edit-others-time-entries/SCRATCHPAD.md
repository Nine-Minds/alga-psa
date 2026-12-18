# Implementation notes

- Role settings should place the new Time Entry action under Special Actions next to Approve, but neither action implies the other.
- `packages/scheduling/src/actions/timeEntryCrudActions.ts` uses `packages/scheduling/src/lib/timeEntryWriteCore.ts`, which resolves the actual owner and checks delegated access. Route both ticket and approval edits through the same server controls.
- `packages/db/src/lib/auditLog.ts` accepts a transaction. Store the reason in the audit record rather than replacing the original entry notes.
- Decisions: keep existing tenant, ticket, approval, and delegation scope. Preserve approved and invoiced locks and do not add a default grant.
- Native saves of existing entries now require ownership. The delegated weekly editor opens existing entries read-only for corrections, without changing ordinary delegated creation or deletion.
- Verified the approval correction against PostgreSQL: editing a submitted entry retained its original owner and approval state and wrote the trimmed reason and before/after notes into the audit log. All seven correction-action unit cases, the dialog and write-core suites, the scheduling type-check, migration lint, and translation validation also passed. Manual light/dark verification was not run.
- The seeded PostgreSQL fixture contained the new permission and zero grants for it. The permission-sync test now asserts that even the default MSP Admin role does not receive it.
- The permission migration leaves its additive rows and any custom grants in place on rollback. This lets older migrations roll back without deleting tenant policy; the older application does not check the new action.
- The wider admission suite's REST cases T005 and T006 returned the same ticket-read denial with unchanged admission code. Those failures were not addressed by this feature.
