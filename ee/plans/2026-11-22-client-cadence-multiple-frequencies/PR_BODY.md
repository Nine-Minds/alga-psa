# A billing frequency is either billed or not offered

A contract line that invoices on the client's billing schedule takes its service periods from
`clients.billing_cycle`. The engine never reads that line's `billing_frequency` (it reads the
column only for contract-anniversary cadence and prepaid blocks), and nothing scales the rate by
it. So a line authored "quarterly, 900.00" on a monthly client invoiced 900.00 **every month**,
while MRR normalised the same line to 300.00 a month — the report and the invoice disagreed by a
factor of three, and the screen that asked for the frequency gave no hint that the answer was
discarded.

This branch takes Option 1 of the card: under the client's schedule the frequency is not a choice.
A client-cadence line stores the client's cycle, the rate is stated as per client billing period,
reports value the line at the cadence the engine bills it on, and a frequency that diverges is
either routed to the contract's own schedule (where it is honoured) or refused with a message that
names the client's cycle. **No invoice amount changes** and contract-anniversary cadence is
untouched.

Option 2 — honouring whole-multiple frequencies under client cadence (a quarterly line on a monthly
client appearing on every third invoice) — is written up as the follow-up in
`ee/plans/2026-11-22-client-cadence-multiple-frequencies/PRD.md`, with the three places in the
client-cadence service-period model that would have to learn "N windows per period" and why it is
not a rebase away.

## What changes

- One rule, one file. `shared/billingClients/clientCadenceFrequencyRule.ts` is the only definition
  of what a frequency means under client cadence: `resolveClientCadenceFrequencyIntent`
  (`ok-client-cycle` / `choice-required` / `unsupported`), `resolveCopiedClientCadenceFrequency` for
  template, preset and custom-line copies, and the typed
  `ClientCadenceFrequencyNotAllowedError` that carries the authored frequency, the client's cycle
  and whether the contract's own schedule can run it.
  `SUPPORTED_CONTRACT_CADENCE_FREQUENCIES` now lives here and is re-exported by
  `recurringAuthoringValidation.ts`, so the supported list has one definition.
- `resolveRecurringAuthoringPolicy` resolves the frequency to persist alongside timing and cadence,
  with the same explicit-versus-stored shape it already used for timing. **An unchanged value is
  not a change:** the refusal fires only when the request itself asks for a frequency that differs
  from what is stored, or moves a line with a divergent stored frequency onto the client schedule.
- Every write path goes through it: the contract wizard (contract level, per-line fixed, hourly and
  usage alternates), the inline line editor, preset copies, the custom line dialog, the
  template-line copy, `addContractLine`, and the REST contract-line service.
- Quote conversion decides cadence in one shared function,
  `shared/billingClients/convertedRecurringLineCadence.ts`, called from both implementations
  (`packages/billing/src/services/quoteConversionService.ts` and the workflow copy in
  `shared/workflow/runtime/actions/businessOperations/crmWorkerDal.ts`). A quoted price is a price
  per quoted period: a frequency matching the client's cycle stays on the client schedule, a
  divergent-but-schedulable frequency moves to the contract's own schedule at the quoted price, and
  a divergent weekly or bi-weekly item fails the conversion cleanly with a message naming the
  client's cycle and the supported options. The function is standalone so the shared conversion
  builder (card 06e219d1) can adopt it unchanged.
