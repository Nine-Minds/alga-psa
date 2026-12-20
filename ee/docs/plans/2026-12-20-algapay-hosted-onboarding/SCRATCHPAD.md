# Implementation notes

## Scope decision
The existing AlgaPSA Billing → Payments → Connection screen starts the process. The missing experience begins when the administrator follows the single-use approval link. This card owns the hosted screens, including the path for a person with no prior merchant login.

## Integration references
- AlgaPSA reference card pl-9b55ce36-S12 covers the connection tab. Inspect AlgaPayPaymentsTab.tsx and AlgaPayOnboardingReviewCard.tsx under packages/billing/src/components/billing-dashboard/payments.
- Coordinate with the AlgaPay service plan for identity, installation grants and processor onboarding. Verify the checkout and service ownership before editing. The board choice does not move merchant registration or sensitive forms into the PSA repository.
- Review the AlgaPay v1 connection contract and fixtures before wiring the screens. The simulator can approve without a browser. Turn automatic approval off for the walkthrough so it exercises the user's choices.
- The attached slides show the handoff and return using demo data. The checklist is a description of the gap. Replace it in the review with evidence of the new screens.
- Record the service revision, sandbox configuration without credentials, checks run and any simulated boundaries here during implementation.

## Sandbox implementation and remaining service work

- The opt-in hosted sandbox lives in the AlgaPay contract emulator. It exercises the original Billing → Payments approval link and the same v1 exchange, merchant status and refresh calls. It uses fixture account verification, a seeded existing business, sample terms and pricing, and simulated processor outcomes.
- T001–T006 have fixture tests, including the billing connection service and a Chromium keyboard and viewport run. The production feature and acceptance flags still require verification against the private AlgaPay application.
- To complete private acceptance, provide the private AlgaPay web-app checkout, its identity and merchant membership integration, the source of versioned terms and pricing, and a processor sandbox with provider session creation, return and review status. Confirm the authoritative status and capability contract in that sandbox, then capture the hosted pages through the return to AlgaPSA with a fresh administrator and merchant.

## Private application implementation and checks (2026-12-20)

- `Nine-Minds/alga-pay` is accessible via `gh` and was cloned on the card host at `/home/robert/alga-copies/alga-pay-hosted-onboarding`; branch `feature/complete-the-first-time-algapay-merchant-onboard` has local commit `7ed89804108deb240c9462bfc0cfcebdfc19564e`.
- Its 17-file change adds the private App Router hosted onboarding screens, single-use approval/v1 connection routes, sandbox persistence/migration, and tests. Verification: 9 tests against the built app and isolated PostgreSQL, TypeScript, production build, migration replay, desktop/mobile Chromium checks; demo screenshots under `/tmp/alga-pay-f6c53064-demo` on Desktop. The AlgaPSA branch has the contract emulator/Billing sandbox commit `86c263831a6efec1358a2d1a51ab88442288a053` (31 emulator tests, 303 billing tests, typecheck/build).
- Production release flags remain open. Release acceptance still requires configured identity/account recovery and merchant membership, service-owner-approved versioned pricing and terms, and Stripe Connect sandbox account links, return URLs, and authoritative verification updates. The checks used the PSA v1 client without driving the full PSA browser UI; live processing stayed disabled. The private branch is local only (not pushed/PR'd).
