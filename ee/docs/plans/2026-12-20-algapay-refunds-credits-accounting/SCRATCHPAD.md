# Implementation notes

Prepared 2026-12-20 from Alga PSA revision `64eb053868c8`. The scope is the PSA side of the existing AlgaPay integration. Plan only. No money moved and no implementation or provider certification has been performed.

## Decisions

- An MSP decides how to compensate the client. The ordinary cash refund reduces the charge. A separate repayment action deliberately restores a receivable.
- A split has two separately recoverable outcomes. Never reissue the successful part or turn an uncertain cash outcome into credit.
- Refund-derived credit remains available indefinitely for the original billing profile and currency. Use existing automatic and manual drawdown policies. Client access is read-only.
- Preserve the original sale and payment. Represent corrections as linked records. Keep accounting delivery independent of processor and credit fulfillment.

## Code map and implementation cautions

Paths are relative to the repository. Recheck these anchors against the implementation branch.

- `packages/billing/src/actions/algapayOperationsActions.ts` has `refundAlgaPayPaymentAction`, its permission, dispute, capability and pending-command checks. Extend the guard to shared compensation headroom. An accepted command can still await financial ingestion. Reuse `packages/billing/src/services/algapay/refundHandlers.ts` and the existing request/command outbox. Inspect `ee/docs/plans/2026-12-11-algapay-integration/CONTRACT.md` before assuming a provider field.
- In `packages/billing/src/services/algapay/moneyPostingHandlers.ts`, trace settlement, `applyReversalCorrection`, refund success and failure, dispute loss, payment returns and snapshot reconciliation. The shared reversal path invokes `reverseExternalPayment`, recomputes delegation and publishes a refunded event. Match intent before adding the offset and before balance-dependent work runs. The settlement payment push does not cover refund accounting.
- `packages/billing/src/lib/balanceDue.ts` computes gross less credits and net payments. Its zero-net status can fall back to sent. Cover zero collectible with zero net payment without changing unrelated invoice lifecycle behavior.
- In `packages/billing/src/actions/invoiceModification.ts`, negative finalized invoices become numbered credit notes. Reuse the issuance core and avoid double-granting. Finalization records AlgaPay intent in the transaction before best-effort credit auto-apply after commit. Inspect `services/algapay/delegationMutationGuard.ts` and `invoicePublishService.ts` under the billing package before changing ordering. Force the worker race in a test.
- `packages/billing/src/actions/creditActions.ts` contains grant, manual apply, expiry and transfer paths. `applyCreditToInvoiceInternal` handles locks, eligibility, allocations and existing null-profile compatibility. Generic grants lack the source invoice linkage needed for invoice-backed export. Avoid origin loss through generic restoration.
- `shared/billingClients/billingSettings.ts` resolves auto-apply, ordering and service policy. Check `packages/billing/src/lib/creditExpirationDate.ts`, `packages/jobs/src/lib/handlers/expiredCreditsHandler.ts` and `expiringCreditsNotificationHandler.ts`. A nullable expiry alone does not protect against later staff edits.
- `packages/billing/src/services/accountingSync/` contains `recordExternalPayment.ts`, `syncProducers.ts`, `paymentPushApplier.ts`, `creditApplicationApplier.ts` and `accountingSyncCycleService.ts`. The current payment producer can skip unmapped invoices. Existing operations include `record_payment`, `export_credit_memo` and `apply_credit`. QBO RefundReceipt observations are counted. Add explicit reconciliation. Inspect capabilities in `packages/billing/src/adapters/accounting/quickBooksOnlineAdapter.ts` and `xeroAdapter.ts`. API support does not prove an adapter, organization or region supports an operation.
- In `packages/billing/src/components/billing-dashboard/`, start with `payments/AlgaPayRefundDialog.tsx`, `payments/AlgaPayCollectionsPanel.tsx`, `payments/AlgaPayReviewQueuePanel.tsx` and `invoicing/AlgaPayInvoiceTimelinePanel.tsx`. Pair with the AlgaPay operations read model. Check `packages/client-portal/src/actions/client-portal-actions/client-billing.ts` and `packages/client-portal/src/components/billing/CreditsSummaryCard.tsx` for client-wide aggregation and unconditional automatic-use wording.

