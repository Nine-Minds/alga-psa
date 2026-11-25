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
  template-line copy, `addContractLine`, and the REST contract-line service — including the three
  writers of a NEW line that inserted around it (`copyPlan`, `bulkCreateContractLines`, and the
  `addClientContractLine` / `updateClientContractLine` / `editClientContractLine` client actions,
  which now share one chokepoint). The appliance-licence activity
  (`ee/temporal-workflows/src/activities/appliance-license-activities.ts`) creates its licence line
  on the contract's own cadence, which is what its annual term describes; left on the storage
  default the engine would have ignored "annually" entirely.
- A resumed draft is asked, not refused. Resume puts each line's stored frequency back on wizard
  state and the submission sends it, so a draft saved before this rule (or converted from a quote)
  met the new refusal with no control on screen to fix it — the frequency selects are hidden under
  client cadence. The basics step now states the difference next to the cadence control and offers
  the two answers: bill the rate once per client period, or keep the authored frequency on the
  contract's own schedule (offered only for frequencies that schedule can bill). Finish is gated on
  the answer. Resume also returns the client's billing cycle, so the wizard knows what a
  client-cadence line bills before any step renders, and a template draft no longer pre-answers the
  question for its client-cadence lines.
- A header save never rewrites a frequency the user did not edit. `ContractDetail` sends
  `billing_frequency` only when the select is shown and its value changed.
- Quote conversion decides cadence independently for every item with the shared
  `resolveConvertedRecurringLineCadence` function, called from both converters. Matching items
  retain client cadence; divergent supported items retain their frequency on contract cadence,
  including hourly/usage items. Unsupported divergent items fail before any write. The wizard
  preserves the resulting mixed cadences when reopening and saving the draft. The standalone
  function also runs inside the shared conversion builder from PR #4522, so both paths
  preserve the quoted frequency and the quantity-based rate using the same construction.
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
  before the first write**. Quick Add now saves its header, preset copies and assignment in one
  transaction through `saveQuickAddContract`; its frequency resolution reaches
  `copyPresetToContractLineInTransaction`. Add Lines collects every choice before starting its
  copies. The server's choice-required and unsupported results remain the backstop.
- Changing a client's billing cycle says what it does first. `previewClientCadenceChange` now also
  reports how many contract lines bill per client period, and `ClientBillingSchedule` states before
  saving that their per-period rate does not scale.
- Reports and readers state what the engine bills. `effectiveBillingCadence` in the rule file is the
  one answer to "what is this line billed on", and it is used by `contractMonthlyValue.ts` (this
  card's change in that file is confined to the normalisation frequency — rate resolution belongs to
  card f5a2b52d), by the client portal (active services, the billing overview card and the
  contract-line dialog, which now carry the owning client's cycle, so the customer is told the
  period they are actually charged on), and by the EE prepaid-block simulator
  (`ee/server/src/lib/billing/simulator/prepaidBlockLedger.ts`), which stepped block validity and
  rollover by the line's own frequency even under client cadence. `recurringMemberRate.ts` learned
  bi-weekly (×26/12).
- The simulator's own authoring panel follows the rule too. `ScenarioPanel` offered a Billing
  frequency select on every scenario line, including lines that invoice on the client's schedule,
  where the simulation bills one client period at a time and never reads it. Such a line now states
  the scenario's client cycle with the pointer to the Billing schedule control that does let a
  frequency be chosen, and moving a line onto the client's schedule stores that cycle.
- Cadence names, amounts and prompts are translated. Client cycles are rendered from
  `features/billing`'s `enums.billingFrequency` (extended with the `bi-weekly` and `semi-annually`
  spellings a client cycle can take, plus the bi-weekly billing period), and every screen renders a
  divergent-frequency prompt from the intent's status rather than printing the shared English
  sentence that `shared/` builds for REST bodies. That covers every sentence a cadence appears in:
  the wizard's recurring preview and the Review step that shares it (the preview takes the cycle
  formatter from its callers), the mismatch audit panel's rows, the billing-cycle change
  confirmation in `ClientBillingSchedule` (cycle name from the same keys as its own picker, example
  amount through the active locale instead of an en-US `toFixed`), and the two client-portal billing
  cards, which read `enums.billingFrequency` instead of the legacy `frequency.*` group that has no
  bi-weekly, semi-annual or annual label.
