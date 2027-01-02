# Prepaid Block Catalog Pricing

- Slug: `2026-12-31-prepaid-block-catalog-pricing`
- Date: `2026-12-31`
- Status: Draft

## Summary

Prepaid Block lines store `block_price` as a fixed snapshot in minor units. Every block issued afterwards bills that number, even after the catalog price of the block's sold-as service changes. This plan gives block prices the same ownership model the rate-provenance plan gave contract lines (`docs/plans/2026-09-12-catalog-price-changes-reach-existing-contracts.md`):

- `inherited`: the block follows the catalog. Each issuance is priced from the sold-as service's published catalog price on the issuance's own calendar date.
- `custom`: a person chose this price, and it bills as stored.
- `unreviewed`: an existing stored price that nobody has classified yet. It bills exactly as it does today.

An operator can also schedule a manual block price change. A line-scoped pricing schedule on a block line replaces the block price for blocks issued while the schedule is active. Pricing schedules already work this way for fixed lines.

## Problem

- A catalog price change effective `2027-01-01` never reaches a prepaid block. Hourly overage on the same line can follow the catalog, because the engine falls back to the catalog price when `hourly_rate` is unset. The block fee stays at the snapshot taken when the line was authored.
- An operator cannot schedule a block price change. The only option is to edit `block_price` on the day the change should start. Any edit applies to every unbilled issuance, including ones due before the intended date.
- `block_price` is `NOT NULL`, so a block cannot express "no number of its own; follow the catalog."
- Draft renewals and contract-wide catalog rollouts cannot tell a deliberately negotiated block price from a number the wizard filled in from the catalog. That is the same ambiguity the rate-provenance plan resolved for fixed lines.

## Goals

- Price each block issuance on its own calendar date. A catalog change effective `1/1` applies to every block issued on or after `1/1`, and to none issued before.
- Mirror main's rate-provenance model (`custom` / `inherited` / `unreviewed`) on all three block config tables, with the same backfill and constraints.
- Let operators schedule a manual block price change through the existing line-scoped pricing schedules, or apply a manual price immediately by editing the block.
- Keep invoices, due-work amounts, contract value, cadence previews and the EE simulator on one shared resolver, so they cannot disagree about a block's price.
- Keep existing money behaviour unchanged until a person opts a block into following the catalog.

## Non-goals

- Extending Rate Review (`rateReviewActions.ts`) to list `unreviewed` blocks. It is fixed-line specific today. Blocks become reviewable through the block editor's "Follow catalog price" switch.
- Extending the catalog rollout preview (`previewCatalogPriceChanges.ts`) to enumerate affected blocks.
- Applying whole-contract (unscoped) pricing schedules to blocks. A whole-contract schedule's rate is a fixed-line fee and has no meaning as a block price.
- A block-specific currency fallback. Inherited blocks use main's shared member chain (`resolveMemberRate`) unchanged. That chain prefers a published `service_prices` row in the contract currency and admits the legacy `service_catalog.default_rate` only where main already does (tenant default currency, no effective currency row, no foreign primary price, not a pricebook-created item). Anything else refuses to invoice with a descriptive error.
- Re-pricing blocks that are already invoiced. Issuance snapshots taken at invoicing (`contract_line_block_issuances.block_price`) are immutable.
- Classifying AMP workspace imports. Those rows keep a stored price and normalise to `unreviewed`.
- Changing how hourly overage on a block line is priced.
- Changing deferred-revenue recognition. Hour blocks are recognised from their invoiced `purchaseAmount`, and the deferred-revenue loaders apply pricing schedules only to bucket periods.

## Users and Primary Flows

### Follow the catalog (new default for new blocks)

1. The author adds or edits a Prepaid Block line. "Follow catalog price" is on, and the field shows the current estimate: hours × the sold-as service's catalog price in the contract currency.
2. Saving stores `block_price = NULL` and `block_price_provenance = 'inherited'`. If no catalog price resolves for the sold-as service in the contract currency on the business date, the save is refused with a message asking for a block price.
3. Each issuance (consumption trigger, cadence period or manual issue) is priced on its own date. A catalog row effective `2027-01-01` prices blocks issued on or after that date.

