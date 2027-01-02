# AlgaPay settlement quote writer audit

The [reader contract](adjustmentQuoteEvidence.ts) and [independent inventory tests](../../../tests/algapay/adjustmentQuoteEvidence.test.ts) cover the five S3 stores. The [PostgreSQL suite](../../../../../server/src/test/integration/algapayAdjustmentQuote.db.test.ts) exercises both directions of ownership and exact quote restoration. References below use function names and writer lines at `3b7dcf38`.

## Identity writers

[M](moneyPostingHandlers.ts) dispatches inbox events at 2728 and snapshots through `reconcileMoneyFromSnapshot` at 2690. Both use the same posting functions. Snapshot transactions enter at 2525 and reversals at 2583. [B](../accountingSync/recordExternalPayment.ts) persists payment and transaction metadata via `recordExternalPayment` (372, 393) and `reverseExternalPayment` (650, 664), including the spreads supplied by M. M's `recordBothDiscrepancies` (552) calls `recordReconciliationDiscrepancyInTx` (144), which stores `historyMetadata` on both insert and append. Resolution at 224 can append its own metadata.

Destinations in the table are **T** for `algapay_transaction_identities.metadata`, **P** for `invoice_payments.metadata`, **B** for `transactions.metadata` and **H** for `algapay_reconciliation_discrepancies.history[].metadata`. Each lookup runs within the tenant and connection. The contract's posting, payment and billing fields feed local claims and foreign searches. History uses the same SQL matcher. Only verified postings and command outcomes can pair money.

| Writer | Destination | Key | Meaning | Reader | Coverage |
| --- | --- | --- | --- | --- | --- |
| M applyPaymentProcessing 644, applyPaymentSucceeded 848/1008, applyPaymentFailed 1249 | T | `payment_id` | Provider payment | paymentIds on applied payment, quarantine proof separately | posting inventory, snapshot currency and processing first |
| M applyPaymentSucceeded 1013, applyReversalCorrection 1641 | T | `alga_payment_id` | Local positive or negative payment | localPaymentIds, allocation verification | posting inventory, applied posting claiming another local payment |
| M applyPaymentSucceeded 978–991, applyReversalCorrection 1608–1623 via B | P, B | `algapay_payment_id` | Provider settlement | paymentIds | payment and billing inventories, isolated billing |
| Same writers via B | P, B | `algapay_transaction_id` | Provider settlement or reversal | transactionIds | payment and billing inventories, exact posting pair |
| Same writers via B | P, B | `algapay_allocation_id` | Provider allocation | allocationIds | payment and billing inventories, partial billing |
| M applyReversalCorrection 1611/1624 via B | P, B | `algapay_original_transaction_id` | Original provider transaction | transactionIds | payment and billing inventories, return ownership |
| M applyReversalCorrection 1612/1625 via B, sourced by findOriginalAlgaPaymentIdInTx | P, B | `algapay_original_payment_id` | Local positive payment | localPaymentIds | verified postings before exclusion, negative payment owner |
| M applyReversalCorrection 1642 | T, also accepted on historical B | `original_alga_payment_id` | Local positive payment | localPaymentIds | verified postings before exclusion, partial billing reversal |
| M applyReversalCorrection 1640, applyDisputeOpened 2055, applyDisputeResolved 2289 | T | `payment_id` | Original provider payment | paymentIds | posting inventory, dispute and return ownership |
| M reconcileSnapshotReversal 2648 and refund.succeeded 2895 via applyReversalCorrection 1614/1628/1643 | T, P, B | `algapay_refund_id` | Provider refund, from snapshot reversal_id or event refund_id | refundIds, trimmed | posting, payment and billing inventories, padded refund aliases |
| M applyRefundFailed 1877–1878 | T | `refund_id`, `payment_id` | Provider refund and payment | refundIds only for discovery, payment checked once linked by transaction | failure inventory, limits applied refund failure metadata |
| M applyDisputeOpened 2054, applyDisputeResolved 2288 | T | `dispute_id` | Provider opening or win | disputeIds | posting inventory, verified opening and resolution |
| M applyDisputeResolved 2207 via applyReversalCorrection | T, P, B | `algapay_dispute_id` | Provider loss | disputeIds | dispute loss in both directions, billing loss |
| M applyPaymentSucceeded 910/1131 | H | `payment_id` | Provider payment | paymentIds | snapshot currency linked only by payment ID |
| M applyPaymentSucceeded 1132 | H | `alga_payment_id` | Local payment | localPaymentIds | local payment history for settlement and reversal |
| M applyReversalCorrection 1741 | H | `alga_reversal_payment_id` | Negative local payment | localPaymentIds | local payment history for reversal via alga_reversal_payment_id |
| M applyRefundFailed 1871 | H | `refund_id` | Provider refund | refundIds | snapshot conflict linked only by refund |
| M applyDisputeOpened 1957/1985/2102, applyDisputeResolved 2149/2179/2318/2367 | H | `dispute_id` | Provider dispute including outcome history | disputeIds | snapshot conflict linked only by dispute |
| M applyDisputeResolved 2318/2368 | H | `transaction_id` | Provider resolution transaction | Audit only in H. S3 reads the discrepancy transaction columns | history inventory, discrepancy transaction cases |
| M reconcileSnapshotReversal 2609 via applyReversalCorrection | T, P, B | `reversal_id` | Provider return reference | Return deduplication and billing consistency only | history and posting inventories, snapshot return |