- The contracts list and a contract's header give the same answer. The list printed
  `contracts.billing_frequency` while `ContractHeader` printed the owning client's cycle for the
  same contract. The list rows now carry the owner's cycle and a grouped count of lines on the
  contract's own schedule (not a SELECT-list `EXISTS`, which Citus refuses on a distributed table)
  and apply the header's rule.
- Bucket usage no longer assumes three frequencies. With no matching service period,
  `bucketUsageService.ts` derives the bucket period and its rollover for every client cycle
  (weekly, bi-weekly, monthly, quarterly, semi-annual, annual) instead of throwing
  `UNSUPPORTED_BILLING_FREQUENCY` the moment a client-cadence line stores one of the others.

## Existing contracts: listed, never rewritten

Lines with `cadence_owner='client'` whose stored frequency differs from their client's cycle keep
billing exactly what they bill today, and keep their stored frequency.

- `listContractCadenceFrequencyMismatches` lists them with what they invoice per period today
  against the frequency they were authored at. It is surfaced as a panel on the billing dashboard’s Client Contracts tab
  and as a flag on the line in the contract's Lines tab. The list is always capped — the panel asks
  for the five rows it shows — and the total comes back as a count that reads no row, so a tenant
  with hundreds of mismatches does not ship them all, client names included, on every dashboard
  load. MSP principals with billing read permission can load successive pages to review every
  mismatch and open its contract. Rows show the per-period rate and both monthly valuations in
  the contract currency when a line rate is available; otherwise they link to rate details.
  Portal principals cannot query this tenant-wide commercial audit, even with billing read.
- An unrelated edit of such a line (rename, re-rate) saves with the frequency column byte-identical
  — through the line editor, which sends `cadence_owner` on every save, and through REST, where API
  clients send whole objects back.
- A client cycle change refreshes only the lines whose stored frequency equalled the cycle the
  client is leaving; a legacy mismatch is left alone and stays on the list.
- Each one is resolved by an explicit choice on the line in the editor: bill the authored frequency
  on the contract's own schedule (offered only when that frequency is supported there), or confirm
  the rate is per client period, which stores the client's cycle.
- There is no data migration.

## What an MSP sees on deploy

Nothing about what the engine bills changes. Two things do become visible, and on a non-monthly
client they may be common, because a line that kept the "monthly" authoring default on a quarterly
(or weekly, or annual) client is exactly the mismatch this card surfaces:

- Such a line gets the mismatch badge in the contract's Lines tab and appears in the billing
  dashboard's mismatch panel.
- **Its monthly value changes**, because the valuation now normalises by the client's cycle rather
  than by the stored frequency (`shared/billingClients/contractMonthlyValue.ts`). A "monthly"
  900.00 line on a quarterly client was valued at 900.00 a month and is now valued at 300.00 —
  which is what its invoices have always shown. MRR and contract-value reports move accordingly.

One read-only query sizes it per tenant before deploying (it writes nothing):

```sql
SELECT cl.tenant, count(*) AS mismatched_lines, count(DISTINCT ct.owner_client_id) AS clients
FROM contract_lines cl
JOIN contracts ct ON ct.tenant = cl.tenant AND ct.contract_id = cl.contract_id
JOIN clients cli ON cli.tenant = ct.tenant AND cli.client_id = ct.owner_client_id
WHERE cl.cadence_owner = 'client'
  AND replace(lower(trim(cl.billing_frequency)), 'semi_annually', 'semi-annually')
   <> replace(lower(trim(cli.billing_cycle)), 'semi_annually', 'semi-annually')
GROUP BY cl.tenant
ORDER BY mismatched_lines DESC;
```

## Behaviour change for API clients