- No screen offers a frequency the engine will ignore. Under the client's schedule the wizard,
  quick-add, the add-lines dialog and the custom line dialog state the cycle ("Lines follow the
  client's billing schedule (monthly)") and say how to bill on a different one — choose the
  contract's own schedule, next to the control that does it. Rates are labelled per client billing
  period. The template wizard, which has no client, annotates its frequency with when it applies.
  The recurring preview names the client's cycle instead of implying the line's frequency applies.
- Copies ask instead of normalising. A template or preset line whose frequency is not the
  destination client's cycle is never silently re-labelled and never a bare error: the user chooses
  between billing the authored frequency on the contract's own schedule and billing that rate every
  client period. The source line's own `cadence_owner` is decisive — a line stored
  `cadence_owner='contract'` copies through with its frequency untouched. **The choice is made
  before the first write** (quick-add commits the header before copying presets; the add-lines
  dialog copies presets in parallel transactions), so nothing is ever half-written; the server's
  choice-required and unsupported results stay as the backstop and write nothing.
- Changing a client's billing cycle says what it does first. `previewClientCadenceChange` now also
  reports how many contract lines bill per client period, and `ClientBillingSchedule` states before
  saving that their per-period rate does not scale.
- Reports value a line at what the engine bills. `contractMonthlyValue.ts` normalises a
  `cadence_owner='client'` line by the owning client's cycle (this card's change in that file is
  confined to the normalisation frequency — rate resolution belongs to card f5a2b52d), and
  `recurringMemberRate.ts` learned bi-weekly (×26/12).
- Bucket usage no longer assumes three frequencies. With no matching service period,
  `bucketUsageService.ts` derives the bucket period and its rollover for every client cycle
  (weekly, bi-weekly, monthly, quarterly, semi-annual, annual) instead of throwing
  `UNSUPPORTED_BILLING_FREQUENCY` the moment a client-cadence line stores one of the others.

## Existing contracts: listed, never rewritten

Lines with `cadence_owner='client'` whose stored frequency differs from their client's cycle keep
billing exactly what they bill today, and keep their stored frequency.

- `listContractCadenceFrequencyMismatches` lists them with what they invoice per period today
  against the frequency they were authored at. It is surfaced as a panel on the billing dashboard
  and as a flag on the line in the contract's Lines tab.
- An unrelated edit of such a line (rename, re-rate) saves with the frequency column byte-identical
  — through the line editor, which sends `cadence_owner` on every save, and through REST, where API
  clients send whole objects back.
- A client cycle change refreshes only the lines whose stored frequency equalled the cycle the
  client is leaving; a legacy mismatch is left alone and stays on the list.
- Each one is resolved by an explicit choice on the line in the editor: bill the authored frequency
  on the contract's own schedule (offered only when that frequency is supported there), or confirm
  the rate is per client period, which stores the client's cycle.
- There is no data migration.

## Behaviour change for API clients

**The REST contract-line API now rejects, with 400, a `billing_frequency` that diverges from the
owning client's billing cycle on a line that invoices on the client's schedule.** That value was
previously accepted and then silently ignored by the billing engine, so the line billed its full
rate every client period. The error names the client's cycle and both ways forward.

It fires only on a requested change:

- A create whose body sets a divergent frequency under client cadence → 400.
- An update whose body sets a divergent frequency, or switches `cadence_owner` to `client` while a
  divergent frequency is stored → 400.
- An update that does not touch either field, or that repeats the stored values of an existing
  divergent line → succeeds, unchanged.
- `POST /contracts/{id}/contract-lines` (copy a template line) takes
  `divergent_frequency_resolution: 'contract-cadence' | 'client-period'`. Omitted on a divergent
  copy, it answers 400 describing both options.
- `POST /api/v1/client-contract-lines` (and its deprecated `/api/v1/company-contract-lines` alias),
  which clones a template line onto the client's contract, takes the same
  `divergent_frequency_resolution`. Omitted on a divergent client-cadence copy it answers 400
  describing both options and writes nothing; a template line stored `cadence_owner='contract'`
  copies through at its authored frequency as before.

OpenAPI (`sdk/docs/openapi/alga-openapi{,.ce,.ee}.{json,yaml}`) and the MCP/chat registries
(`server/src/lib/mcp/registry.generated.ts`, `ee/server/src/chat/registry/apiRegistry.generated.ts`)
are regenerated for the new schema field.

## Known gaps