[externalRefundHold.ts](externalRefundHold.ts) adds two values the quote reader does not match on. M writes `legacy_refund_command_id` to T `metadata` when an unacknowledged refund command provisionally claims a refund. M also writes review rows of kind `other` with dedupe key `external_refund:<transaction_id>`.

Historical aliases include `refund_id` on applied T and P and `algapay_refund_id` on failures. B's optional `reversed_payment_id` requires `reversedPaymentRowId`, which M never supplies. Connection and delegation metadata scope and validate the posting. Attempt IDs, notes, payout IDs and reference strings cannot introduce ownership.

### Other persisted links

| Writer | Destination | Key | Meaning | Reader | Coverage |
| --- | --- | --- | --- | --- | --- |
| M processing, success, failure, reversal and dispute handlers | algapay_transaction_identities, algapay_allocation_identities | `transaction_id`, `original_transaction_id` on transaction, `allocation_id`, `alga_payment_id` on allocation | Provider transaction chain and local payment | readPostingEvidence and requireUniqueOwnership, applied rows only | applied reversal, payment and failure cases |
| M applyDisputeOpened 2004, applyDisputeResolved 2233–2259 | algapay_disputes | `dispute_id`, `payment_id`, `transaction_id`, `allocation_id`, `original_transaction_id`, `resolution_transaction_id`, `resolution_allocation_id` | Provider dispute lifecycle | verified openings and resolutions | late openings, shared sibling claims |
| M recordReconciliationDiscrepancyInTx 199–205 | algapay_reconciliation_discrepancies | `invoice_id`, `delegation_id`, `transaction_id`, `original_transaction_id`, `allocation_id` | Local owners and provider IDs | discrepancy lookup, event_id separately exempts only that inbox event | discrepancy scopes, payout_failed, verified opening |
| [Staff refund](../../actions/algapayOperationsActions.ts) and [refund handler](refundHandlers.ts) | algapay_command_outbox.payload | `original_transaction_id`, `remote_refund_id`, `remote_transaction_id` | Requested source and returned IDs | readPendingRefunds and requireUniqueOwnership | pending, in-flight and succeeded legacy commands |
| [Sync engine](syncEngine.ts) via [sync store](syncStore.ts) | algapay_event_inbox columns and payload | `external_reference`, `request_id`, payload `transaction_id`, `original_transaction_id`, `allocation_id`, `payment_id`, `refund_id`, `dispute_id` | Invoice or delegation reference and provider IDs | received or quarantined payment success/failure/return, refund success/failure and dispute opening/resolution | inbox scopes, own resolved event, validation quarantine, processing and payout exclusions |

## Delegation holds

[Sync store](syncStore.ts) 1295 serializes the patch into `algapay_invoice_delegations.coordination_state`. [Staff resolution](../../actions/algapayOperationsActions.ts) 489–512 stamps status, time and actor and appends `staff_resolved`. It leaves the delegation and inbox intact. Release below means the reader can proceed. It never clears stored evidence.