**The REST contract-line API now rejects, with 400, a `billing_frequency` that diverges from the
owning client's billing cycle on a line that invoices on the client's schedule.** That value was
previously accepted and then silently ignored by the billing engine, so the line billed its full
rate every client period. The error names the client's cycle and both ways forward.

It fires only on a requested change:

- A create whose body sets a divergent frequency under client cadence → 400. **`POST
  /api/v1/contract-lines` accepts a new optional `contract_id`** for this: the owning client — and
  therefore the cycle a frequency could diverge from — is resolved from the line's contract, and
  without that field zod stripped it, so the refusal could never fire and every line created over
  REST belonged to no contract. Omitting it behaves exactly as before. It is accepted on create
  only; a `PUT` does not re-parent a line. The field is one optional property added to the
  published `ContractLineBody` component the create route already referenced — the request shape
  only widens, no component is renamed, so the OpenAPI compatibility gate needs no exception.
  A `contract_id` that names no contract in the tenant answers **404** and writes nothing: the
  value reaches `contract_lines.contract_id`, which carries the `contract_lines_contract_fk`
  foreign key, so unchecked it would have been an unhandled 500 — and the frequency rule would
  have run with no client cycle to compare against. Bulk create answers the same way.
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
- `POST /api/v1/contract-lines/{id}/copy` takes the same `divergent_frequency_resolution` (new
  optional body field). Copying a line whose stored frequency is not the owning client's cycle
  authors that frequency again, so without an answer it is a 400 describing both options, raised
  before anything is written.
- `POST /api/v1/contract-lines/bulk` (bulk create) applies the same rule as the single create: a
  divergent `billing_frequency` under client cadence is a 400 and no line in the batch is written.

Each of those routes now documents the refusal rather than only "invalid payload": the 400 response
of create, update and both copy endpoints describes `error.code`
(`CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED`), the message that names the client's cycle, and
`error.details` (`authoredFrequency`, `clientBillingCycle`, `contractCadenceSupported`,
`choiceRequired`, `resolutions`). OpenAPI
(`sdk/docs/openapi/alga-openapi{,.ce,.ee}.{json,yaml}`) and the MCP/chat registries
(`server/src/lib/mcp/registry.generated.ts`, `ee/server/src/chat/registry/apiRegistry.generated.ts`)
are regenerated for the new schema field and the new descriptions.

## Quote conversion preserves each item's schedule

Both quote converters call `resolveConvertedRecurringLineCadence` per item, before writing.
Matching frequencies retain client cadence; divergent supported frequencies use contract cadence.
This includes hourly and usage items. Divergent weekly/bi-weekly intents fail with a typed refusal
naming the client cycle and supported options, leaving the quote unconverted. The server action
returns this refusal through its localized error channel, including translated cadence labels.

The draft wizard retains per-line cadence and frequency through resume and save, grouping product
and metered members by their source line and recurrence. A mixed monthly/annual quote therefore
keeps its matching item's invoice dates when reopened. The simulator retains those same groups.

## Known gaps

- Three paths write `clients.billing_cycle` directly, outside the in-product billing-cycle actions
  that call `applyClientCadenceChange`: the REST client update
  (`PUT /api/v1/clients`, `ClientService.update`), the service-request account mapping
  (`accountDestinationProvider`, field `billing_cycle`) and the client merge (which moves contracts
  to a client with another cycle). They get neither the recurring-period regeneration nor the
  frequency relabel this card adds, so after one of them every client-cadence line of that client
  whose stored frequency was the old cycle now disagrees with the new one: it shows the mismatch
  chip in the contract's Lines tab and appears in the audit panel, while it keeps billing exactly
  what it billed before (per client period). Routing them is deliberately left out of this card.
- MRR still ignores pricing schedules and discounts; card f5a2b52d owns that. This card changed
  only which frequency a client-cadence line is normalised by.
