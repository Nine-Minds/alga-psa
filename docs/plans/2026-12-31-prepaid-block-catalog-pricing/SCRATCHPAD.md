# Scratchpad — Prepaid Block Catalog Pricing

- Plan slug: `2026-12-31-prepaid-block-catalog-pricing`
- Created: `2026-12-31`

## Decisions

- (2026-12-31) Reuse main's rate-provenance vocabulary and migration shape (`20260912110000_add_rate_provenance_to_contract_lines.cjs`), not a boolean "follow catalog" flag. The `unreviewed` backfill keeps the migration money-neutral.
- (2026-12-31) The price date is the issuance's own calendar date. For consumption issuances it is `due_date`, which the follow-on invoice and due-work list also use. For cadence blocks it is the service-period start. This matches "a scheduled 1/1 price change applies to every issuance after that date."
- (2026-12-31) The catalog price is the sold-as service's per-hour published `service_prices` row in the contract currency. The block price is `round(block_minutes × rate ÷ 60)`, the same formula the editor already uses for its suggested price (`defaultBlockPriceMinor`).
- (2026-12-31) Scheduled manual changes use line-scoped `contract_pricing_schedules`. There is no new table, the overlap guard is reused, and it matches how fixed lines schedule a rate change. Whole-contract schedules are ignored for blocks, because their rate means a fixed-line fee.
- (2026-12-31) Resolver order: active line-scoped schedule → stored custom/unreviewed price → catalog. This matches `resolveFixedLineRate`, where a schedule beats the line override.
- (2026-12-31) Schedules are chosen by main's shared `selectActivePricingSchedule`, filtered to the block line (line-scoped rows only, `f95218c3d1`). A selected null-rate schedule blocks older schedules and falls through to the block's own price, exactly as on fixed lines (plan §2.3 of `2026-09-12-catalog-price-changes-reach-existing-contracts`). An earlier draft filtered null-rate rows out first; the audit found that diverged from main.
- (2026-12-31) The catalog step reuses main's member chain `resolveMemberRate` with a synthetic member for the sold-as service. That gives the effective published `service_prices` row in the contract currency, then the legacy `default_rate` (`catalog_legacy`, with main's warn log) only under main's gates: tenant default currency, no effective currency row (a retired row still blocks), no foreign primary price, and not pricebook-created (`priceBookCreatedCatalogItemIds`). Currency follows main's fallback fixes (`d2abd940d3`, `a50dc2d8e4`): caller, else contract, else tenant default.
- (2026-12-31) Writer rule from `804cdf3cd4`: writing any number sets `custom`, and null sets `inherited`, unconditionally. The pairing CHECK enforces it in the database.
- (2026-12-31) Clone and copy carry the label with the price, as `resolveClonedRate` does (`1679f1583b`, `d040678429`). Renewal (`89da9464b0`) bakes the schedule step in force. For a block line that step goes into the successor's `block_price` (`custom`), not the Hourly line's `custom_rate`.
- (2026-12-31) The save-time catalog check runs on the earliest date a new block can issue: max(business date, line start, assignment start), counting an inactive draft assignment's start. This follows main's draft-dating fix (`82843c8f52`, and the bundle snapshots `cceb394a5a`, `4c689cb198`, `360b96921c`).
- (2026-12-31) Prepaid config writes keep main's existing contract ownership boundary (`53572a2526`). This plan adds no new write paths.
- (2026-12-31) Wizard resume/re-save maps a stored number to `custom`, which is main's convention for operator-entered rates in the wizard (`contractWizardActions.ts` "The operator's explicit rate is a snapshot (`custom`)"). Wizard resume only applies to drafts, so no billed money moves.
- (2026-12-31) Rate Review and the rollout preview stay non-goals for this card. The editor switch and verified SQL are the opt-in paths.
- (2026-12-31) Add the `(tenant, block_price_provenance)` index on all three tables, as main's provenance migrations index `rate_provenance`, so a later Rate Review extension can scan `unreviewed` blocks. The longest index name is 52 characters.
- (2026-12-31) The EE simulator loads catalog terms only for blocks that follow the catalog (`prepaidBlockFollowsCatalog`), following `loadScenarioUnitPricing`, which loads only what it prices.
- (2026-12-31) The API keeps `block_price` required but nullable, so a client must say "follow the catalog" (`null`) explicitly instead of getting it by omission.
- (2027-01-01) `PrepaidBlockConfigFields` now has the UX-notes "Follow the catalog price" switch above the price input (`${idPrefix}-follow-catalog`). On: the input is read-only and shows the estimate. Off: the current estimate is kept as the starting custom price. The first build had no switch: typing a price made the block custom, and a "Follow the catalog price" link appeared only after that, so authors had no visible control while a block was inherited. The switch replaces that link. The no-catalog-price hint now points at the switch, not at typing.