### Set a manual price now

1. The author turns "Follow catalog price" off and enters a price.
2. Saving stores the price as `custom`. Every unbilled issuance uses it from now on, which is today's behaviour.

### Schedule a manual price change

1. On the contract's Pricing schedules tile, the author adds a schedule scoped to the block line, with an effective date, an optional end date and a block price.
2. Blocks issued while the schedule is active bill the schedule's price. Blocks issued before or after it fall back to the block's own price (catalog or custom).

### Existing blocks

Every existing block is backfilled as `unreviewed` and bills exactly as before. The author opts in per block by turning on "Follow catalog price". An operator can also bulk-update the labels with verified SQL.

## UX / UI Notes

- `PrepaidBlockConfigFields` adds a "Follow catalog price" switch above the price input:
  - On: the input is read-only and shows the catalog estimate, with help text that the price is re-read at each issuance and that changes can be scheduled from Pricing schedules.
  - Off: the input is editable. The existing reset button becomes "Follow catalog price".
- `PrepaidBlockPanel` and `TemplatePrepaidBlockPanel` show "Follows catalog" together with today's resolved price for an inherited block, and the stored price otherwise.
- The contract and template wizard review steps show "Follows catalog" instead of a frozen number for inherited blocks.
- Pricing schedules list block lines alongside fixed-fee lines. The dialog shows block-specific help text when a block line is selected.
- All new strings go in `msp/contracts` for every locale, including the `xx`/`yy` pseudo-locales.

## Requirements

### Functional Requirements

1. A server migration adds `block_price_provenance text` to `contract_line_prepaid_blocks`, `contract_template_line_prepaid_blocks` and `contract_line_preset_prepaid_blocks`. It also:
   - makes `block_price` nullable
   - backfills existing rows to `unreviewed`
   - adds a value CHECK (`NULL` or `custom` / `inherited` / `unreviewed`)
   - adds a pairing CHECK (`inherited` requires a NULL price; `custom` / `unreviewed` require a non-null price)
   - adds a `(tenant, block_price_provenance)` index per table, as main's provenance migrations do
2. A pure shared resolver prices one block on one date in this order, mirroring `resolveFixedLineRate`:
   - the newest line-scoped pricing schedule active on that date, chosen by the shared `selectActivePricingSchedule`. A selected schedule without a rate blocks older schedules and falls through, as on fixed lines (plan §2.3 of `2026-09-12-catalog-price-changes-reach-existing-contracts`).
   - otherwise the stored price for `custom` / `unreviewed`
   - otherwise `round(block_minutes × catalog rate ÷ 60)`, with the sold-as service's hourly rate on that date taken from the shared member chain `resolveMemberRate` (source `catalog`, or `catalog_legacy` where main admits the legacy `default_rate`)

   An unresolvable price throws a descriptive error naming the line, service, currency and date. A missing provenance label normalises the way `normalizeProvenance` does.
