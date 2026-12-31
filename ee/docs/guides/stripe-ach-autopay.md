# Stripe ACH auto-pay

Clients with USD billing can add a US bank account from **Payment methods & auto-pay** in the client portal. Stripe Checkout collects authorization and verifies the account through Financial Connections or microdeposits. Verification can finish after the client leaves Checkout. Pending accounts appear in the portal and become eligible after Stripe confirms verification and authorization. An expired or failed verification requires fresh setup. The MSP can enroll an eligible method using the existing auto-pay controls.

## Which accounts the import accepts

Stripe customer import operates within the MSP's existing Stripe account. The customer and billing profile must pass the same mapping and ownership checks as a card import. The current draft accepts the following evidence, all from Stripe's API.

1. An attached PaymentMethod has type `us_bank_account`, belongs to the intended Customer, and has no Stripe bank-account block.
2. A succeeded SetupIntent names that Customer and PaymentMethod, has `usage=off_session`, includes `us_bank_account`, and references a multi-use mandate in `mandate`. It has no Connect `on_behalf_of` value.
3. Retrieving that exact Mandate returns `status=active`, `type=multi_use`, the same PaymentMethod and live/test mode, and `payment_method_details.type=us_bank_account`. It has no Connect `on_behalf_of` value. Stripe reports online or offline acceptance with a positive acceptance timestamp.

A PaymentMethod attachment, a fingerprint, or a previous payment alone establishes neither recurring consent nor eligibility. The import excludes accounts whose authorization depends solely on payment history without this SetupIntent evidence. For those accounts the client can authorize a bank account through Checkout. The importer does not create a SetupIntent or a mandate.

The preview distinguishes pending microdeposit verification, missing verification evidence, unusable authorization, and customer mismatch. Execution reads Stripe again. A verified, authorized account can be saved on a supported non-USD billing profile, but cannot become its default or be used for auto-pay. Alga stores the masked account details, the SetupIntent and Mandate references, and the acceptance type and timestamp. Stripe retains the underlying authorization record and bank credentials.

## Pending debits and returns

Alga reserves the invoice before creating the Stripe PaymentIntent. It retires competing Checkout sessions or waits for their outcome before sending the debit. The auto-pay attempt retains its idempotency key, submission time and PaymentIntent ID when known. Processing debits leave the invoice open and block another collection even after 72 hours. Hourly reconciliation reads Stripe for submitted debits, including after the original workflow ends. A definite Stripe rejection releases the collection hold. A missing response, server fault, or unresolved conflict keeps the hold while Alga looks for the original PaymentIntent.

### Recover an unresolved debit

1. Open the client’s auto-pay history and check the invoice and attempt time. Look in Stripe Workbench for the request under that invoice description and customer. Match the PaymentIntent to the request using its `autopay_attempt_id` metadata or the original idempotency key in Stripe’s request log.
2. If you find the PaymentIntent, resend its event to your Alga payment endpoint from Workbench. You can also let the hourly reconciliation pick up the PaymentIntent by its metadata. Restore the original Stripe credentials if the connection was removed.
3. If Stripe cannot confirm the result, contact Stripe support with the original request details. Keep the invoice on hold until the debit outcome is known. An empty Stripe search does not clear the hold.

A failed event publish or a notice that was definitely unsent is retried independently of accounting. After an unconfirmed mail handoff, check the provider’s delivery log before sending a replacement notice.

A settled debit uses the same payment application, confirmation, and workflow paths as other successful Stripe invoice payments. A return offsets the original payment with an accounting reversal and restores the affected balance. The attempt history preserves the failure classification and any recognized provider code. The customer receives a payment-needed notice when the invoice still has a balance. The Stripe webhook endpoint must subscribe to the current invoice and bank-account events.

Insufficient funds (R01 or its normalized equivalent) leaves the method available for review. This draft does not automatically reinitiate an ACH debit. A closed account, revoked or disputed authorization, or an unrecognized bank response requires review and a replacement or newly authorized method. Late return inquiries remain open in Stripe until a confirmed return. This draft does not automatically repost a debit if Stripe later reinstates funds after a reversal.

Stripe documents the underlying setup flow, mandate states, late returns and normalized return codes. [Hosted ACH setup](https://docs.stripe.com/payments/ach-direct-debit/set-up-payment?payment-ui=checkout) · [Mandate object](https://docs.stripe.com/api/mandates/object?api-version=2024-12-18.acacia) · [ACH failures and disputes](https://docs.stripe.com/payments/ach-direct-debit#transaction-failures) · [Network return codes](https://docs.stripe.com/declines/network-codes)