- Quick-add requires a resolved client billing cycle before enabling either save action or
  submitting. A failed lookup or a billing-redacted client cannot strand a contract header.
  Add Lines likewise refuses to submit without the client's cycle.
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
- `packages/billing/tests/contractWizardResume.test.tsx` — a resumed draft whose line frequency the
  client's schedule will not bill is asked about and cannot advance until it is answered, and saves
  once its lines state the cycle.
- `packages/billing/tests/clientCadenceFrequencyLocalization.ui.test.tsx` — cycle names, both
  divergent-frequency prompts, the wizard's recurring-preview sentence and the audit panel's rows
  resolved against the REAL German resources, so a key read from a namespace that does not carry it
  fails. Its portal counterpart is
  `packages/client-portal/src/components/billing/billedCadenceLabel.test.ts` (every client cycle,
  German and English, from the real locale files), and the cycle-change confirmation has a German
  case in `server/src/test/unit/billing/ClientBillingSchedule.ui.test.tsx` that also fails on a
  dot-decimal amount.
- `packages/billing/tests/clientCadenceFrequencyAudit.query.test.ts` — the audit reads at most the
  rows it was asked for, ordered, and counts the total without reading rows.
- `ee/server/src/__tests__/unit/contractSimulator.cadencePrepaidBlockLedger.test.ts` — the
  simulator's cadence rule follows the client's cycle under client cadence and the line's frequency
  on the contract's own schedule.
- `ee/server/src/__tests__/unit/contractSimulator.scenarioPanel.test.ts` (existing suite) — the
  scenario panel names the client cycle instead of offering a frequency on a client-cadence line,
  hands the select back on the contract's own schedule, and stores the client's cycle on the way
  back.

Run on this branch: the billing card suites (22 files, 205 tests), the server unit suites for the
card (11 files, 79 tests), the client and client-portal package suites (26 files, 135 tests) and the
EE simulator suites (2 files, 11 tests) all pass; so do the S20 coverage contracts
(read-authorization, permission, write-admission, fixtures: 4 files, 20 tests) — the resumed draft's
client-cycle read goes through the client read scope rather than reading `clients` directly, which
is what that gate requires and the pinned list cannot absorb. `tsc --noEmit` is clean for
`packages/billing`, `packages/clients`, `packages/client-portal`, `packages/types` and `server`
(the last with `NODE_OPTIONS=--max-old-space-size=14336`); translation validation, the locale
quality gates, the pseudo-locale sync and the translation-key resolution gate pass. The template client-cadence integration suite and the
quote-conversion infrastructure suite are database suites run by their CI lanes. The slot's own
database was used to preview the reproduction before the change: a quarterly 900.00 line and an
annual 12,000.00 line on a monthly client each billed their full rate in every one of six monthly
windows, which is the behaviour this branch leaves alone and now states on screen.

## Preset-line removal regression

The browser check found that Remove failed for both a preset resolved to the client's cycle and
an ordinary matching-frequency preset. Unlinking cleared `custom_rate` while keeping
`rate_provenance='custom'`, violating `contract_lines_rate_provenance_rate_check` (23514). The
unlink now sets provenance to `inherited` in the same update that clears the rate. It keeps the
stored cadence and frequency, the tenant/contract/line scope, and the existing refusal to unlink
from an invoiced contract.

The new model regression test failed before the fix and passes afterwards. Targeted verification:
`contractLineMapping.remove`, `contractLineMappingRecurringTiming.wiring`,
`clientCadenceBillingFrequency.domain`, `contractLineUpdate.clientCadenceFrequency`, and
`contractLinePresetCadenceOwner.actions`: **5 files, 56 tests passed**. The removal cases cover
matching and divergent client frequencies, contract cadence, custom/unreviewed/inherited rates,
invoiced-contract refusal and wrong-contract refusal. No browser walkthrough, shared database
write, schema change or artifact regeneration was needed for this fix.

## Review corrections

- Custom lines offer only supported contract-cadence frequencies and reject unsupported requests
  before writing. Preset frequency confirmations show the selected rate, including overrides.
