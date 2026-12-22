# Complete first-time AlgaPay merchant onboarding

## Problem and outcome
A billing administrator who has never used AlgaPay can start setup in AlgaPSA but needs a guided way to register, approve the connection and complete verification. Starting with “Open AlgaPay approval”, the administrator should be able to finish without an existing merchant login and know when the business can collect payments.

## User journey and screens
1. **Welcome and account access** — Identify AlgaPay and the requesting business or installation using trusted display data. Explain the purpose of the request. Make “Create account” the primary path and offer sign-in for an existing administrator. For an expired, cancelled or used link, explain how to get a new link in Billing → Payments.
2. **Create and verify the account** — Use the service’s identity flow. Preserve the pending request through any verification challenge. Offer recovery or sign-in if the user already has an account. Never create a second merchant just because the page was refreshed.
3. **Confirm the business** — Guide a new owner through creating the merchant profile with only the information required by the service. If eligible businesses already exist, let the administrator confirm the right one. Explain how to correct a mismatch or switch accounts before approval.
4. **Review and authorize** — Show the business, requesting installation, requested permissions, invoice data sharing, applicable fees and versioned terms. Distinguish optional sharing from required access. Require explicit consent and a separate approval action. Let users cancel without granting access. Keep approval disabled if required terms or pricing cannot be loaded.
5. **Verify the merchant** — Explain why the provider may request business, ownership, identity and settlement bank details. Launch provider-hosted verification. On interruption or expiry, offer a fresh verification session for the same merchant. Keep sensitive entry in the provider’s own screens.
6. **Return and next steps** — Retrieve the current merchant and connection status. Show outstanding actions with a resume button, pending review with a way to recheck, restrictions with a resolution path, or confirmation with enabled methods. Tell the user to return to the original AlgaPSA tab and select “Check status” if still pending. Distinguish approval of access from readiness to collect payments.

## Interaction requirements
Each page has a clear heading, progress context, one primary action and an exit. Preserve valid non-sensitive input on recoverable errors. Identify invalid fields inline, focus the first error, announce status updates and support keyboard navigation and phone layouts. Give a specific next step when a request fails. Avoid displaying raw provider errors or private identifiers.

## Integration and ownership
Build the hosted experience in the AlgaPay web application. Reuse the existing PSA initiation, outbound polling, exchange, status and reauthorization flows. Coordinate with service owners for authenticated membership, merchant creation, consent records, provider session links and authoritative capability snapshots. Bind the request to its intended installation and authorized merchant. Approval must be single-use and safe to retry. Persist the accepted terms version through the service. A browser redirect alone never establishes readiness.

If service APIs are pending, use contract fixtures for isolated screen development and identify the missing dependency in review. Require a sandbox end-to-end run for acceptance. Keep service implementation private. No new PSA schema or public callback is expected.

## Boundaries and rollout
Exclude a redesign of Billing, the merchant console, invoice collection, payouts, new pricing policies and custom collection of provider verification data. Use the existing AlgaPay availability controls and sandbox provider configuration. Do not enable live processing. Confirm the identity provider and supported hosted return routes with the service owner before wiring them. Keep the existing PSA recovery path available if the hosted release is rolled back.

## Acceptance and evidence
- Start with a fresh browser, a new billing administrator and no merchant. Register, approve once, complete sandbox verification and show the same business as Ready with the correct enabled methods in AlgaPSA after reload.
- Demonstrate a second path with outstanding requirements, interruption, resume and a later status update. Show pending review separately from user action required.
- Confirm cancelled, expired, reused and unauthorized requests cannot create an active connection. A retry must not duplicate accounts, merchants or grants.
- Supply an annotated walkthrough of the actual hosted pages between the existing PSA screens. Include desktop and mobile evidence, the provider handoff and the return. Redact personal details, tokens, approval URLs and banking information. Identify any fixtures used.