## Verification entry points

- Extend the suites in `server/src/test/integration/` for algapayMoneyPosting, algapayStaffOperations, algapayInvoiceFinalization, algapayDelegationConsistency, algapayAutomaticConfirmation, algapaySyncEngine and algapayTwoEditionSandboxCertification. Use `packages/emulators/algapay` for deterministic financial outcomes. Cover expiry with `server/src/test/infrastructure/billing/credits/`.
- Pair provider fixtures with migrated DB tests in `packages/billing/src/services/accountingSync/`. Use provider test organizations before enabling automatic writes. Keep the mapping references in PRD section 7 current. Record amount, tax, balance, mapping count and retry convergence for each scenario. Keep evidence synthetic or redacted.
- Update `docs/operations/algapay-operator-runbook.md` for new outcomes and recovery. Verify the feature gate in `packages/billing/src/services/algapay/connectionConfig.ts`.
- Validate this folder with `python3 ~/.codex/skills/alga-plan/scripts/validate_plan.py ee/docs/plans/2026-12-20-algapay-refunds-credits-accounting`. Feature IDs are the breakdown units. Test IDs refer to planned evidence. All implementation flags start false.

## S1 ledger persistence

The migration uses the existing AlgaPay settlement and allocation identities, local invoice payment, invoice and invoice charge. The adjustment, component and component allocation tables hold the accepted snapshots and reject updates. Fulfillment state and attempt evidence can change independently. A replacement leg stays on the same adjustment. A retry gets a new attempt on the same leg.

Build the posting key from an economic source identity that stays stable across events and retries. The database key includes the tenant, leg, effect kind and source identity. The attempt identifies the evidence behind the posting. Each leg can record one cash reversal, consumed offset or issuance of each applicable kind. Later applications use their own allocation identities, and multiple credit origins can contribute to one application transaction.

A refund credit origin uses the credit leg ID and the original billing profile. Store that pair on the credit note, transaction and tracking row through the nullable origin column and the existing billing profile column. The provenance row requires a credit leg with the same tenant and profile. Spendable amounts live in the existing credit tracking table. Whole-tenant deletion clears the nullable provenance links before deleting the ledger.

Citus keeps `credit_allocations` coordinator-local. Every posting that applies or consumes credit links to its tenant-scoped transaction. PostgreSQL also checks that the allocation row belongs to that transaction. When a writer links a credit allocation on Citus, resolve the row by tenant and application transaction.

Run T001 on Seattle with the PostgreSQL workspace credentials:

```sh
TEST_DB_PORT=5432 REQUIRE_DB=1 npx vitest run --root server \
  src/test/integration/algapayAdjustmentLedgerMigration.integration.test.ts
```

The test creates a disposable database and runs the billing migrations before inserting legacy fixtures. It applies the ledger migration, checks the $100 cash and $50 credit split and its posting keys, then rolls back the ledger migration and compares the legacy rows again. For Citus, use `TEST_DB_BACKEND=citus` and point `TEST_MIGRATIONS_DIR` at the combined CE and EE migration directory as in the Citus smoke workflow.

## S16 refund reconciliation

A durable identifier shared with a persisted refund command, attempt, or
settlement can place that settlement on hold. Only independently verified refund
evidence can authorize a posting. Ambiguous observations record the affected
settlements and leave the reversal unassigned.

Keep failure and success envelopes independent during acknowledgment replay.
Finance reviews record contradictory observations even if routing is incomplete.
A complete failure snapshot can resolve the review only when its watermark
covers the conflicting evidence. Older event-backed reviews recover the sequence
from the scoped inbox when it is available.

## S23 QuickBooks Online adjustment provider