## Discoveries / Constraints

- (2026-12-31) Main and rolling behave the same: `contract_line_prepaid_blocks.block_price` is read verbatim by the engine (`billingEngine.ts` `loadPrepaidBlockIssuanceSupply` / `loadCadencePrepaidBlockSupply`), the follow-on invoice, the due-work list, `contractMonthlyValue`, `billingAndTax.attachCadencePrepaidBlockAmountsToRows` and the client-cadence frequency impact. A dated catalog price never reaches a block.
- (2026-12-31) `contract_line_block_issuances.block_price` is already a nullable snapshot written at invoicing (`invoiceService.persistPrepaidBlockIssuance`). Scheduling an issuance does not freeze its price.
- (2026-12-31) The engine's hourly path treats a null or zero `hourly_rate` as "use the catalog price" (`billingEngine.ts`, "A stored 0 or unset rate is 'no contract rate'"). The config service's covered-service check still demanded a stored positive hourly rate. FR8 aligns that check with the engine.
- (2026-12-31) `adjustContractLineRates` already skips NULL prices (`whereNotNull`), so copying a line with `modify_rates` leaves an inherited block inherited.
- (2026-12-31) `templateClone.ts` `PREPAID_BLOCK_CONFIG_COLUMNS` drives every clone direction. Adding the label there covers template→line, line→line and line→template.
- (2026-12-31) `contract_template_line_prepaid_blocks` stays a local table on Citus. The other two are distributed, so the migration runs with `transaction: false`, like main's provenance migration.
- (2026-12-31) The existing `${table}_block_price_ck` CHECK (`block_price >= 0`) already passes NULL.
- (2026-12-31) Saved simulator scenarios carry `block_price: number` with no label. `normalizeProvenance` maps them to `unreviewed`, so they price exactly as before.
- (2026-12-31) `cloneContractLinesForRenewalDraft` (`renewalsQueueActions.ts`) bakes the active schedule rate into the successor's `customRate`. Once block lines can carry schedules, that would have moved a block-price step into the Hourly line's `custom_rate`. It now writes the step into the successor's `block_price`.
- (2026-12-31) Deferred revenue is unaffected. `resolvePricingScheduleRate` in `packages/reporting/.../deferred-revenue/loaders.ts` is used only for bucket periods (`buildBucketPeriodInputs`). Hour blocks are recognised from their invoiced `purchaseAmount`.
- (2026-12-31) Main's simulator reads `ContractScenario.pricing_schedules` directly (`scenarioChargeSource.ts`), so it is a required scenario field. Test fixtures must supply it.
- (2027-01-01) The Create Custom dialog's hourly picker sent no `currencyCode` and kept only `default_rate`, so its follow-catalog estimate was hours × `service_catalog.default_rate`. That disagreed with the line editor, which prices from the effective `service_prices` row. Example found on a deployed tenant: a 5-hour block showed $650 from a $130 default while the catalog price was $140 ($700). The picker now gets the contract currency, and the dialog passes `resolveContractAuthoringRate(item, currencyCode).rate` as `catalog_hourly_rate`, as the wizard's `PrepaidBlockLinesEditor` already did. `hourly_rate` still seeds from `default_rate`, which is main's unchanged behaviour for the line's own rate.
- (2027-01-01) Rebased onto #5076 (contract line service configuration repair) and main `592e866615`. #5076 adds the shared service roster (`contractLineServiceRoster.ts`) and one hourly-rate rule (`contractLineServiceConfigPolicy.ts`: a stored 0 is "no contract rate" unless marked explicit). `loadCoveredServicesWithHourlyRates` now reads that roster on the prepaid business date instead of its own catalog query, and the roster returns the catalog rate beside the effective rate (`catalogRate`). An explicit zero therefore stays 0 in the summary, as the engine bills it, and the save rule "covered hourly rate must be > 0" still refuses it.
- (2027-01-01) Main took AMP 2.18 (quote decision snapshots) and 2.19 (time-sheet reversal audit), so block price provenance moved to AMP 2.20 (`AMP_220_COLUMNS`, `columnsRequiringAmp220`). The migrations were renamed to `20270101130000` / `20270101130100` so they sort after main's and #5076's newest (`20270101120000`).

