# Stripe payment walkthrough fixtures

Status: prepared for recording in **Prepare Human Review**; these fixtures have not been run or recorded. The repository Stripe emulator currently covers Checkout payments and webhook delivery but does not implement SetupIntent or off-session PaymentIntent operations, so Chapters 1 and 2 need an authorized Stripe test-mode account or a later emulator enhancement. A pre-existing app server was found live and has since been disabled; it was not started for this work. The simulator environment reserved for recording is PostgreSQL `stripe_review_09bdab13`, Stripe API emulator `http://127.0.0.1:26446`, and Stripe control plane `http://127.0.0.1:26447`.

Use one app tenant named `Stripe restricted-key walkthrough` and three clients. Prefix each client and invoice description with `RK-WALK-` so the owner can find the evidence and reset only these rows:

| Chapter | Seed / fixture identity | Expected application-visible result |
| --- | --- | --- |
| Save a card | Client `RK-WALK-SAVE-CARD`; contact email `rk-walk-save-card@example.test`; billing profile `RK-WALK-SAVE-CARD-DEFAULT` | Complete the saved-card setup link from the application. The intended client shows one active saved method, with the brand/last four/expiry returned by Stripe in the UI. Use the documented Stripe test card in Setup Checkout. Capture the client, billing profile and method details in the application. |
| Run off-session auto-pay | Client `RK-WALK-AUTOPAY`; contact email `rk-walk-autopay@example.test`; billing profile `RK-WALK-AUTOPAY-DEFAULT`; invoice description `RK-WALK-AUTOPAY-UNPAID`, amount USD 42.42 | Add a saved method through the app setup flow, record the client's consent, enable auto-pay, then run the scheduled/due invoice action. Follow the successful charge to its payment record and open that payment's linked invoice in the Client Portal. Capture the invoice number, **Paid** status and $0.00 balance on that same invoice. A prior recording ended with the portal showing **Finalized**; keep this criterion open until the payment record and portal invoice agree. |
| Adopt an existing customer | Client `RK-WALK-ADOPT`; contact email `rk-walk-adopt@example.test`; Stripe customer ID `cus_rk_walk_adopt_01` | Seed the external customer with the Stripe control plane (`POST /control/stripe/seed/customer`, `{"id":"cus_rk_walk_adopt_01","email":"rk-walk-adopt@example.test","name":"RK-WALK-ADOPT"}`). In Settings → Billing → Payments → Import customers, select this ID for the client and complete import. Capture the application mapping showing `cus_rk_walk_adopt_01` unchanged. |

## In-place restricted-key replacement recording

Start with the tenant connected using a standard key. Record the endpoint ID and saved payment settings from Settings, then use **Update API keys** to submit a restricted key for the same Stripe account. Capture connected status, the unchanged endpoint ID and unchanged settings. Deliver a post-swap event to the original endpoint and show successful signature verification using the original signing secret, then show the payment confirmation on its invoice. Keep all key and signing-secret values out of the recording and logs. If Prepare Human Review cannot establish that both keys are for the same account, leave this criterion open rather than rotating the fixture.

## Reset and repeat

1. In the app, remove payment mappings and payment methods for fixture clients, delete only invoices carrying the `RK-WALK-` prefix, then delete those fixture clients and the fixture tenant when the review owner is finished. Do not truncate the shared review database.
2. For emulator-backed chapters, reset the isolated account using `POST http://127.0.0.1:26447/control/stripe/reset`. Reapply the tenant’s emulator key/configuration and webhook target through the application before each run. This reset removes emulator customers, Checkout objects, payment objects and webhook endpoints; it does not reset application rows. For Chapters 1 and 2 on Stripe test mode, use a fresh fixture customer and invoice after each run; do not call the emulator reset against Stripe.
3. Recreate the named tenant/client/profile fixtures through the application. For auto-pay, create the unpaid invoice at USD 42.42 and save the card before enabling auto-pay. For adoption, re-seed the fixed external ID after reset.
4. Capture one screenshot per chapter with the application environment, tenant, client, invoice/customer/method identifier and actual outcome visible in the handoff. Record the final invoice ID and generated payment ID after the application creates them; they are intentionally not guessed here.

## Recording checklist for Prepare Human Review

- Save a card: **unrecorded**. Show saved method on `RK-WALK-SAVE-CARD`; requires Stripe test mode unless the emulator adds SetupIntent support.
- Run off-session auto-pay: **unrecorded**. Show the charge and paid invoice on `RK-WALK-AUTOPAY`; requires Stripe test mode unless the emulator adds off-session PaymentIntent support.
- Adopt an existing customer: **unrecorded**. Show the client mapping to `cus_rk_walk_adopt_01`.
- Live Stripe restricted-key checks in T012: **outstanding**. No authorized Stripe test-mode restricted key was available for this implementation run. The emulator can verify application response handling, but not Stripe’s permission-before-resource-existence ordering.
