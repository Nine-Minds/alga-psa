# Working notes

- The bug reproduces on unchanged main `1ae35e357a`, independently of the closed #4531. Before the fix, four cases failed.
- Root cause: `fetchPrepaidBlockIssuanceDueWorkRows` borrowed the contract's earliest uninvoiced contract-cadence invoice window. For a contract with an Hourly line, that window is in arrears, so it starts one cycle after the block's due date and falls outside the default "through today" filter.
- The window lookup is now scoped to the issuing line (`obligation_id`) and to the service period, not to the invoice window. This keeps another line's schedule from choosing the block's window. An invoiced hourly period also no longer hides a new issuance.
- Readiness was already driven by `due_date`. This change keeps the future-issuance guards.
- Missing contract service-period coverage throws inside the per-issuance try block. The existing catch logs the issuance, the line and the due date, then skips the row. Re-syncing the line's recurring service periods repairs it.
- The planning rules for this change were first written into the maintainer plan `docs/plans/2026-10-13-prepaid-block-invoicing-plan.md`. They moved here so that plan stays as its author wrote it.
- Validation on the PR:
  - 98 focused tests pass across prepaid listing, contract-line timing, billing compute and golden tests, and prepaid stream identity.
  - Billing tsc passes.
  - The DB regressions are gated and were not run locally because no test database was available.
