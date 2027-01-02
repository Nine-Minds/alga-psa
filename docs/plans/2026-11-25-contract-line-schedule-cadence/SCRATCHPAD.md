# Working notes

- #4531 was closed when its head branch was briefly deleted during a rebase push. This PR replaces it on a recreated branch.
- The branch carries the #4664 commits for the prepaid due-work window fix. Its plan, `docs/plans/2026-12-07-prepaid-block-contract-cadence-due-work/`, is kept byte-identical to #4664's copy so that the two branches merge without conflict.
- The planning sentence about prepaid blocks on the contract line schedule was first written into the maintainer plan `docs/plans/2026-10-13-prepaid-block-invoicing-plan.md`. It moved here (decision 8) so that plan stays as its author wrote it.
- Migration timestamps were renumbered more than once to stay inside the migration-lint R6 freshness window. They are now `20270101140000` and `20270101140100`, after main's newest migration `20270101090000`. Environments that recorded an older name (`20261228152000_*`, `20261228152100_*`, `20261231161000_*`, `20261231161100_*`) need their `knex_migrations` rows renamed; the content is unchanged.
- The CHECK constraint is added `NOT VALID`. It is then validated in a separate migration with `config.transaction = false`, because Citus-distributed DDL must not run inside a transaction.
- The anchor is resolved to the later of the assignment start and the line start. A line starting before the assignment therefore cannot bill before the contract.
- Validation on the PR:
  - 197 tests pass across 10 focused suites, covering creation UI and action persistence, anchor validation, prepaid due-work listing, cadence wiring, hourly timing, billing compute and golden tests, and prepaid stream identity.
  - Billing tsc passes.
  - The DB tests are gated and were not run locally.