- Untouched legacy frequencies retain their original stored spelling, including `semi_annually`.
- Contract Overview now returns cadence ownership on both live and template lines, so a quarterly
  contract-anniversary line remains labelled quarterly on a monthly client.
- Collapsed simulator summaries use the same effective cadence as expanded rows.
- Keyed server-action interpolation can translate enum labels as well as its containing sentence.

No schema changed in these corrections, so previously committed OpenAPI and registry artifacts
remain current. No production audit, billing-cycle writer expansion, or engine amount change was made.

Focused review verification passed: billing policy/action and wizard suites; custom-line, preset
confirmation, Overview and Review UI suites; the real German server-action localization test;
22 REST frequency tests; and simulator cadence/draft tests. `packages/billing` TypeScript and
`git diff --check` passed. Database parity/Overview integration assertions were updated for the
pipeline; database reproduction and the full browser check were not repeated in this round.


## Remaining review findings resolved

- The audit now applies the existing MSP principal/tenant/billing-read guard before querying,
  displays available amounts in contract currency, and offers paginated access to every row.
- Preset and template copy refusals preserve a serializable status, authored rate, frequency,
  client cycle, choice flag, and supported resolutions alongside their localized message.
- Keeping a resumed draft's authored frequencies updates the affected fixed-line cadence owners,
  preserves matching client-owned lines, and no longer hides an unresolved explicit client line
  when the wizard default changes.
- Simulator service-period generation and the prepaid-block ledger retain weekly and bi-weekly
  client cycles for charges, validity and rollover. Client lines no longer receive a false monthly
  fallback diagnostic; contract cadence retains its existing normalization.
- Legacy `semi_annually` mismatch badges use the canonical, localized cadence formatter.

These corrections do not change the REST request schema, engine amounts, or stored customer data.
The direct client-cycle writers remain the known excluded gap described above. OpenAPI and MCP
artifacts from the earlier schema change remain current; no generator rerun is required here.


Verification for these corrections: 202 focused tests across 16 suites passed (billing policy,
UI, audit authorization/query/pagination, preset refusals, REST updates/copies, and simulator
periods/ledger/coverage). Billing TypeScript, translation validation across all 11 locales,
pseudo-locale regeneration, and `git diff --check` passed. Database and browser reproduction
were not repeated in this round; the earlier slot evidence above remains the reproduction.
No external resources were created, and the pre-existing browser evidence directory was untouched.


## Integration after PR #4522

Integrated the merged quote-to-contract quantity work into this existing branch. Both the billing
service and workflow runtime now use `shared/billingClients/quoteToContractLines.ts`; neither
retains its old duplicate line/config construction. They still validate every item's cadence before
creating the contract header. The builder uses `resolveConvertedRecurringLineCadence` for each
line, preserving matching client cadence and divergent supported contract cadence while keeping
PR #4522's per-unit, bundle, product, hourly and usage pricing intact.

The divergent-frequency database parity case now includes a quantity of three (3 × 200.00 annually
on a monthly client); both conversion paths must store contract cadence and resolve to 600.00 per
quoted period. The full row-parity comparison also includes `cadence_owner`. A new focused shared
builder suite checks the inserted configurations with the engine's fixed-rate resolver, including
3 × 300.00 = 900.00, mixed cadence, metered rates, matching weekly/bi-weekly cycles and refusal before
any sibling insert for unsupported divergence.

An error-wrapper type in `inboundEmailRulesActions.ts` now uses the shared `ActionMessageParams`
type so the integrated server accepts this card's translated enum interpolation values.

Verification this round: **185 tests passed across 12 focused suites** (shared builder/rates,
authoring, resumed drafts, quick-add localization, legacy updates, REST, bucket fallback and quote
preview). OpenAPI and both MCP registries were regenerated; their outputs match the automatic merge.
Billing and server TypeScript checks, translation validation and the diff whitespace check passed.
The previously recorded six-window
engine reproduction and browser evidence were reused; no browser walkthrough or database suite
was repeated. The expanded database parity case remains for the pipeline's database lane.

