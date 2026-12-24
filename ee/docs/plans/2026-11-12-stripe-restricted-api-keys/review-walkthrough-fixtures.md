# Stripe payment walkthrough fixtures

Status: prepared for recording in **Prepare Human Review**; these fixtures have not been run or recorded. Application server was kept stopped during this repair. The simulator environment reserved for recording is PostgreSQL `stripe_review_09bdab13`, Stripe API emulator `http://127.0.0.1:26446`, and Stripe control plane `http://127.0.0.1:26447`.

Use one app tenant named `Stripe restricted-key walkthrough` and three clients. Prefix each client and invoice description with `RK-WALK-` so the owner can find the evidence and reset only these rows:

| Chapter | Seed / fixture identity | Expected application-visible result |
| --- | --- | --- |
| Save a card | Client `RK-WALK-SAVE-CARD`; contact email `rk-walk-save-card@example.test`; billing profile `RK-WALK-SAVE-CARD-DEFAULT` | Complete the saved-card setup link from the application. The intended client shows one active Visa ending `4242` with an expiry returned by the emulator. Capture the client, billing profile and method details in the application. |
| Run off-session auto-pay | Client `RK-WALK-AUTOPAY`; contact email `rk-walk-autopay@example.test`; billing profile `RK-WALK-AUTOPAY-DEFAULT`; invoice description `RK-WALK-AUTOPAY-UNPAID`, amount USD 42.42 | Add a saved method through the app setup flow, enable consented auto-pay, then run the scheduled/due invoice action. Capture the resulting payment and the same invoice with status Paid and balance due $0.00. |
| Adopt an existing customer | Client `RK-WALK-ADOPT`; contact email `rk-walk-adopt@example.test`; Stripe customer ID `cus_rk_walk_adopt_01` | Seed the external customer with the Stripe control plane (`POST /control/stripe/seed/customer`, `{"id":"cus_rk_walk_adopt_01","email":"rk-walk-adopt@example.test","name":"RK-WALK-ADOPT"}`). In Settings → Billing → Payments → Import customers, select this ID for the client and complete import. Capture the application mapping showing `cus_rk_walk_adopt_01` unchanged. |

## Reset and repeat

1. In the app, remove payment mappings and payment methods for fixture clients, delete only invoices carrying the `RK-WALK-` prefix, then delete those fixture clients and the fixture tenant when the review owner is finished. Do not truncate the shared review database.
2. Reset the isolated Stripe emulator account using `POST http://127.0.0.1:26447/control/stripe/reset`. Reapply the tenant’s Stripe test key/configuration and webhook target through the application before each run. This reset removes emulator customers, Checkout objects, payment objects and webhook endpoints; it does not reset application rows.
3. Recreate the named tenant/client/profile fixtures through the application. For auto-pay, create the unpaid invoice at USD 42.42 and save the card before enabling auto-pay. For adoption, re-seed the fixed external ID after reset.
4. Capture one screenshot per chapter with the application environment, tenant, client, invoice/customer/method identifier and actual outcome visible in the handoff. Record the final invoice ID and generated payment ID after the application creates them; they are intentionally not guessed here.

## Recording checklist for Prepare Human Review

- Save a card: **unrecorded**. Show saved method on `RK-WALK-SAVE-CARD`.
- Run off-session auto-pay: **unrecorded**. Show the charge and paid invoice on `RK-WALK-AUTOPAY`.
- Adopt an existing customer: **unrecorded**. Show the client mapping to `cus_rk_walk_adopt_01`.
- Live Stripe restricted-key checks in T012: **outstanding**. No authorized Stripe test-mode restricted key was available for this implementation run. The emulator can verify application response handling, but not Stripe’s permission-before-resource-existence ordering.
