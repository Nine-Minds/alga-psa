# Sweep: every writer, reader and editor of a line's cadence

Compiled 2026-12-01 from repository searches (`billing_frequency`, `cadence_owner`,
`cloneTemplateLineToContract`, `addContractLineInTransaction`, `copyPreset*`,
`normalizeToMonthlyCents`, `case 'quarterly'`), not from memory. Paths are the
state of this branch after the three fixes of this round.

## 1. Clones, attachments and copy routes — does the caller's resolution arrive?

| Call site | Resolution reaches the clone |
| --- | --- |
| `ContractLineService.addContractLine` → `addContractLineInTransaction` (`server/src/lib/api/services/ContractLineService.ts:1724`) | yes — parameter forwarded from the attach controller (`ApiContractLineController.ts:564`) |
| `ContractLineService.createContract` lines loop (`:1270`) | **fixed this round** — `line.divergent_frequency_resolution` now forwarded; it was dropped, so a stated choice still answered "choice required" |
| `server/src/lib/repositories/contractLineRepository.addContractLine` → `cloneTemplateLineToContract` (`packages/billing/src/repositories/contractLineRepository.ts:1305`) | yes — `divergentFrequencyResolution` + owner-client cycle |
| `contractWizardActions` template clone (`:2032`) | yes — per-line `edits.divergent_frequency_resolution` plus `clientBillingCycle`; `cloneTemplateLineToContract` prefers the per-line value (`contractLineRepository.ts:687`) |
| `ContractLineMapping.addContractLine` / `contractLineMappingActions.addContractLine` / `contractActions.addContractLine` | yes — resolution parameter, refusal returned before any write |
| `copyPresetToContractLine` / `copyPresetToContractLineInTransaction` (quick add, Add Lines) | yes — `overrides.divergent_frequency_resolution`; dialogs collect the answer before the first write |
| `createCustomContractLine` (custom line dialog) | yes — the dialog sends `cadence_owner` with the frequency it enabled |
| `ContractLineService.assignPlanToClient` (template → client contract) | yes — `data.divergent_frequency_resolution` |
| `ContractLineService.copyPlan` (`:2091`) | yes — `data.divergent_frequency_resolution` |
| `clientContractLineActions.addClientContractLine` (legacy clone) | yes — `resolveCopiedClientCadenceFrequency` with the request's resolution |
| `ContractLineService.bulkCreateContractLines` / generic `create` | n/a — these author a line with no contract (`contract_id` is stripped from the schema), so there is no client cycle to diverge from; the authored frequency is kept |
| `appliance-license-activities.ts` | n/a — writes `cadence_owner: 'contract'` with the licence term it means |

## 2. Readers that derive a period, window, normalization or label from a frequency

