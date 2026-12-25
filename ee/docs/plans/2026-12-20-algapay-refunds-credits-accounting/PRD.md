# AlgaPay — Unified refunds, account credits, and accounting reconciliation

2026-12-20 · Alga PSA · v1 implementation plan for XO breakdown

## 1. Outcome and scope

An MSP can return money to the original payment method, issue credit against future invoices, or do both in one transaction from the staff perspective. Alga PSA records which part succeeded, what the customer still owes, what they can spend later, and what reached accounting. A separate, explicit action lets staff return money when a customer still owes the charge and needs to pay again.

Today a confirmed refund reverses payment. That can make an intentionally discounted invoice collectible again. A separate manual credit can compensate the customer twice or leave an unlinked accounting record. Existing invoice, credit and payment primitives can support the new flow if each correction retains its original intent.

**In scope** are finalized positive invoices with settled AlgaPay allocations, card and supported ACH refunds, multiple partial adjustments, line and custom amounts, independent recovery, profile-scoped credit, collections, client history and notices, and accounting reconciliation in connected Enterprise deployments. Keep shared billing behavior available in both editions wherever AlgaPay is enabled. Accounting delivery is optional and separate from fulfillment.

**Outside v1** are client refund requests or allocation choices, pooled or transferable refund credits, cashing out issued credit, new expiry settings, new chargeback workflows, automated reclassification of historical refunds, cross-currency conversion, and rebuilding the processor. Use the existing AlgaPay v1 contract. Surface any missing service capability as a named dependency before enabling that operation.

### Worked acceptance cases

Each row starts with a fresh $500 invoice paid in full by one settled $500 payment, no other credits, fees excluded. Values include tax where applicable. “Applied here” is the price correction immediately consumed on the original invoice. “Later” is spendable credit. Due is the original invoice balance after the indicated events.

| Staff choice and result | Returned | Net cash retained | Applied here | Later | Due |
|---|---:|---:|---:|---:|---:|
| Refund the full charge | $500 | $0 | $500 | $0 | $0 |
| Refund part of the charge | $100 | $400 | $100 | $0 | $0 |
| Issue future credit only | $0 | $500 | $0 | $150 | $0 |
| Split a $150 adjustment | $100 | $400 | $100 | $50 | $0 |
| Split, cash failed and credit succeeded | $0 | $500 | $0 | $50 | $0 |
| Same failure, convert the failed $100 to credit | $0 | $500 | $0 | $150 | $0 |
| Split, cash succeeded and credit failed | $100 | $400 | $100 | $0 | $0 |
| Refund and request repayment | $75 | $425 | $0 | $0 | $75 |
| Refund and request full repayment | $500 | $0 | $0 | $0 | $500 |

For the successful split, the next eligible $500 invoice draws $50 once and only $450 is collectible. If it is $30, consume $30 and carry $20 forward indefinitely. With auto-apply disabled, $50 stays available until staff apply it. If an original $500 invoice instead had $300 paid, a $100 ordinary cash refund leaves the existing $200 due unchanged. A $100 repayment refund increases that balance to $300.

## 2. Staff workflow and permissions

1. From the invoice payment timeline or Collections, open **Refund or Issue Credit** on a specific settlement. Identify the invoice, client, profile, currency, payment date, masked method and current status. Select one invoice allocation per submission. Explain unavailable choices with the remedy.
2. Default to **Refund to original payment method** with a matching reduction in the charge. Offer **Issue account credit** and **Split refund and credit** alongside it. Keep **Refund and request repayment** visually separate, with a warning about the new amount owed and a distinct confirmation. Repayment cannot be combined with a price reduction in one submission.
3. Prefer selecting original lines, quantities or partial amounts. Also allow a custom gross adjustment when its tax and revenue breakdown can be resolved. Require a reason, separate private staff notes from safe customer text, and prevent sensitive payment details in structured fields.
4. Preview original gross, source payment, prior and pending amounts, remaining eligibility, selected lines and tax, cash to return, credit consumed here, future credit, net paid, resulting amount due, and applicable automatic or manual drawdown policy. Show the outcome on success, with pending clearly labeled. Confirm explicitly with amounts and currency. Display the existing submission on repeated clicks.
5. Show a persistent receipt with separate cash, credit and accounting states. Link to source invoice, payment, credit notes, applications and review actions. Keep pending results visible across reloads.

Enforce authenticated staff, current tenant, client and invoice access, the existing `alga-pay` gate, and action-specific permissions on the server. Use `algapay:refund` for cash including its inseparable offset and repayment, `credit:create` for spendable credit and both for splits. Require both for cash-to-credit conversion. Keep existing manual apply and remote accounting permissions. Restrict retry to the applicable right and original authorized scope. Recheck rights, version and ownership at commit. Internal workers may settle accepted work after rights change. Portal users have no write path.