- The REST client update writes `clients.billing_cycle` directly
  (`server/src/lib/api/services/ClientService.ts`) and never reaches `applyClientCadenceChange`, so
  it gets neither the service-period regeneration nor the frequency refresh that the in-product
  cycle change performs. Pre-existing, out of this card's scope, and unchanged by it.
- MRR still ignores pricing schedules and discounts; card f5a2b52d owns that. This card changed
  only which frequency a client-cadence line is normalised by.
- A subject that holds `billing:create` but not `billing:read` receives client rows without their
  billing columns (`projectClientForSubject`), so quick-add cannot name the client's cycle and its
  pre-write divergent-frequency choice does not appear; the server still refuses the copy, which
  leaves the just-created header behind. Reading the cycle for that subject would mean a new
  `clients` read outside the kernel read scope, which the read-authorization coverage gate forbids,
  and the stranding itself disappears when quick-add becomes one transaction (card 95115e6a).
- `ContractLineService.createFromTemplate` (the legacy `plan_templates` path) is deliberately not
  wired to the rule: it creates a `contract_lines` row with no `contract_id` and no
  `cadence_owner`, so there is no owning client whose cycle the frequency could diverge from. The
  frequency it copies is decided when that line is later attached to a contract, which does go
  through the rule.

## Testing

Added suites (new unless noted):

- `packages/billing/tests/billingFrequencyClientCadence.db.test.ts` — guarded DB test: quarterly and
  annual fixed lines on a monthly client under client cadence across six invoice windows, and the
  same fixture through `getContractMonthlyFixedValuesByContract` agreeing with one engine window.
  Its gate prefix is registered in `scripts/run-workspace-db-tests.mjs`, so CI's workspace-DB lane
  actually executes it against the migrated application database (an unregistered prefix would
  collect zero tests there and fail that job's evidence gate).
- `packages/billing/tests/clientCadenceBillingFrequency.{domain,wiring}.test.ts`,
  `contractLineUpdate.clientCadenceFrequency.test.ts` — the rule, the policy wiring, legacy
  editability (editor payload and REST body repeating stored values), the cadence-owner switch, and
  unsupported weekly/bi-weekly intents.
- `packages/billing/tests/clientCadenceFrequencyAuthoring.ui.test.tsx`,
  `.../wizard-steps/TemplateLinesStep.clientCadence.test.tsx` — frequency fields hidden with the
  cycle named and the "different frequency" pointer (wizard, quick-add, custom line dialog), the
  mismatch chip, the per-line template prompt, and the in-editor resolution.
- `server/src/test/unit/api/contractLineService.clientCadenceFrequency.test.ts` — the REST rules
  above.
- `server/src/test/integration/contractWizardTemplateClientCadenceFrequency.integration.test.ts` —
  real DB: a quarterly template (header default and line) applied to a monthly client; each answer
  creates the contract, the answer survives Save-as-Draft and resume, and an unanswered divergent
  copy is refused and writes nothing.
- `server/src/test/infrastructure/billing/quotes/quoteConversion.test.ts` — parity: a divergent
  quoted frequency produces identical `{cadence_owner, billing_frequency, rate}` rows through the
  service and the workflow path.
- `server/src/test/unit/billing/{bucketUsageService.periods,updateClientBillingSchedule,recurringAuthoringPolicy.domain,templateLineCadenceOwner.persistence}.test.ts`
  — a bucket line on a weekly client, the cycle-change refresh that spares legacy mismatches, and
  the policy's explicit-versus-stored rules.

Run on this branch: the billing card suites (7 files, 87 tests), the server unit suites for the
card (6 files, 38 tests) and the template client-cadence integration suite (5 tests, real DB) all
pass; `tsc --noEmit` is clean for `packages/billing` and `server`. The slot's own database was used
to preview the reproduction before the change: a quarterly 900.00 line and an annual 12,000.00 line
on a monthly client each billed their full rate in every one of six monthly windows, which is the
behaviour this branch leaves alone and now states on screen.