| Reader | Honours the cadence owner |
| --- | --- |
| `billingEngine` client cadence (`:4901`, `:5485`) | yes — periods from `clients.billing_cycle`; the line frequency is never read |
| `billingEngine` contract cadence (`:5659`, `getContractCadenceDefinition`) | yes — only on the contract-cadence branch, and only for schedulable frequencies |
| `billingEngine` prepaid block cadence (`:3500`) | yes — client branch reads the client's cycle and anchor; contract branch the line's frequency |
| `bucketUsageService.calculatePeriod` + rollover (`shared/billingClients/bucketUsageService.ts:482`) | yes — was `clientPlan.billing_frequency` for both the fallback window and the rollover step-back; now `effectiveBillingCadence`, so a preserved quarterly-on-monthly line gets monthly windows and finds last month's record. **Existing usage keeps its window** (`resolveRecordedUsageWindow`): `bucket_usage` is unique on (tenant, bucket_id, period_start), so a recorded window covering the date is reused and the bucket stays on its established window while any recorded row overlaps the cycle's window — the cycle applies from the first window that collides with nothing |
| `contractMonthlyValue` (`:519`) | yes — `effectiveBillingCadence` |
| `recurringMemberRate.normalizeToMonthlyCents` | neutral — takes the frequency its caller resolved; every live caller passes an effective one |
| reporting `QueryBuilder.buildAggregationField` (`:291`) | yes — SQL `CASE` on `cadence_owner` with the client cycle |
| `contractBillingTrace` (`:360`) | yes — `effectiveBillingCadence` |
| `contractCadenceFrequencyAudit` | yes — by design reports both: billed at the client cycle, authored at the stored frequency |
| `contractCadenceCoverageAudit` | n/a — `cadence_owner = 'contract'` only |
| wizard `ReviewContractStep` / `prepaidBlockConfigDraft` / `recurringAuthoringPreview` / `firstInvoiceLines` | yes — each resolves per line against the client's cycle before summarizing |
| client portal (`account.ts:696`, `BillingOverviewTab`, `ContractLineDetailsDialog`, `ClientAccount`) | yes — `effectiveBillingCadence` |
| EE simulator (`snapshotContractToScenario`, `draftContractToScenario`, `ScenarioPanel`) | yes — effective cadence, per earlier rounds |
| `billingAndTax.getNextBillingDate`, `BillingCycles.tsx`, `billingCycleAnchors` | n/a — these take `clients.billing_cycle` itself |
| `quoteConversionDiscounts` | n/a — quote items, before any line exists; conversion then decides the cadence through `resolveConvertedRecurringLineCadence` |
| `fixedServiceBasis.fixedLinesRecurringTotalCents`, `recurringMemberRate.resolveFixedLineRecurringTotal` | **left** — no production caller (a re-export and one integration test); normalizing by the line frequency there is dead code, and deleting it is outside this card |

## 3. Editors and dialogs that show a mismatched line — can it be resolved there?

| Surface | Resolution available |
| --- | --- |
| `ContractLines.tsx` line editor, unlocked | yes — both choices (contract cadence at the authored frequency, or confirm the client period) and a frequency select once on contract cadence |
| `ContractLines.tsx` line editor, **invoiced line** (`pricingOnly`) | **fixed this round** — the chip was shown with no way to act on it. The confirm-the-client-period choice is now offered and sends only `billing_frequency`; the cadence switch is not offered and the editor says why. The server refuses a cadence change on such a line through every writer (`updateContractLineInTransaction`, REST `update`/`updatePlan`, `updateContractLineAssociation` action and model) |
| `ContractLines.tsx` with `isReadOnly` | **left** — set only for a system-managed default contract, whose line authoring is disabled server-side (`assertContractLineIsAuthorable`); there is no write to offer |
| `ContractCadenceFrequencyAuditPanel` | yes — each row links to its contract's Contract Lines tab, which now resolves billed lines too |
| `ContractDetail` header / contract list / `ClientContractsTab` | n/a — read-only effective-cadence display |
| Quick add `ContractDialog`, `AddContractLinesDialog`, `CreateCustomContractLineDialog`, wizard-from-template step | yes — the choice is made before the first write. Quick add's "follows the client's billing schedule" notice and both of its counts now come from the RESOLVED selection (`selectedPresetCadence` → `resolveCopiedRecurringLineCadenceOwner`), so a preset sent to the contract's own schedule is no longer described as following the client's; `TemplateLinesStep` already read its own resolution |
| `ContractLineDialog` (presets), template wizard, `ContractTemplateDetail` | n/a — no client, so no cycle to diverge from; authored intent is kept until attachment |
| Client portal contract screens | n/a — customer-facing, read-only |

## Left deliberately

- The REST client update writing `clients.billing_cycle` directly
  (`ClientService.ts:711`) still skips `applyClientCadenceChange`: the operator's
  plan-review amendment 6 keeps it out of this card; named in the PR body.
- The two dead monthly-normalization helpers in §2.
- `isReadOnly` (system-managed default) line editing, per §3.