## 3. Amounts and eligibility

Use integer minor units throughout, with currency precision at display and provider boundaries. One intent has one settlement, invoice allocation, currency, profile, mode, reason, and exact gross. Cash plus future credit must equal gross. Both parts of a split are positive. A repayment has cash only and zero price reduction.

- Read the original finalized line snapshots including service, quantities, discounts, taxable base, tax components, account codes and dimensions. Prorate discounts and taxes against the remaining original amounts. Allocate rounding by largest remainder with a stable line identity tie-break and give the last valid correction the residual. Partition the same component totals between legs so their exports sum exactly. Preserve inclusive and exclusive tax semantics. Use original tax details even if today's rates differ.
- Allocate custom amounts back to remaining eligible bases for limits. Use a configured adjustment item and validated revenue and tax mapping, or require staff to resolve the components before confirmation. Never assume an ambiguous mixed-rate adjustment is tax-free. Repayment changes no price or tax.
- Require a settled eligible allocation. Exclude draft, cancelled, void, prepayment and credit-note sources. Reject pending ACH, unsupported methods for cash, conflicting currency, disputed or ambiguous sources and unverified payment ownership. For cash, recheck usable connection, current writer generation, refunds capability, grant and processor limits. Credit issuance makes no processor call. Hold any source with unresolved external corrections for review.
- Under lock, cap total compensation by remaining settled value of the selected allocation and payment, and by the invoice's remaining eligible original value across all payments. Cap each line by its remaining quantity and amount. Deduct successful reversals, issued future credits even after use, and live reservations, including legacy in-flight commands. Count a linked cash reversal and its immediate offset as one compensation. Use distinct identities to de-duplicate events and reservations. Repayment consumes the original payment's refundable capacity but leaves sale lines intact. A replacement settlement can support a later valid adjustment.
- Requote under lock. Reject stale, zero, negative, over-precision, over-limit or inconsistent requests without partial writes. If another reversal arrives later and invalidates the cap, record the actual external fact once, stop new operations and route the conflict to finance. Never claw back used credit automatically.

## 4. Persistent model and command contract

Proposed logical records are below. Reuse existing tables where they meet the constraints. Do not create a second spendable credit ledger.

| Record | Required data and constraints |
|---|---|
| Adjustment | Tenant, ID, immutable source invoice/payment/allocation references, client, profile, currency, mode, reason, actor, dates, gross and component amounts, quote version, submission key and canonical payload fingerprint. Unique tenant and submission key. |
| Component | Source line, quantity, discounted base, tax components, gross, dimensions and per-leg allocation. Preserve prior versions for audit. |
| Fulfillment leg and attempts | Kind, reserved amount, state, attempt identity, command and remote IDs, outcome evidence, replacement link, timestamps and safe failure reason. Unique tenant-scoped economic effect per leg. Retain failed attempts. |
| Financial links | Reversal, consumed adjustment, credit-note invoice, issuance, tracking and application IDs. Store immutable credit origin and profile through every restoration. Enforce one posting per source effect. |
| Delivery and reconciliation | Reuse durable queues and mapping tables. Track destination organization, operation, prerequisite IDs, provider references, status, last error, retry history and resolution evidence independently per effect. |

Use additive migrations compatible with existing records. Include tenant in unique keys, joins and foreign keys and colocate distributed tables with the billing tenant. Index lookups by source, remote identity and outstanding state. Prevent generic edit, void, transfer and delete paths from breaking links or releasing a consumed offset.

**Server operations** at the existing billing boundary should provide eligible sources and quote, submit with stable request key and quote revision, read detail and history, retry a failed leg, convert failed cash, release repayment for collection, and reconcile accounting. Accept source IDs and user selections only. Resolve tenant, money limits, policy and identity server-side. A repeated key with identical content returns the original result. Changed content conflicts. Return typed, localized errors and refresh stale quotes. Route legacy actions through the same limits and make ambiguous old submissions refresh before using new semantics.

Lock records in a documented consistent order compatible with existing invoice, delegation and credit locks. Commit intent, reservations, immutable components and required work items together. Dispatch after commit. Never hold database locks during remote calls. Workers use scoped leases and replayable effect keys. Transaction rollback must leave no orphan command, credit, notification or accounting operation.

## 5. Fulfillment and recovery

Track cash and credit independently. Suggested leg states are reserved, processing, unknown, succeeded, failed and replaced. Derive the customer outcome from fulfilled value and unresolved legs. Display pending, partially complete, complete, or failed with action required. An accounting exception never changes those outcomes.