3. A batch loader supplies the resolver from tenant-scoped reads: block config rows, line-scoped pricing schedules, published `service_prices` for the sold-as services (`onlyPublishedPriceBookRows`), and the legacy-eligibility inputs (`priceBookCreatedCatalogItemIds`, tenant default currency).
4. The billing engine prices consumption issuances on the issuance `due_date` and cadence blocks on the service-period start. The resolver rules (`selectIssuableBlocks`, `planCadenceBlock`) call the shared resolver, so the engine and the EE simulator agree.
5. The follow-on invoice (`createPrepaidBlockFollowOnInvoice`) and the invoice-generation due-work list price an issuance on its `due_date`. A due-work row whose price cannot be resolved stays listed with no amount; it is not hidden.
6. Contract monthly value, the cadence block amounts in the invoice candidate list, and the client-cadence frequency impact use the resolver, and degrade to "no amount" rather than failing when a price cannot be resolved.
7. The config service accepts `block_price: null` as "follow catalog" (`inherited`) and a number as `custom`. Saving an inherited block on a contract line runs the resolver on the business date, so it is refused unless a catalog price resolves for the sold-as service in the contract currency. Preset and template configs store the label without that check, because templates are currency-neutral.
8. The covered-service hourly-rate check on block lines falls back to the published catalog price in the contract currency on the business date. A block line whose overage follows the catalog can then still be saved.
9. Template → contract, contract → contract and contract → template copies carry `block_price_provenance` with `block_price`. Preset → line copies carry both. A renewal draft bakes the block line's pricing-schedule step in force into the successor's `block_price` (as `custom`), not into the Hourly line's `custom_rate`, because renewal clones do not copy schedules.
10. The contract wizard round-trips an inherited block as "Follow catalog price". The REST API requires `block_price` to be sent explicitly: a number (`custom`) or `null` (`inherited`). The response includes `block_price_provenance`.
11. Line-scoped pricing schedules accept Hourly lines that carry a Prepaid Block config. Whole-contract schedules never apply to blocks. A null-rate schedule blocks older schedules on the block line and falls through to the block's own price.
12. The block editor offers "Follow catalog price" and a manual price. Panels and review steps label inherited blocks and show the resolved price when one is available.
13. The EE contract simulator carries block provenance, catalog prices and line-scoped schedules into scenarios, so simulated issuances price exactly like the engine. It loads catalog terms only for blocks that follow the catalog, as `loadScenarioUnitPricing` loads only what it needs. Saved scenarios without the new fields keep their stored price.

### Non-functional Requirements

- Amounts stay integer minor units at every boundary.
- The resolver is pure and covered by unit tests. Loaders are tenant-scoped through `tenantDb`.
- No new block-specific fallbacks. Prices go through main's shared chain, and an unresolvable price fails fast with an actionable message at invoicing time.

## Data / API / Integrations

- Schema: `block_price` becomes nullable and gains a `block_price_provenance` column on the three config tables. `contract_line_block_issuances.block_price` remains the immutable snapshot written at invoicing.
- API: `prepaidBlockConfigSchema.block_price` becomes `nullable()` (still required). The line response includes `block_price_provenance`.
- Types: `IPrepaidBlockConfigFields.block_price: number | null` and `block_price_provenance?: RateProvenance | null`.

## Security / Permissions

No permission changes. Existing billing read/update checks and tenant-scoped actions remain authoritative.

## Observability

The resolver's error names the line, the sold-as service, the currency and the date. Invoice generation surfaces it like any other pricing refusal.

## Rollout / Migration

The migration is money-neutral. Every existing block becomes `unreviewed` and bills as before. Tenants opt individual blocks into catalog pricing through the editor or verified SQL. Rolling back the migration refuses while any block is `inherited` (NULL price), and asks the operator to set prices first.

## Open Questions

- None blocking. Bulk classification of `unreviewed` blocks through Rate Review is a follow-up.

## Acceptance Criteria (Definition of Done)

- An inherited block issued on `2026-12-31` bills the catalog price effective that day. One issued on `2027-01-01` bills the price effective `2027-01-01`.
- A line-scoped pricing schedule on a block line overrides the block price only for issuances dated inside the schedule.
- `custom` and `unreviewed` blocks bill their stored price, as today.
- Saving an inherited block whose catalog price does not resolve in the contract currency is refused with an actionable message.
- The engine, follow-on invoice, due-work list and EE simulator produce the same block price for the same date.
- A renewal draft of a block line with an active line schedule carries that step as the successor's block price, and leaves the Hourly line rate alone.
- Unit tests for the resolver, config normalisation, draft mapping and clone columns pass. The billing, shared, types and ee/server typechecks pass, and translation validation passes.
