# AlgaPay in AlgaPSA · Essentials and Pro

2026-12-11 · Integration plan for XO breakdown · See CONTRACT.md for proposed v1 semantics.

## Problem and outcome
An MSP should be able to finalize an invoice and collect the balance online without configuring processor keys, a public appliance URL or inbound callbacks. Keep everyday work inside PSA. AlgaPay handles post-invoice collection and offers an independent merchant console for continuity. At launch PSA is the sole invoice author. It owns clients, contracts, line items, taxes, credits, balances, PDF rendering, accounts receivable and accounting sync. AlgaPay owns collection attempts and their financial outcomes.

Scope this card to the PSA repository. Include the common Essentials and Pro integration, UI, local persistence, outbound synchronization, contract fixtures, tests and operator documentation. Keep service code, merchant pricing logic, processor integration for AlgaPay, service deployment and private data out of this repository including EE. Existing Pro direct Stripe and accounting features stay under EE. No forced migration, automatic enrollment, retroactive invoice publication or requirement to use online payments.

## Journeys

### Connect and manage
In Billing → Payments an authorized billing administrator reviews terms, data sharing and available methods, starts hosted onboarding, and resumes interrupted verification. Show pending requirements, ready, restricted, offline, and disconnected states with the last successful sync and recovery action. Support merchant relationships independent of licenses and installation lifetime. Start with one default merchant in the UI. Pin the connection, merchant and provider on delegation. Switching a default affects future obligations only. On replacement or upgrade reconcile existing references before allowing a new writer. Expose a link to the independent console with its own access checks.

### Finalize and send
Evaluate the MSP, client, billing profile and invoice preferences in that order. Respect existing check and offline bank transfer selections. Online ACH debit is distinct. For an eligible positive finalized invoice, atomically record one delegation intent with the business change. No remote call within the invoice transaction. Never publish draft, void, paid or credit-note balances. Default to the minimum summary, separately explain contact and description sharing and require opt-in for PDFs. A stable hosted link works without portal access. If provisioning lags, show pending and retry without losing the invoice or substituting a second checkout. Keep nonpayment delivery available by explicit choice.

Automatic delivery prefers a configured local sender. If absent, use authorized AlgaPay delivery where required content may be shared. Also offer explicit local and delegated choices. Resolve capabilities and consent before dispatch. Preserve existing billing recipients, locale, sender rules, branding, messages and required attachments. Surface incompatibilities such as prohibited PDF transfer. Record one owner per original, revision, reminder and receipt. Distinguish intentional resend from retry. Confirm status before fallback and never send a duplicate after an ambiguous timeout. Local send or delegated delivery acknowledgement drives publication and delivery history. Communicate successful delivery, bounce and any delay to AlgaPay so dunning does not precede the invoice.

### Collect and reconcile
Guest checkout, saved methods and profile-scoped autopay authorization run through hosted surfaces. Link them from the client portal with profile permissions. Show masked method, consent status, cap, schedule, next attempt and revoke action. Support due-date or finalization timing and advance notice. Above-limit invoices require payer approval. Preserve the current direct provider for existing mandates and outstanding attempts. Never run two schedulers for a request.

In Billing → Payments and on invoices show upcoming collections, processing, settled, failed, returned, disputed, refunded, fees and payout detail with readable references, localized amounts and timestamps. A pending ACH suppresses reminders and competing checkout. Apply gross allocations to receivables once, record fees separately, propagate existing workflow and permitted accounting events, and avoid echoes. Alert staff to conflicts, failed payments and stale sync. Restrict financial actions including refunds and withdrawal, audit initiator and reason, enforce client and tenant boundaries server-side. Support a manual review queue with resolution history.

## Reliability and local data
Use tenant-scoped connection mappings, per-invoice delegated state, revision and pinned ownership, command outbox, inbox deduplication and cursor, delivery records, attempt reservations and transaction mappings. Scope unique keys and joins to tenant and connection. Keep secrets outside business rows. Add shared migrations in the base tree and any Pro-only changes in EE. Use one integration path for hosted and appliance, with outbound HTTPS only. See CONTRACT.md for versioning, authority, acknowledgement and recovery rules.

Protect credit, edit, cancellation, manual payment, external accounting and bulk paths consistently. Queue incompatible changes pending revocation or updated collection authority. Show pending versus effective balance explicitly. Accept real outside settlements immediately, flag mismatches and reconcile before renewal. An offline appliance can miss an external payment while a guest still pays. Preserve both records for review without automatically refunding, writing off, or debiting again. Pause new automatic charges while disconnected. Expose age of oldest pending command, last cursor, authority expiry, stuck confirmations and reconciliation discrepancies without payer data.

## Delivery order and release
1. Agree v1 fixtures and failure semantics. Add local persistence, access checks and simulator.
2. Establish enrollment, health and outbound sync with replay and recovery.
3. Add invoice ownership, mutation safeguards, delivery and hosted checkout.
4. Land payment and reversal posting, profile controls, recovery UI, workflow and accounting integration.
5. Prove the two-edition sandbox journeys before enabling pilot merchants. Start opt-in. Stop new delegations on rollback, keep processing outcomes and reconciling existing obligations. Drain or withdraw requests before provider change. Never delete audit history.

## Definition of done
Both editions can activate, publish, collect and reconcile against the same contract. A private appliance can issue a working link, disconnect, recover and post one allocation after event replay. Wrong-scope actors, stale changes, duplicate collections and duplicate mail are rejected or surfaced safely. Existing direct Stripe, offline billing, localized delivery and unconnected installs keep working. Review tests.json with the slice proposal.

## Open before pilot
Confirm launch currencies, collection authority duration, event retention, customer messaging and PDF retention with service owners. Validate the proposed US/USD pilot using configured capabilities. Keep currency handling generic. Final merchant terms and any migration of existing saved methods require separate approval.
