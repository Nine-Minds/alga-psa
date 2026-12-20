# AlgaPay hosted onboarding review

Use PR #4919's feature branch and record its full head SHA from GitHub before starting. The implementation through `51a41fa7a64c6a088fa0350084ee3f4c19763140` includes the exchange fix, Billing copy and integration fixtures. Pin the private AlgaPay feature branch at `0c05a2cb160360601fcd694412aa52c9f90b4f8a`. Include both full deployment revisions and the environment in the evidence. The earlier served emulator guide is historical fixture evidence.

## Set up and reset

1. Use an isolated PSA tenant and AlgaPay database. Set PSA `ALGAPAY_ENVIRONMENT=sandbox`, set a stable test-only `ALGAPAY_INSTALLATION_ID` and enable the existing `alga-pay` flag for the test tenant. Point `ALGAPAY_BASE_URL` to the assigned sandbox service's `/v1` endpoint. Deploy the sandbox provider contract before enabling the updated Billing client.
2. For an isolated fixture walkthrough, follow **Try hosted onboarding locally** in the private repository README. Use a newly migrated database with the runtime database role, `ALGAPAY_HOSTED_SANDBOX=1`, a loopback `ALGAPAY_SANDBOX_ORIGIN` matching the browser, and a fresh sandbox key held out of the capture. Keep the key stable while exercising interruption and retry. For emulator-only review, set `ALGASIM_ALGAPAY_HOSTED_ORIGIN` following the emulator README. Keep automatic approval disabled in either walkthrough. The fixture supplies the demo identity and business, fees, terms and verification outcomes. Private loopback and emulator captures can be compared to their respective API snapshots.
3. For acceptance, use the service-owner-approved private sandbox deployment with actual sign-up and verification channels, merchant membership, approved pricing and terms, and Stripe **sandbox** account links and capability updates. Use approved sandbox test data only. Record the configured provider scenario for review and restriction if the owner makes one available. Leave a scenario unverified if a controlled sandbox outcome cannot be produced.
4. Between journeys, disconnect the previous connection in Billing and confirm the remote revoke. Use a fresh browser profile and an isolated tenant or explicitly cleared test mapping for a fresh start. To repeat first-time onboarding, use a new test identity and a dedicated fresh merchant database or service-owner-provided sandbox reset. For fixture-only review, dispose of the dedicated database and migrate a fresh one, or reset the isolated emulator through its test control API. During the interrupted journey, preserve the merchant, mapping, consent and writer generation until verification resolves.

## Fresh administrator

- In Billing → Payments, choose **Open AlgaPay approval**. Keep that Billing tab open. Capture the trusted installation label, account creation as the primary action and the exit.
- Register and verify a new test account, then confirm a business with no prior merchant. Refresh after verification and business confirmation. Show the same pending request and business.
- Capture the business, requesting installation, minimum permissions, optional PDF choice, fees and versioned terms. Decline PDFs, accept terms and press **Approve** separately. Check sanitized counts and scope after a repeated submission.
- Follow the verification handoff. Capture the handoff and return page without capturing identity, banking or provider form values. Return to the original Billing tab and use **Check status** or **Refresh status** as indicated. Reload both views and compare the business, readiness and enabled methods.

## Interrupted verification

- Leave provider verification incomplete after approval and exchange. Open **Resume verification** from the original Billing tab. Show the outstanding requirements and demonstrate that the resumed session still belongs to the original merchant.
- Observe pending review, a restriction and resolution using the sandbox provider outcomes and service updates. Capture user-facing actions and status after each refresh. Compare sanitized before and after records for the same connection, merchant, mapping, terms, grants and writer generation.
- Exercise expired, cancelled, consumed and unauthorized attempts with isolated test identities. Verify generic recovery instructions, zero additional grants and no usable connection from those attempts. Start a fresh request and verify the valid path.
- If a response-loss fault is available safely in the sandbox, interrupt the first exchange after the service commits and before PSA saves credentials. Retry with **Check status** within the original approval window. Compare original and restored connection and merchant using reviewer-local aliases and verify one mapping and one grant.

## Accessibility and evidence

First, select PDF sharing with pricing unavailable. Retry the same review and check that the choice is retained. Repeat the outage, switch accounts and confirm the existing business. Check that the previous draft is gone and the PDF checkbox is clear. Repeat with **Change business** and check that the editable draft is retained and the new review starts with PDF sharing unchecked.

Capture the journeys at desktop and phone widths, including 360 px. Use keyboard-only navigation through account access, business confirmation, consent, provider handoff and exit. Trigger empty or invalid business data and missing terms acceptance. Check inline messages, first-error focus and status announcements. Trigger separate pricing and terms failures, then retry and confirm that safe business and sharing choices are retained. In the private fixture, the independent switches are `ALGAPAY_SANDBOX_PRICING_UNAVAILABLE=1` and `ALGAPAY_SANDBOX_TERMS_UNAVAILABLE=1`.

For each capture, record T001–T006, the journey, the two revisions, viewport, fixture boundary, relevant user-facing state and sanitized before/after counts. Use locally assigned aliases to compare merchant and connection records. Redact private identifiers, personal information, credentials, tokens, approval and provider session URLs, and banking details from screenshots, recordings and logs. Leave the served walkthrough to Prepare Human Review.
