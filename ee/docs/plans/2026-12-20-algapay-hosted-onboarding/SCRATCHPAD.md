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
