# Tax engine seam: plan

Repository: `nine-minds/alga-psa`. Code references were read on main at `5cac6eafa` (2026-12-29). Items marked **Decision** need Robert before the piece that depends on them starts.

Naming: PR 4473 already uses "tax engine" for Alga's own calculator (`shared/billingClients/taxEngine.ts`). In this plan "engine" means an outside service such as Avalara. In code, call it a tax provider (`tax_provider`) so the two are not confused.

## 1. Goal

Let a tenant hand invoice tax to an automatic tax engine. Alga saves the invoice, the engine calculates the tax, and the engine is told when the invoice is issued, voided or credited. Avalara AvaTax is the first engine. Each partner supplies their own Avalara credentials.

Done means:

- A tenant can choose "Alga tax rates" (today's behaviour), "Accounting package" (today's Xero and QuickBooks hand-off) or a connected tax engine, with a per-client override.
- An engine invoice cannot be finalized until its tax matches what is on the draft.
- A finalized engine invoice is recorded once in the engine, and voids and credit notes reach it even if the engine was down at the time.
- Tenants that do not turn an engine on see no change.

## 2. What exists today

There is no general tax seam. There are two separate paths.

**Alga's own calculation.** `calculateAndDistributeTax` in `packages/billing/src/services/invoiceService.ts:2517` runs inside the caller's database transaction. It is called from invoice generation, manual invoices, draft recalculation (`billingEngine.ts:8533`), sales order invoicing, prepaid block and hour block invoices, tax source changes, the REST `InvoiceService` (three places) and the extension invoicing host API. An HTTP call cannot go here: it would hold row locks and the tenant billing lock while waiting on a vendor.

**Accounting package hand-off.** `tax_source` on the invoice is `internal`, `pending_external` or `external`. A `pending_external` invoice is sent to Xero or QuickBooks, which works out the tax, and `externalTaxImportService.ts` writes it back. `validateInvoiceFinalizationInternal` (`taxSourceActions.ts:141`) blocks finalizing while tax is pending.

Useful pieces to build on:

- `resolveEffectiveTaxSource.ts`: client override, then tenant default, then internal.
- `reconcileInvoiceAdjustmentTransaction` (`invoiceService.ts:3050`): posts only the change in total when a draft is edited.
- `accounting_sync_operations`: a working example of a per-tenant queue of outbound operations.
- `enterpriseMarketplaceBridge.ts`: the pattern for calling Enterprise code from the shared billing package.
- `ee/packages/avalara` (`AvataxClient`) and `packages/emulators/avalara`, both merged in PR 5181. Nothing in the product calls them yet.

Existing behaviours that affect this work:

- If a region has no active tax rate, or the lookup fails, internal calculation logs the error and saves **zero tax** (`invoiceService.ts`, the catch in the region loop). An engine must never do this.
- Internal calculation uses **today's date**, not the invoice date. Engines should use the invoice date.
- `allow_external_tax_override` is read by the resolver but not enforced there.
- Generated drafts post an `invoice_generated` ledger entry before they are finalized, so tax that arrives later changes the client's balance and must be posted as an adjustment.

**Related cards and pull requests.**