| Evidence | Required transition and financial effect |
|---|---|
| Accepted or HTTP acknowledgment | Keep cash reserved. Record the existing durable refund command for the original payment method. No ledger reversal or customer success yet. |
| Authoritative refund success or equivalent snapshot | Match tenant, connection, request, payment, allocation, amount, currency and remote reversal. Post once through the same path for events and recovery. |
| Confirmed cash failure | No reversal or offset. Preserve successful credit and reserve failed entitlement for resolution. Allow a deliberate retry or eligible conversion. |
| Timeout, unknown result, missing event or conflicting evidence | Reconcile through original identifiers and snapshots. Repeat transport only under the same safe identity. Block a fresh attempt, release or conversion until definitive evidence. |
| Future credit succeeds | Create one invoice-backed credit note, issuance and tracking balance atomically. Mark the leg fulfilled independently of cash. |
| Future credit fails | Roll back incomplete issuance. Leave successful cash and its offset intact. Retry only credit. |
| Staff retries | Atomically claim just a definitively failed leg, recheck limits excluding its own reservation and record the new attempt under the same entitlement. Never resubmit a completed leg. |
| Staff converts failed cash | Only for a confirmed failed ordinary refund or split. Lock against retries, replace exactly that reservation with a linked non-expiring credit leg, and preserve earlier success. No conversion for repayment. |

**Recovery default proposed for v1.** If staff abandon an unfulfilled amount, require a documented finance resolution and conclusive evidence of no effect before releasing that amount. Retain all completed value and history. A late success inconsistent with final evidence opens reconciliation, preserves the actual monetary fact and prevents further automatic compensation. Do not hide external money movement.

**Posting.** Keep the original finalized invoice, payment and allocation. On ordinary refund success insert the existing linked negative payment and reversal transaction and an exactly equal price correction applied to that invoice within one transaction. Use a dedicated, already-consumed allocation. Never pass that amount through ordinary FIFO selection or expose it as available credit. Persist the linkage, accounting intent, status, delegation change and notice intent atomically. A failure to persist the pair after external success requires local replay of evidence, never another payout.

Compute due using original gross less applied credits (including the consumed offset once) less net recorded payments. A future credit is outside that formula until used. For repayments post the reversal alone. Keep refund state visible even when due is zero and net payments are zero. Preserve lifecycle status and prevent a misleading unpaid badge on a fully adjusted invoice. Derive cash totals from successful money movement only.

**External reversals.** Preserve existing return, lost dispute and payment failure handling. Apply ordinary legacy reversal behavior to pre-existing commands without new intent. An unmatched external refund is a recorded reversal with a review item and collection hold until finance classifies it. Never assume a price reduction or issue new spendable credit from an uncorrelated event. Ensure an event arriving before its command acknowledgment can still match by durable identity. Reconcile out-of-order events and snapshots against the same records.

## 6. Future credits and collection safety

**Credit creation.** Reuse the numbered credit-note and existing credit tracking path exactly once per successful future leg. A conversion can create a second linked credit note for just the failed amount. The original payment stays applied. Do not grant again through a separate generic credit action. Keep source, effective date, amount, used amount and remaining amount discoverable from both the original invoice and every consuming invoice.

**Profile and permanence.** Use the original invoice's billing profile and currency even if the client's default changes. Exclude every sibling profile and currency in balance, preview, manual, automatic, transfer and API paths. For legacy data, the proposed rule allows only an unambiguous historical profile. Otherwise block issuance for staff review. Suspend use on an archived profile without forfeiting the balance. Never let a missing profile act as a wildcard. Preserve existing semantics for unrelated legacy credits.

Every refund-derived balance has permanent non-expiring provenance. Enforce it on the document, transaction and tracking row. Ignore tenant and client expiry defaults. Reject manual expiry, expiration-date edits and transfers. Exclude from expiry jobs and reminders. Keep the same origin through splits, conversion, partial use, unapplied amounts, void and restoration. Preserve normal behavior for unrelated credits.

**Use.** Apply automatically on subsequent eligible standard invoice finalization according to the existing tenant default (on when unset), client override, service eligibility and configured ordering among other credits. With auto-apply off, only authorized staff can apply manually. Limit use to unpaid eligible headroom after existing payments and applications. Lock and record each allocation, release the matching residual on valid void or unapplication once, and synchronize the reversal of any remote allocation. Never restore a cash offset to the available pool. No automatic retroactive sweep of older invoices.