Git could fetch main but could not write `ORIG_HEAD.lock` in the parent checkout. The merged file
tree and conflict resolutions are present in this worktree; Mission Control must record the merge
ancestry and commit from the host. See `INTEGRATION.md` beside this file for the exact parents and
review scope. Nothing was pushed, and no production or shared infrastructure was queried.


## November 25 review corrections

The mismatch audit now reads the existing resolved per-period fixed valuation, including
unit-priced members alongside the bundle. It no longer treats the bundle `custom_rate` as the
whole charge. Inactive lines/contracts, draft contracts, variable charges and unresolved amounts
remain visible as mismatches with the amount unavailable. The monthly-value rate-resolution
internals are unchanged.

Cycle-change confirmation now counts cadence-issued prepaid blocks on Hourly lines and uses
their block fee as the example, so a client with only prepaid blocks still sees the non-scaling
rate warning. Ordinary hourly/usage rates and consumption-issued blocks are excluded. Fixed
examples use the same resolved per-period valuation as the audit.

Selecting a preset now loads its rates without requiring expansion. Both Quick Add and Add from
Presets require the rate details before the user can approve a divergent frequency or submit;
load failure remains blocked. Template review and all three service steps now qualify when an
authored frequency applies, with existing localized copy.

Fresh checks: **200 tests passed across 17 focused suites**, billing TypeScript passed, and
translation validation passed for 10 locales with no errors or warnings. Whitespace checks
passed. No schema changed in this round, so the already-generated OpenAPI and MCP artifacts were
preserved. The previous six-window DB reproduction and browser evidence were reused; neither was
rerun and no additional engine behavior is claimed.

**Host ancestry repair is still required before approval.** The sandbox again denied
`ORIG_HEAD.lock`. The reconciled tree and review fixes are preserved. Mission Control must create
a merge with current branch parent `46e339a26fb7632ae7c22ac7f1aaf535fa1e6491` and already-integrated
main parent `e8e710cfad73edb145c50cc1b5a2aeec6d95f19f`, including `INTEGRATION.md`, rather than
another ordinary single-parent commit. The handoff has exact scope and instructions. Nothing was
pushed. The REST client-cycle writer, service-request mapping and client merge remain the
operator-approved known gaps; no production audit or customer remediation was executed.

## Preset reset regression correction

Reproduced the reported `ContractDialog.presetOverrideReset` failure on `00b2efc407`:
checkbox selection loaded hourly defaults and incorrectly emitted both 15-minute values as
overrides. Loading now initializes only the displayed inputs; explicit edits still produce
overrides, including zero. Rate loading and the pre-write frequency approval gates remain intact.
The neighboring Add Lines usage test now supplies the currency and client cycle required by
the dialog, so its rate-only submission assertion actually reaches the copy action.

Validation: 35 tests passed across six focused suites covering reset/reselect, explicit hourly
overrides, preset loading/approval, usage copying, cadence copy actions and localization.
Billing TypeScript and `git diff --check` passed. The reported pre-existing
`draftContractForResumeActions.test.ts:805` message-key failure was not changed or rerun.
No schemas or generated artifacts changed. The prior six-window database reproduction and
browser evidence remain applicable; neither was repeated. The observed contracts-list refresh
delay remains unattributed and is not claimed fixed.

The code reconciliation with PR #4522 remains intact, including the shared quote builder and
cadence helper. Main commit `e8e710cfad73edb145c50cc1b5a2aeec6d95f19f` is still not an ancestor of
HEAD. For the host ancestry handoff, use the latest branch HEAD (this correction starts from
`00b2efc407878ae78962f4a33f93d8b2a13b12d3`), not the older branch-parent hash recorded above
and in `INTEGRATION.md`. Preserve all intervening fixes and unrelated untracked files.

