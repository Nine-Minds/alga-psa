# Implementation notes

## Scope decision
The existing AlgaPSA Billing → Payments → Connection screen starts the process. The missing experience begins when the administrator follows the single-use approval link. This card owns the hosted screens, including the path for a person with no prior merchant login.

## Integration references
- AlgaPSA reference card pl-9b55ce36-S12 covers the connection tab. Inspect AlgaPayPaymentsTab.tsx and AlgaPayOnboardingReviewCard.tsx under packages/billing/src/components/billing-dashboard/payments.
- Coordinate with the AlgaPay service plan for identity, installation grants and processor onboarding. Verify the checkout and service ownership before editing. The board choice does not move merchant registration or sensitive forms into the PSA repository.
- Review the AlgaPay v1 connection contract and fixtures before wiring the screens. The simulator can approve without a browser. Turn automatic approval off for the walkthrough so it exercises the user's choices.
- The attached slides show the handoff and return using demo data. The checklist is a description of the gap. Replace it in the review with evidence of the new screens.
- Record the service revision, sandbox configuration without credentials, checks run and any simulated boundaries here during implementation.