**Collection.** Resolve automatic drawdown before publishing a collectible amount. Either perform it inside finalization with compatible lock ordering or durably defer publication until drawdown is resolved. A failed automatic lookup or application must block premature collection and be recoverable. Update delegated amount and version after manual credits, voids and adjustments. Invalidate stale links and reject stale payment attempts server-side. Recheck before autopay, reminders and hosted checkout. Zero due suppresses all payment prompts and charges. A fully credited invoice is settled even with zero cash. Keep genuinely unpaid portions collectible at the correct amount.

**Repayment default proposed for v1.** Show the restored amount immediately after confirmation. Hold automatic debit, reminders and stale links until staff explicitly release the payment request. Use a fresh amount and link and require a deliberate new payment. Do not silently charge the refunded method again or apply future credit automatically to this reopened amount. An in-flight competing payment or remote state mismatch requires reconciliation before new collection.

## 7. Accounting delivery and reconciliation

Produce economic effects from confirmed local postings. Preserve original sale and payment history and separate processing fees. No accounting integration may submit a second processor refund. One ordinary cash return reduces sale and tax by its allocated components exactly once and records one cash outflow. Future credit reduces sale and tax once when issued and leaves a customer credit. Application consumes that credit against another receivable without another sale reduction. Repayment restores receivables with no income or tax correction.

| Effect | QuickBooks Online candidate | Xero candidate |
|---|---|---|
| Ordinary cash portion | Record an external-payment RefundReceipt for that portion only, using the mapped clearing account and item breakdown. Suppress a second CreditMemo for that value. | Issue an authorised receivable credit note for that portion. Record the refund payment against the note and prove no residual remains. |
| Spendable portion | Issue a linked CreditMemo only for the future amount. Apply it through the supported credit allocation flow when used. | Issue a separate linked receivable credit note and allocate only actual drawdowns to later invoices. |
| Repayment | Validate a linked payment correction that restores the original receivable without changing revenue. | Validate the equivalent payment correction and check the outstanding amount. |
| Unsupported or mismatched case | Block the affected export, explain the mismatch and present manual reconciliation. | Apply the same rule, including unsupported payment or allocation capabilities. |

