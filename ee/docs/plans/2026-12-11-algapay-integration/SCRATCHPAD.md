# AlgaPay integration decisions · 2026-12-11

The PSA is the only invoice author at launch. Keep the complete service implementation outside this repository including EE. Planning material here describes client behavior and the shared protocol only. The companion service plan stays private. No second XO card or automatic execution requested.

## Places to inspect on the working branch
- packages/billing/src/actions/invoiceEmailLinkContext.ts and lib/payments/invoicePaymentUrls.ts currently resolve a durable link against the portal origin. A hosted link must work with no public PSA origin.
- packages/billing/src/actions/invoiceJobActions.ts and server/src/lib/jobs/handlers/invoiceEmailHandler.ts cover interactive and queued sends. Both must respect one delivery decision. Preserve resolved recipients, localized content, selected senders, invoice template assignment and document publication semantics.
- packages/billing/src/actions/paymentActions.ts and services/autopayBridge.ts load EE behavior. Keep existing direct Stripe under EE. Add the shared integration independently of those build gates.
- ee/server/src/lib/payments/AutopayService.ts checks the current amount before charging. Preserve that guarantee even with remote scheduling. Keep the owner pinned through rollback.
- packages/billing/src/services/accountingSync/paymentApplier.ts and recordExternalPayment are relevant for credits, receipts, reversals and accounting echo. Audit manual, API, bulk and worker changes too.
- Verify against current main before work. Use behavior against real migrated PostgreSQL and a deterministic simulated service with a controllable clock. See tests.json.

## Handoff
Use feature and test IDs for breakdown. Publish the versioned consumer contract and fixtures first. Exercise Essentials and Pro without payment credentials. Pin the same contract version for the private sandbox journey before pilot.