All four payment releases require a finalized eligible invoice, the same connection, invoice, delegation, transaction and allocation, a resolved row with staff audit evidence and matching detection history, currencies and amount. A separate applicable open discrepancy or active outside mismatch still blocks. No lookup follows aliases recursively.

| Writer | Reason | Trigger | Persisted evidence | Release rule | Coverage |
| --- | --- | --- | --- | --- | --- |
| M applyPaymentSucceeded 928 | `currency_mismatch` | Settlement currency differs | Unapplied payment_quarantined and allocation, currency discrepancy | Match quarantine reason, provider payment, amount and currencies. Match quarantined success if event exists, even if processing came first | snapshot currency active, reviewed, mutated, both event orders |
| M applyPaymentSucceeded 1101–1161 | `non_payable_invoice` | Draft, cancelled or void when paid | Applied payment and same-kind discrepancy | Verified pair and historical non-payable status, consistent pre-payment due, current eligibility | finalized draft snapshot, missing history, wrong status, allocation, amount and independent conflict |
| Same writer | `overpayment` | Payment exceeds positive due | Applied payment and overpayment discrepancy | Verified pair and payable history with positive due below payment | snapshot overpayment active, reviewed and mutated |
| Same writer | `balance` | Already settled | Applied payment and balance discrepancy | Verified pair and payable history with nonpositive due, expected zero | snapshot balance active, reviewed and mutated |
| M applyReversalCorrection 1720–1769 | `reversal_mismatch` | Cumulative reversals exceed payment | Negative posting and mismatch history | Never by staff review alone. Excess money remains posted | blocked policy, draft control with substituted reason, reversal limits |
| M applyPaymentSucceeded 1161, applyReversalCorrection 1769, processing, failure and dispute patches | null, absent or preserved | No new named conflict | Current reconciliation flag, return, active dispute or outcome | Clear when inactive. If flagged require posted return or verified closed dispute on this delegation. Preserved reasons keep their own rules | cleared control, ACH return, verified win/loss and open dispute |
| [Guard](delegationMutationGuard.ts) 392–562 via snapshot repair [sync engine](syncEngine.ts) 1919 or lifecycle | `remote_already_settled`, null or preserved | Paid remotely while local change pending, or converged state | Remote balance and pending action | Remote conflict requires delegation reconciliation. Clear and preserved states as above | blocked policy and null control |

Other coordination writers can preserve or override a hold. None of these named reasons has a payment-discrepancy release path. The blocked policy tests cover each literal and unknown codes.

| Writer | Reason | Trigger | Persisted evidence | Release rule | Coverage |
| --- | --- | --- | --- | --- | --- |
| Guard 1002–1076 | `outside_payment_active_reservation`, `remote_already_settled`, `outside_payment_overpayment`, `outside_payment_collection_pending`, `outside_payment_authority_expired`, `outside_payment_connection_unavailable` | Outside settlement collides with reservation, settlement, balance, collection, expiry or connection | Outside mismatch list | Separate coordination repair | blocked policy and independent mismatch |
| Guard 1474, 1636, 1705, 1844–1860, 2051, 2167 | `unfinalize_revocation_pending`, `authority_expired`, `remote_already_settled`, `collection_pending`, `connection_unavailable` | Revocation, expired authority, terminal remote state, collection or connectivity | Pending action and delegation state | Separate coordination repair | blocked policy |
| [Mutation handlers](delegationMutationHandlers.ts) 235–356, 483–543, 687–749 via blockedReasonOverride | `active_collection_attempt`, `remote_already_settled`, `remote_already_withdrawn`, `amend_below_paid`, `authority_expired`, `renewal_remote_balance_changed`, sanitized provider code or `amend_conflict`, `withdraw_conflict`, `renew_conflict` | Amend, withdraw or renew conflicts | Remote request patch | Separate coordination repair | blocked policy and unknown reason |
| [Delegation actions](../../actions/algapayDelegationActions.ts) 509, 1026–1167 | null, `active_attempt_reservation`, `authority_expired`, `connection_unavailable` | Clear or retain pending action after delegation reconciliation | Updated coordination and mismatch history | Clear state evaluated independently, named blockers require coordination repair | null and blocked policy |

An unresolved `external_refund:` review row holds collection for its invoice, read directly from the discrepancy table and independent of `coordination_state`. Staff resolution releases it. It adds no coordination hold reason.