These are proposed mappings pending sandbox and accounting review. The provider references are [Intuit's customer refund guidance](https://quickbooks.intuit.com/learn-support/en-us/help-article/customer-refunds-credits/refund-customer-item-service-quickbooks-online/L6aVbzEVi_US_en_US), [Xero credit notes](https://developer.xero.com/documentation/api/accounting/creditnotes) and [Xero payments](https://developer.xero.com/documentation/api/accounting/payments/). Validate tax-inclusive and mixed rates, source account and clearing mappings, closed periods, currency, automatic credit application settings and payment capabilities in the target organization. Never simulate repayment with a revenue credit or silently alter a closed period. Treat incompatible provider auto-allocation as a reconciliation issue before another application.

1. In connected EE, persist each operation or a durable pending prerequisite with the local effect. Bind it to tenant, provider, organization, source identity, leg and effect. CE and unconnected accounts retain complete local records and show accounting as not configured. Never redirect queued work across organizations.
2. For previously synced invoices, reuse invoice, payment and customer mappings. For unsynced invoices, ensure the original invoice and applicable payment are present before dependent corrections. Distinguish a delayed export from a pre-integration or deliberately excluded invoice. Resolve missing references explicitly without blindly exporting old sales. Preserve original values when exporting after a refund.
3. Require the mapped note and destination invoice before application, and the mapped cash note before Xero refund recording. Suppress generic export or inbound echo for already represented effects. Validate provider identity and references on inbound updates. Unmatched or edited records require review.
4. Keep durable remote IDs and attempt outcomes per step. After a timeout, find an existing record using the stable reference before another write. Retry only the outstanding operation, including after partial remote success. Lock retries against concurrent repair. Never replay a refund command, credit grant or allocation to fix sync.
5. Compare source amounts, provider cash movement, tax, revenue, customer credit and open receivable after export and later use. Expose queued, blocked, syncing, synced, review and manually reconciled states with links, differences, owner action and resolution evidence. Require an authorized operator, reason and verified provider reference to close an exception. Reopen on divergence.

For the $100 plus $50 split, both accounting systems must show $400 net cash before fees, $150 total gross price reduction including its tax, $0 original receivable and exactly $50 customer credit. After the next $500 invoice uses it, that invoice has $450 due and customer credit is zero. A provider mismatch must never show as synced.

## 8. Visibility and communication

**Staff.** In Collections, invoice detail and the review queue, distinguish gross payments, refunded cash, price adjustments, available and used credit, remaining due and accounting status. Support filters for pending, partially complete, failed and reconciliation needed. Provide links to the underlying records, actor, reason, timestamps, available recovery action and its financial effect. Show processing fees separately. Make split outcomes readable without summing activity rows.

**Client.** Expose a read-only itemized invoice history, credit-note details and available balance by authorized billing profile and currency. Show how much went back to the masked method, what remains available, where credit was applied, and whether repayment is due. Explain automatic use on eligible invoices or manual application by the MSP according to effective policy. Show that refund credit never expires. Do not promise a particular invoice when policy, competing credits or service restrictions can defer use. Separate unrelated expiring credits. Enforce access before queries, totals, pagination, document links and notifications.

**Notices.** Automatically notify authorized billing contacts after committed changes. Consolidate simultaneous changes and deduplicate by adjustment, recipient and material state. Explain pending versus returned funds, separately successful credit, any failed portion, subsequent retry outcome or conversion, credit used or restored, and any repayment request. Include currency, relevant dates, source and destination references, safe links and current balance. Do not expose private reasons, raw provider errors, credentials or bank details. Suppress redundant generic credit and refund notices. Retry notification delivery independently. Localize staff and client text, format currencies correctly, and make confirmation and status updates keyboard and screen-reader accessible.

## 9. Sequencing, rollout and acceptance

The following boundaries guide breakdown. XO should propose independently releasable slices for review. Keep incomplete entry points inaccessible. No private AlgaPay service change is assumed.

| Order | Candidate boundary | Requires | Exit evidence |
|---|---|---|---|
| A | Additive records and tenant constraints | Existing billing schema | Migrated DB accepts legacy rows, rejects duplicate effects |
| B | Quote, caps, component math, permissions and reservations | A | Stale and simultaneous requests cannot exceed headroom |
| C | Permanent profile-scoped credit issuance and drawdown | A | Partial use and restoration preserve origin and eligibility |
| D | Cash posting, independent recovery and conversion | B, C | Event, snapshot and retry converge to the same ledger |
| E | Delegation, checkout, autopay and repayment holds | C, D | No stale gross collection or accidental repayment |
| F | Accounting dependencies and reconciliation records | C, D | Queued effects survive missing prerequisites and replay |
| G | QuickBooks Online and Xero implementations, separable by adapter | F | Each shows exact balances or a visible exception |
| H | Staff and client read models, review actions and notices | D, E, F | Access, statuses and notices agree across surfaces |
| I | Enable the complete staff flow and certify both editions | E, G, H | Worked cases pass end to end in a sandbox |

**Compatibility and rollout.** Use the existing `alga-pay` gate for admission. Preserve generic billing and existing credits outside this workflow. Keep new writes unreachable until end-to-end paths are safe for tenants already using the gate. Ship additive structures before writers. Keep prior refund commands linked to historical semantics. No bulk changes to previously reopened invoices, expirations or provider documents. Reconcile ambiguous historical cases explicitly. Test mixed-version deploys. Roll back by disabling new entry while continuing accepted commands, event consumption, reconciliation, permanent credit protections and read access. Avoid a destructive down migration once obligations exist.

**Review decisions before enabling affected paths.** The proposed defaults are to block unresolved legacy profiles, require explicit staff release for repayment and use documented finance resolution to release abandoned failed reservations. Verify exact remote payment corrections and accounting periods with finance and sandbox evidence. Confirm AlgaPay's stable correlation fields and support for method-specific refunds and stale checkout cancellation. If a required guarantee is unavailable, disable the affected operation with a clear reason and identify the contract dependency. Never claim successful reconciliation from an acknowledgment alone.

**Definition of done**

- Execute the worked cases with real migrated database queries and deterministic provider fixtures. Compare invoice balances, actual cash, credit tracking, allocations, delegation, portal, notices and external documents. Include one supported ACH case and an unsettled refusal.
- Demonstrate simultaneous submits, failed commits, delayed success, duplicated events, snapshot repair, retry versus conversion, credit application versus checkout, and organization changes without duplicated value or disclosure.
- Demonstrate expiry jobs, policy changes, manual edits and voids cannot expire or misdirect refund credit. Prove unrelated credits remain unchanged.
- Exercise QuickBooks Online and Xero independently in non-production environments. Retain redacted before and after document totals and mapping evidence. Unsupported combinations must show a specific manual resolution path and remain visibly unsynced until resolved.
- Run the existing AlgaPay money posting, operations, delegation, finalization, credit and accounting regressions. Verify CE without accounting and EE with each connector. Include a gated-off and legacy recovery case. Use no live payments.
- Deliver updated staff and support guidance covering each choice, recovery, manual reconciliation and client wording. Keep the feature and test checklists tied to verified implementation evidence.
