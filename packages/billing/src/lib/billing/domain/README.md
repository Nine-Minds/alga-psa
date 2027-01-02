# Contract billing calculation boundary

`calculateContractBilling` is the only document-level financial entry point for contract billing. Production and simulation loaders pass the same fully resolved, unpriced obligation union with an explicit `live` or `simulate` mode. Obligations contain storage-independent camel-case line, pricing, timing, service, and activity facts; they never contain an `IClientContractLine`, database activity row, `IBillingCharge`, or family compute-input object. Preloaded tax policies are supplied separately by key at the document boundary. The document engine privately translates normalized facts for the legacy arithmetic modules, dispatches fixed, hourly, usage, bucket, product/license, discount, and adjustment calculation, builds canonical lines and explanations, and owns tax and totals. The domain functions perform no database or network I/O and have no clock, random ID, numbering, audit, event, or persistence dependency.

Callers must never invoke `calculateContractCharge` or financial compute modules directly; those symbols are intentionally absent from the package/domain public barrels and are implementation details of the document engine. Production may provide explicitly scoped non-contract supplemental charges because project, material, and manual billing are outside this contract consolidation, but contract charges must always arrive unpriced. `assertLiveContractBillingResult` is the mandatory runtime guard at a persistence boundary. Simulation never receives a commit adapter; production retains its existing transaction, reconciliation, invoice finalization, audit, idempotency, and event stages around the pure result.

In production, `calculateBillingForPreparedPeriod` calls only the `load*Obligation` adapters for contract families before its single `calculateContractBilling` call. Those adapters resolve tenant-scoped storage facts into the normalized union and return no priced lines. Compatibility `calculate*Charges` methods may remain for isolated previews and legacy tests, but they are not part of live invoice orchestration.

Charge results carry their explanation associations directly, so adapters never reconstruct charge keys. Discounts and adjustments also require an explicit execution mode. Production passes the guarded live document through `applyCanonicalLiveBillingResult`; that handoff preserves persistence identities and rich source rows while taking document totals only from the canonical calculation.

Future pricing, proration, tax, adjustment, schedule, charge-key, explanation, and rounding rules belong in this domain layer or one of the compute modules it exclusively dispatches. Do not add direct charge-family calls, financial formulas, or a parallel total pipeline to `BillingEngine` or simulator presentation code. Storage and scenario shapes are normalized before this boundary; persistence maps the canonical live result without recalculating money.


## Contract configuration checks

Before collecting charges, the resolver checks persisted service configuration types against the charge family registry. It rejects unsupported and missing types on invoice lines, including services covered by pools. In a persisted recurring run, the selected service periods determine which contract lines are validated. Invoice previews and generation report the line, service, and type. Generation fails before the invoice or source links are written.

Use **Repair service configuration** on the affected live contract line. Repair reuses the existing configuration ID and terms when its typed detail rows identify a single supported type and no sibling has that type. An ambiguous configuration requires explicit correction.

## Hourly after-hours pricing

An hourly service with the after-hours rate enabled uses its own multiplier. Otherwise the contract line's setting applies. A service row left at its default of disabled does not switch off a rate enabled on the line. Pricing uses the schedule and timezone on the client's assigned SLA policy. If the policy has no available schedule, pricing uses the tenant default, with the client's timezone when set. Both paths use the selected schedule's holidays and opening and closing boundaries. A missing schedule or an invalid multiplier or timezone blocks pricing for work that requires those terms. Pool burn uses its own schedule and multiplier.

The hourly calculator resolves the base rate and applies the entry minimum and rounding first. It distributes the resulting billable minutes by elapsed time across business-hours boundaries. A zero-length entry uses the classification at its start. Overtime still starts at the existing threshold on the adjusted minutes. Out-of-hours slices multiply the applicable regular or overtime rate. Rates round up to minor units and the entry total rounds once. Taxes, discounts, and adjustments use the resulting charges.

The simulator's aggregate hours represent one continuous span beginning at midnight UTC on the first service-period day. Its estimate matches live billing when the physical spans and per-entry terms match that assumption. Forecasts based on aggregate hours can differ from invoices for work performed at other times or split across entries.

Catalog rates use the latest published price effective at the start of each service period. Retirement applies to the selected row, so a retired price cannot revive an older catalog rate.