- "One tax engine for quotes and invoices" ([PR 4473](https://github.com/Nine-Minds/alga-psa/pull/4473), open at the time of writing) moves Alga's own rate calculation and quote tax into shared code. It does not add outside providers, and it leaves `calculateAndDistributeTax` and its callers in place, so this plan still applies. Start pieces 1, 2 and 9 after it merges. Quote estimates in 3.8 should then plug in at `shared/billingClients/quoteRowTax.ts`, and its "tax unresolved" result is a good model for showing tax that could not be calculated.
- "Connect Alga to Avalara directly for sales tax calculation" is an earlier, unstarted card for the same outcome. This plan covers it in ten pieces. Check its design questions during breakdown, then retire it.

## 3. Design

### 3.1 Keep the engine separate from `tax_source`

Add `invoices.tax_provider` (nullable, for example `avalara`) and leave `tax_source` as `internal` on those invoices.

Accounting code reads `external` and `pending_external` as "Xero or QuickBooks owns this tax" in many places: export selection, export validation, adapter payloads, scheduled auto-export, drift detection and tax import. With `tax_source = 'internal'`, those paths already treat Alga's stored tax as final and send it. Reusing the external values would make them send the invoice out untaxed and wait for an import.

`tax_provider` is copied onto the invoice when it is created. Changing the tenant setting later does not change existing invoices.

### 3.2 Engine interface

Lives in the shared billing package, with no vendor types in it.

| Operation | When | Requirement |
|---|---|---|
| `testConnection` | Settings | No side effects |
| `estimate` | Previews and quotes | Records nothing in the engine |
| `calculate` | Draft saved or edited | Safe to repeat for the same document |
| `commit` | Invoice finalized | Safe to repeat |
| `reopen` | Invoice unfinalized | May answer "locked" |
| `void` | Invoice voided or deleted | Safe to repeat; may answer "locked" |
| `refund` | Credit note finalized | Uses the original invoice's tax date when known |

Every failure is classified as retryable, needs a person (bad address, bad credentials, locked document), or unknown outcome. Unknown outcome is resolved by repeating the same call or reading the document back. `AvataxError` already carries `retryable` and `ambiguous`.

### 3.3 Shared taxable lines

Build one function that turns a saved invoice into engine input: document id, currency, invoice date, customer, exemption, seller and customer addresses, and lines with amount after discount, quantity, tax code and location.

It must match current rules:

- Fixed-plan charges are taxed through `invoice_charge_fixed_details`, where each detail has its own `is_taxable` and region, and empty values inherit from the parent.
- Discounts are allocated before tax through `allocateDiscountsBeforeTax`. Send net line amounts, not separate discount lines.
- Line addresses use the charge's `location_id` first, then the client's address.
- Amounts are integer minor units in Alga and major units in AvaTax. The engine adapter converts them.
- Services with no Alga tax rate are treated as non-taxable today. For an engine, the service's tax code decides, unless the line is explicitly exempt.

Internal calculation keeps its own path at first. Moving it onto the shared lines is a later cleanup.

### 3.4 Calculate after save

1. Inside the save transaction, an engine invoice gets its calculation marked `pending`, a new input version, and a queued `calculate` operation. Tax is saved as zero and shown as "not calculated yet", never as a real zero.
2. After commit, the caller tries the calculation straight away so the user normally sees tax within the same action. If that fails or times out, the queued operation retries.
3. The result is written in a second transaction that locks the invoice and checks the version. If the draft changed meanwhile, the answer is dropped.
4. Writing the result updates line tax, fixed detail tax, line totals and invoice totals, then calls `reconcileInvoiceAdjustmentTransaction`.

All callers of `calculateAndDistributeTax` need this. Put the "mark pending" step inside that function so no caller can miss it, and put the "calculate now" step in one helper that callers run after their commit.

### 3.5 Finalize

- Extend `validateInvoiceFinalizationInternal` to refuse an engine invoice unless its result is current. Repeat the check under the row lock inside `finalizeInvoiceWithKnex`, because a draft can change between the two.
- Queue `commit` in the finalize transaction. Do not call the engine there.
- Two callers create and finalize without a person: zero-dollar invoices (`invoiceGeneration.ts`) and prepaid auto-replenishment (`prepaidAutoReplenishment.ts`). They must wait for tax, then finalize, or leave the draft with a visible reason.

### 3.6 Void, unfinalize, delete and credit notes

- `voidInvoiceLocally` is shared by the user, REST and accounting-driven voids, so queue `void` there.
- `unfinalizeInvoice` queues `reopen`. If the engine says the document is locked because its tax period was filed, tell the user to issue a credit note instead. This needs a check before the invoice is reopened, not after.
- `deleteInvoiceWithKnex` can delete finalized invoices as well as drafts. The queued `void` must therefore survive the invoice row being deleted, so no cascading foreign key.
- Negative invoices become credit notes at finalize through `numberCreditNote`. Queue `refund` with positive amounts converted to a return. Where the credit links to an original invoice, use that invoice's tax date. Where it does not, use the credit note's own date and record that.
- Operations for one invoice run strictly in order. A `void` must not overtake a `commit`.

### 3.7 Accounting exports

Because `tax_source` stays `internal`, Xero and QuickBooks receive Alga's stored tax through the existing path. Three things still need work:

- QuickBooks export validation requires a tax mapping for each charge's `tax_region` (`accountingExportValidation.ts`). Engine invoices need a single "engine tax" mapping instead.
- Confirm Xero accepts engine tax amounts that do not equal its own rate multiplied by the line amount.
- Block changing an engine invoice to `pending_external`. Otherwise two systems would own the tax.

### 3.8 Previews and quotes

Previews (`taxAfterDiscounts.ts`) and quotes (`quoteCalculationService.ts`) calculate tax without a saved invoice. First release: previews say "Tax calculated when the draft is saved", and quotes use `estimate` on save. Converting a quote must not copy the quoted tax onto an engine invoice.

## 4. Data model

| Change | Purpose |
|---|---|
| `tenant_settings.default_tax_provider` | Tenant's engine, empty by default |
| `client_tax_settings.tax_provider_override` | Per-client choice, including "none" |
| `invoices.tax_provider` | Engine that owns this invoice's tax |
| `tax_provider_documents` | One row per invoice: engine, document code, status (`pending`, `calculated`, `failed`, `committed`, `voided`), input version, last error, totals, calculated and committed times |
| `tax_provider_operations` | Queue: operation, order within the invoice, status, attempts, next attempt, error, payload |
| `tax_provider_line_results` | Tax by line and jurisdiction, for the invoice screen and support |
| `service_catalog` tax code | Engine tax code per service, with a tenant default |

All new tables are keyed by tenant first and distributed like the other billing tables. `tax_provider_operations` has no foreign key to `invoices`. Credentials go in the tenant secret store, never in these tables. New columns also need adding to workspace export and import (`packages/migration-spec`, `packages/jobs/src/lib/migrations`), tenant deletion, REST schemas and OpenAPI.

## 5. Breakdown

| # | Piece | Depends on | Size |
|---|---|---|---|
| 1 | (After PR 4473) Schema, engine interface, engine registry, setting resolver, and a fake engine for tests. No visible change. | None | Medium |
| 2 | Shared taxable lines, with tests comparing its totals to internal calculation | 1 | Medium |
| 3 | Calculate after save: pending state, versioning, write-back, ledger adjustment, all callers | 1, 2 | Large |
| 4 | Queue worker: ordering, retry with backoff, unknown outcomes, failed-operation list | 1 | Medium |
| 5 | Finalize gate and commit, including unattended finalize | 3, 4 | Medium |
| 6 | Void, unfinalize, delete and credit notes | 5 | Large |
| 7 | Accounting export checks for Xero and QuickBooks | 3 | Medium |
| 8 | Avalara engine on top of `AvataxClient`: mapping, credentials, settings screen, tax code picker, address check | 1, 2 | Large |
| 9 | Invoice screens: tax status, recalculate button, errors, jurisdiction detail, previews and quotes | 3 | Medium |
| 10 | End-to-end run against the emulator, then the Avalara sandbox; rollout flag; documentation | 5 to 9 | Medium |

Pieces 1 and 2 come first. After that, 3, 4 and 8 can run in parallel. Keep everything behind one feature flag until piece 10 passes. The flag must cover the whole path: turning on calculation without commit and void would leave Avalara's records wrong.

## 6. Acceptance tests

Use the emulator (`ALGASIM_OPT_IN=avalara`, port 4160) for all of these. It can simulate faults, including a response lost after the work was done.

1. With no engine set, invoice totals and accounting exports match main exactly.
2. An invoice with a fixed-plan bundle, a percentage discount, a credit line and two locations gets the right tax on each line, and the lines add up to the invoice tax.
3. A draft edited while a calculation is running ends with tax for the edited draft.
4. With the engine down, the draft saves, shows tax as pending and cannot be finalized. When the engine returns, it calculates without help.
5. A lost response during commit results in one committed document.
6. Finalize then immediate void ends as voided in the engine.
7. Deleting a finalized invoice still voids it in the engine.
8. Unfinalizing a locked document is refused and the invoice stays finalized.
9. A credit note for an earlier invoice uses that invoice's tax date.
10. The client's ledger balance equals the invoice total after tax arrives and after each edit.
11. Xero and QuickBooks exports carry the engine's tax and do not enter the tax hand-off.
12. One tenant's credentials and documents are never used for another tenant.

## 7. Risks

- **Missed caller.** A path that saves an invoice without queuing a calculation would leave it stuck or untaxed. The finalize gate is the backstop, and it must fail closed.
- **Emulator accuracy.** Its rates are made up, and its rounding, error responses and address handling have not been compared with real AvaTax. Sandbox access depends on Avalara's demo.
- **Locked documents.** Once a tax period is filed, Avalara will not change the document. Void and unfinalize need to handle that before anything changes in Alga.
- **Bulk invoicing.** A month-end run could produce hundreds of calculations at once. The worker needs a per-tenant concurrency limit.

## 8. Decisions for Robert

1. **Editions.** Recommended: the seam ships in shared code, and Avalara is Enterprise only. Affects pieces 1 and 8.
2. **Engine outage at finalize.** Recommended: block finalizing and retry, with no manual override in the first release. Affects piece 5.
3. **Existing drafts when an engine is turned on.** Recommended: leave them alone and offer a per-draft switch. Affects piece 3.
4. **Communications tax.** Phone and VoIP taxes use a separate Avalara product. Recommended: out of scope for now. Affects piece 8.
5. **Avalara partner programme.** Whether Nine Minds registers as a certified connector. Does not block the build.

## 9. Out of scope

- Moving Alga's own tax rates or the accounting package hand-off onto the engine interface.
- Fixing the existing zero-tax-on-error and today's-date behaviours for internal tax. Worth separate cards.
- Filing returns, storing exemption certificates in Avalara, vendor bills and use tax.
- A second engine. The interface should allow one, but none is planned.

## 10. Reference

- Avalara scope document: https://claude.ai/artifact/PpRNPM7AmqWHgLY7QUpZfD
- Client and emulator: https://github.com/Nine-Minds/alga-psa/pull/5181
- Discount-before-tax design: `docs/plans/2026-10-29-invoice-quote-discount-before-tax.md`