The requested commit attempt stopped at `git add`: the sandbox denied creation of
`alga-psa/.git/worktrees/alga-psa-mc12/index.lock`. No retry or push was attempted.
Mission Control must commit the four tracked changes in this round: this PR body,
`useContractLinePresetSelection.ts`, `ContractDialog.presetOverrideReset.test.tsx`, and
`AddContractLinesDialog.usagePreset.test.tsx`. The pre-existing untracked integration handoff
remains available; no unrelated file was changed, and no external resources were created.


## Copy approval review corrections and current integration status

Unit-only fixed presets now complete their frequency choice after loading, even when their
bundle rate is null. Failed loads still block submission. Both preset and template choices
label the displayed amount as the **bundle** portion and state that unit-priced services are
charged separately on the selected schedule. A 900.00 bundle plus two 100.00 units therefore
no longer claims a 900.00 per-period total. The wording is translated in all supported locales.
Explicit zero and cleared overrides remain accurate, and stale unit-only bundle rates are hidden.

The exported `contractActions.addContractLine` action now accepts the divergent-frequency
resolution and forwards it to the transactional clone. It awaits that transaction so its typed
choice-required and unsupported errors are returned with their localized payloads.

Validation: **200 tests passed across 18 focused suites**, billing TypeScript passed, translation
validation passed for all 10 locales with zero errors/warnings, and whitespace checks passed.
The earlier six-window engine/MRR reproduction and browser evidence are retained; no new runtime
or database verification is claimed. No schema changed, so generated API artifacts are unchanged.

Main was fetched through `2a8c32161ed9ca0dc7bea6e5a6850730286a7d88`; its 18 new file changes were
applied after verifying no overlap with this branch. The merged quote builder/cadence helper
reconciliation remains intact. **Merge ancestry and committed-diff approval remain blocked:**
the sandbox refused `ORIG_HEAD.lock`. HEAD is still `ee8d55c2b8`, with the old merge base.
`INTEGRATION.md` now supersedes the earlier host instructions with the exact latest main parent,
staging instructions for 70 byte-identical untracked main files, and compliant commit messages.
An ordinary commit alone will not fix the review scope. Nothing was pushed.

The REST contract-line 400 compatibility change, deployment-time MRR change with unchanged engine
billing, and excluded REST/service-request/client-merge cycle writers remain as documented above.
No production exposure query or customer remediation was performed.


## Latest integration verification (November 25)

This section supersedes the earlier integration hashes and host instructions. Main is reconciled
through `7ead18eb06fd7e4704e5caece1798688af21dcc7`. Existing committed and uncommitted card work is
preserved. The shared quote builder still owns line construction and calls the shared cadence
helper; the atomic Quick Add path passes frequency approval through its transactional preset
copy. Main's pricing-schedule changes are retained alongside the simulator's client-cycle labels
and frequency controls.

Incoming Quick Add tests now wait for the client-cycle lookup before submitting and assert the
atomic save payload, including explicit zero overrides. The mixed-cadence first-invoice preview
fixture now supplies the anchor API's required cadence context. These were integration test
failures, corrected and rerun; the production client-cycle guard remains intact.

Fresh focused verification: **279 distinct tests across 30 suites passed**, covering authoring,
legacy edits, preset approvals, Quick Add, REST, shared quote construction, audit/rate warnings,
German labels, portal service labels, contract reports, first-invoice grouping and the simulator.
Billing TypeScript (including tooling tests), server TypeScript, translation validation
(10 locales, no errors or warnings) and whitespace checks passed. Server TypeScript initially
exhausted the default 8 GiB Node heap; it passed with `NODE_OPTIONS=--max-old-space-size=14336`. The earlier six-window engine/MRR reproduction and
browser evidence are reused; no new browser walkthrough or database fixture was created. No
schema changed in this integration; the previously generated OpenAPI and MCP artifacts remain.

Git fetched main but the sandbox denied `ORIG_HEAD.lock` before the merge could begin. No retry,
push or broader-access request was made. The reconciled files are ready for Mission Control to
commit and record main ancestry; `INTEGRATION.md` lists the exact pinned parent and staging scope.
The REST client update, service-request mapping and client merge remain the approved known gaps.
No production exposure query or customer remediation was performed.