`packages/billing/src/adapters/accounting/qboAdjustmentAccounting.ts` implements `adjustmentAccounting` for QBO. F076 and F077 are proven through the S22 engine on migrated PostgreSQL with `qboSimulator`. F075 and T026 stay false: no QBO sandbox credentials or connected company were available, so no run against Intuit has happened.

- Cash is a RefundReceipt from `depositAccountRef`, else the original Payment's account. Spendable value is an unapplied CreditMemo. A draw is a zero-total Payment. Its reversal voids that Payment and is recorded as `void:<paymentId>`, so the Payment keeps one owner and stays readable.
- A void made by a person stays in review until the local draw is also reversed. It then counts as the restoration, because the books already hold that state.
- Lookups query by `CustomerRef` and match `[alga-ref:<reference>]` in `PrivateNote`.
- Voiding an invoice that drew refund credit: the queued `void_invoice` stays pending until every draw that reached QuickBooks has been restored there. A voided invoice mapping still identifies the invoice for those draws. A draw that was returned before anything was written books nothing.
- "Void in AlgaPSA only" is refused while a draw on the invoice is, or may be, in QuickBooks or Xero and has no saved restoration there (`hasCreditDrawInAccounting`, which shares its walk over the draws with the sync void hold). It runs under the invoice row lock, and a failed check aborts the void. Draws that never reached a provider do not block. The normal void and the external void applier are unaffected.
- The worker locks the drawing invoice before it records intent to apply a draw, so a void in flight either commits first and stops the write, or waits and then sees the intent.
- A voided invoice still identifies itself to a draw that is, or may be, recorded against it (`drawReachedProvider`).
- Repayment correction is delivered by S24, below.
- QBO cannot condition a Payment on memo or invoice SyncTokens. The provider re-reads both immediately before writing, uses `requestid` and relies on read-back. The window between the read and the write remains.
- Inbound polling decides whether a self-applied zero-total Payment spends an AlgaPay credit from local records (the memo's marker in the change set, else the tenant and realm `algapay_adjustment_effect` mapping). It reads the CreditMemo from QuickBooks only while a spendable-credit operation for that realm has no mapping.

Confirm in a sandbox before setting F075 or T026:

- voiding a zero-total credit application releases both balances and prefixes `Voided`
- voiding an invoice that still has a linked zero-total credit application Payment (a person can do this in QuickBooks): whether QuickBooks refuses, unlinks the Payment or leaves it applied; whether the CreditMemo reopens; whether the Payment can still be voided afterwards. The simulator assumes the link stays, the Payment can be voided, the memo reopens and the voided invoice keeps a zero balance. If QuickBooks unlinks without voiding, the restoration lookup reports a conflict and the operation stays in review
- RefundReceipt, CreditMemo and Payment queries filter by `CustomerRef` and return voided payments
- a supplied `TxnTaxDetail.TotalTax` is kept on RefundReceipt and CreditMemo, with and without Automated Sales Tax
- the chosen clearing account types are accepted on a RefundReceipt
- `requestid` replay behavior, including after a rejected request
- with `AutoApplyCredit` on, whether creating the CreditMemo applies it to an open invoice

## S24 QuickBooks Online repayment correction

F078 and T027 stay false: no QBO sandbox credentials or connected company were available. Everything below is proven only against `qboSimulator` through the S22 engine.

**Representation.** One JournalEntry dated on the refund date (debit Accounts Receivable for the customer, credit the clearing account), then a SyncToken-conditional full update of the original Payment that moves the repaid amount from the invoice line to a `JournalEntry` line. The payment total, the invoice's lines, total and tax are unchanged; no CreditMemo, RefundReceipt or income account is used. JournalEntry was chosen over an Expense because it accepts both allowed clearing account types and states the receivable line and its customer directly. Intuit's documentation lists `JournalEntry` as a Payment `LinkedTxn` type.

- Both writes are one `correction` step, recorded as the JournalEntry. An entry without its relink reads as absent, so the next write finds it (by `[alga-ref:…]` in `PrivateNote`) and only relinks. JournalEntry has no `CustomerRef` filter: entries are queried from 31 days before the refund date, plus those the payment links.
- The entry uses a deterministic `requestid`; the relink's SyncToken stops an overlapping worker.
- A repeated `requestid` replays the original response, so a created entry is read back before the relink. If it is gone, nothing is relinked and no replacement is created. A failed read leaves the step for a later cycle.
- Verified corrections (marker of a repayment operation for this payment, the two-line shape, the confirmed amount) count toward `sourcePaymentMinor`, and let the payment importer absorb AlgaPay's own relink. Any other edit is imported as before, which for a linked payment raises `linked_adjustment_payment`.
- Repayments queued together on one invoice can sit in review until the last one is delivered, then converge.
- JournalEntry is not in the change-data-capture list. Edits to the entry are found by re-verification each cycle.

**Refusals** (blocked before the first write): `missing_clearing_account`, `invalid_clearing_account`, `missing_receivable_account`, `ambiguous_receivable_account`, `original_invoice_not_found`, `original_invoice_voided`, `original_invoice_customer_mismatch`, `original_payment_not_found`, `original_payment_voided`, `original_payment_customer_mismatch`, `original_payment_insufficient_application`, `unsupported_payment_allocation` (one payment line with several links), `currency_mismatch`, `unsupported_multicurrency` (any non-home currency), `closed_accounting_period` (refund date or original payment date), `missing_refund_date`, `missing_original_customer_mapping`, `missing_accounting_components`, and `accounting_prerequisite_unavailable` when QuickBooks cannot be read.

**Manual procedure** (finance, from a blocked or review state):

1. Take the `effectId`, operation ID and revision from the review task.
2. In QuickBooks, reopening or overriding a closed period only under finance's own policy, enter a JournalEntry with exactly two lines: debit Accounts Receivable naming the customer, and credit the Bank or Other Current Asset clearing account, both for the repaid amount. Put `[alga-ref:<effectId>]` in the memo.
3. Apply the original payment to that entry for the same amount, reducing what it applies to the original invoice by that amount.
4. Close through `manuallyReconcileAlgaPayAccountingAction` with the JournalEntry ID as the reference. A later cycle also recognizes a correctly entered correction by itself.

An entry that is missing, unapplied, of another amount or shape, or without the marker is rejected. Deleting or unapplying it later reopens the item.

A refusal or a rejected relink can leave an automatically written JournalEntry unapplied. The customer's receivable and the clearing account already show it. The review reason after a rejected relink is `accounting_lookup_absent`, and each cycle retries the relink. Finance has two choices:

- **Apply the payment to that entry** (step 3). The next cycle finishes the item as `synced`.
- **Delete the entry.** This removes its effect from the books, but AlgaPay does not then succeed on a retry: the item stays in review and no replacement is written. Finance must enter the correction by hand with the procedure above. A hand-entered entry left unapplied is relinked by the next cycle if QuickBooks allows it.

Confirm in a sandbox before setting F078 or T027:

- a Payment accepts `LinkedTxn` type `JournalEntry` without `TxnLineId`, in a full update of an existing payment, and reopens the invoice by that amount
- the update keeps the other lines and fields, including deposited payments and payments made through QuickBooks Payments
- whether the relink is refused, or needs the closing password, when the payment is in a closed period; that `AccountingInfoPrefs.BookCloseDate` is returned at the minor version in use
- JournalEntry accepts the clearing account types, needs no tax fields on non-US companies, and `TxnDate` is queryable
- deleting or voiding an applied JournalEntry releases the payment
- `ARAccountRef` on Payment reads, and `requestid` replay on JournalEntry
- what `requestid` replay returns after the created entry has been deleted, and how long Intuit keeps a `requestid`: if a repeated create writes a new entry instead of replaying, a deleted entry would be written again
- reading a deleted JournalEntry answers fault 610 (`QboClientService.read` returns null)
- whether `AutoApplyCredit` moves any credit when the invoice reopens