## Validation (2026-12-31, Windows, no local Postgres)

- `shared`: `billingClients/__tests__/prepaidBlockPrice.test.ts` 11/11.
- `ee/server`: `contractSimulator.cadencePrepaidBlockLedger` 13/13, `draftTimingInvariant`, `locations` 6/6.
- `packages/billing`: `prepaidBlockConfigDraft`, `prepaidBlockCustomLineDialog`, `contractPricingScheduleActions.customRate` and `.dates` 79/79. The rest of the package's failures on this machine are timeouts and CRLF-sensitive static source tests in files this plan does not touch.
- `server`: `resolveContractLineCharges` 20/20 and `contractLinePrepaidBlockSchema`.
- DB-gated tests (`*.db.test.ts`, integration) were read, not run. Their fixtures insert numeric prices with a NULL label, which still bills the stored price (`prepaidBlockFollowsCatalog` is false). `renewalDraftClone.db.test.ts` gained a block-schedule case that needs `HOUR_BLOCK_DB_TESTS=1` and Postgres.

## Likely Implementation Touchpoints

- `server/migrations/20270101130000_prepaid_block_price_provenance.cjs`
- `shared/billingClients/prepaidBlockPrice.ts` (resolver and loader)
- `packages/billing/src/lib/billing/chargeResolution/{types.ts,prepaidBlockRules.ts}`, `billingEngine.ts`
- `packages/billing/src/services/{prepaidBlockConfigService.ts,prepaidBlockFollowOnInvoice.ts}`, `lib/prepaidBlockDueWork.ts`
- `shared/billingClients/{contractMonthlyValue.ts,clientCadenceLineFrequency.ts,templateClone.ts}`, `packages/billing/src/actions/billingAndTax.ts`
- `packages/billing/src/actions/{contractPricingScheduleActions.ts,contractWizardActions.ts,prepaidBlockActions.ts,renewalsQueueActions.ts}`, `packages/billing/src/repositories/contractLineRepository.ts`
- `packages/billing/src/components/billing-dashboard/contracts/{prepaidBlockConfigDraft.ts,PrepaidBlockConfigFields.tsx,PrepaidBlockPanel.tsx,TemplatePrepaidBlockPanel.tsx,PricingSchedules.tsx,PricingScheduleDialog.tsx}` and the wizard review steps
- `server/src/lib/api/{schemas/contractLineSchemas.ts,services/ContractLineService.ts}`
- `packages/types/src/interfaces/{prepaidBlock.interfaces.ts,contractSimulation.interfaces.ts}`
- `ee/server/src/lib/billing/simulator/{scenarioChargeSource.ts,snapshotContractToScenario.ts,draftContractToScenario.ts,loadScenarioPrepaidBlockCatalog.ts,scenarioPrepaidBlockPrice.ts,prepaidBlockLedger.ts}`

## Risks

- An inherited block on a contract whose sold-as service loses its published price (retired, or never priced in that currency) refuses to invoice. That is intended (fail fast), and the save-time check catches the common case. A later retirement surfaces at invoicing with the line, service, currency and date named.
- Clients can see block prices change at the next issuance after a catalog change. That is the requested behaviour, but tenants should opt in per block (backfill is `unreviewed`).
- Simulator parity depends on the snapshot loading published catalog rows and line-scoped schedules for block lines. The parity test fixtures keep numeric prices (`unreviewed`), so they keep passing. New resolver tests cover the inherited path.
