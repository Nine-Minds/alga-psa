# Scratchpad — Stripe customer import: one review list

- Plan slug: `2026-12-28-stripe-import-review-list`
- Created: `2026-12-28`

## Decisions

- (2026-12-28) A Stripe customer with no matching client must support both linking to an existing client and creating a new one. Requested by the MSP and confirmed by Robert.
- (2026-12-28) When several Stripe customers match one client, the user assigns each to a billing profile of that client. Confirmed by Robert.
- (2026-12-28) One choice per row replaces both Include and Skip. Include was the user's selection and Skip the system's verdict, so the two could contradict each other.
- (2026-12-28) One Stripe customer shared by several billing profiles is out of scope: it changes who owns a mapping.
- (2026-12-28) Build after PR #5155 merges. It edits the same classifier, service and component, and addresses none of these problems.

## Discoveries / Constraints

- (2026-12-28) Read from main at 66c90c9c601. The matching and row rules were run on sample data; the screen itself was not driven.
- `toggleInclude` runs a full server preview. Each customer costs one retrieve plus three auto-paged lists (payment methods, setup intents, payment intents, up to 500 each), with `SNAPSHOT_CONCURRENCY` 5.
- `mapWithConcurrency` rejects on the first failure, so one bad customer read fails the whole preview.
- Sample run: a customer with no Alga client returned `{"proposals":[],"ambiguous":[]}`.
- Sample run: one email on two Alga clients returned `multiple-customers`, displayed as "Matches several Stripe customers".
- Sample run: an "Add as row" line (`,,cus_a`) classified as `skip / profile-not-found`.
- Sample run: two customers for one profile both conflict; removing one frees the other. This is why the current screen re-previews on each click, and it needs no Stripe data.
- Pressing Preview after "Add as row" also clears earlier exclusions and auto-pay confirmations.
- `createClientWithDefaults` (`shared/models/clientCreation.ts`) provides tenant currency, default billing profile, default contract and tax settings.
- Client names are unique per tenant (`clients_tenant_client_name_unique`).
- The Stripe stamp needs the client and profile ids, so both must exist before stamping. That makes retry after a failed stamp the case to get right.
- `getOrCreateCustomer` reuses a mapped customer only when its Stripe metadata names the same tenant, client and profile.
- A client that was already sent a payment link has a Stripe customer created by AlgaPSA on that profile. Importing the original customer to it shows `profile-mapped-to-other-customer`.

## Commands / Runbooks

- Stripe emulator: `packages/emulators/README.md`, `STRIPE_API_BASE_URL=http://localhost:4050`.
- Existing tests: `ee/server/src/__tests__/unit/payments/stripeImport*.test.ts`, `ee/server/src/__tests__/integration/stripeCustomerImport.integration.test.ts`, `ee/server/src/__tests__/unit/StripeConnectionSettings.importMount.test.tsx`.

## Links / References

- PSA ticket alga-2026-0003320.
- PR #5155, bank account auto-pay and import (ticket alga-2026-0002787).
- Similar screens: `packages/billing/src/components/accounting/QboCustomerMappingPanel.tsx`, `ee/server/src/components/settings/integrations/ninjaone/OrganizationMappingManager.tsx`, and `createClientsForDattoRmmSites` in `ee/server/src/lib/actions/integrations/dattoRmmActions.ts`.

## Open Questions

- See PRD, Open Questions.

## Implementation (2026-12-29)

### Decisions

- Retry after edited details: creating a client or billing profile also writes `clients.properties.stripe_import = { <cus_id>: <billing_profile_id> }` in the same transaction. Matching reads it (after Stripe metadata, before email and name), and the write that creates the mapping removes it. `properties` is an existing jsonb column, so there is no schema change. Client edits merge `properties`, so the marker survives them.
- Matching order: existing mapping, Stripe metadata, unfinished earlier import, email, name. When several customers claim one profile and exactly one claim is from our own records, that one keeps the match.
- A name or email matching two clients is ambiguous even if one of them has no free profile. Before, the other one was proposed.
- Already linked customers default to "Leave as linked". "Update from Stripe" imports newly saved methods and offers auto-pay. A file line naming the linked profile selects it.
- An existing client name is compared case-insensitively (the database constraint is case-sensitive), for creating and for sharing one new client between rows.
- On a shared new client, the first row that can import takes the default profile and supplies the billing email.
- Choosing an inactive client is blocked, except for updating a link it already has.
- A blank billing email is allowed; an invalid one blocks the row.
- Filter membership is fixed when the filter is picked, and row order when the list loads, so a row never moves while it is edited.
- The browser receives mandate ids as one-way tokens. Both sides fingerprint the row plan computed from the same redacted inputs.

### Discoveries

- Before the rewrite, one deselect cost 4 Stripe requests per remaining customer: 36 for 10 customers, 876 for 220, 1996 for 500 (counted with a counting fake behind the real provider). A choice now makes no server call.
- `npm run typecheck` in `ee/server` runs out of heap at Node's default. Use `NODE_OPTIONS=--max-old-space-size=14336`.
- Next queues server actions per tab, so a client search waits for the current batch of 10 customer reads.
- A client with no billing profile row offers only "New billing profile".
- Execute is still one server action, so a very large import is one long request.

### Still open

- T012 (manual, Stripe emulator, several hundred customers) needs the app server.
