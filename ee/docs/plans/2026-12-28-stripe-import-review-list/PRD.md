# PRD — Stripe customer import: one review list

- Slug: `2026-12-28-stripe-import-review-list`
- Date: `2026-12-28`
- Status: Draft
- PSA ticket: alga-2026-0003320

## Summary

Replace the Stripe customer import's text box, ambiguous list and preview table with one review list. Every Stripe customer gets a row that shows who it is, and one choice: which Alga client and billing profile it belongs to, whether to create them, or not to import it. Changing a choice responds at once because Stripe is read once per customer, not on every click.

## Problem

The import (Settings > Integrations > Payments, "Import existing Stripe customers") was walked through live with an MSP and stalled in four places.

1. **Deselecting a row turns the screen gray.** `toggleInclude` calls `runPreview`, a full server preview. For every row still included it makes a customer read, then lists payment methods, setup intents and payment intents (up to 500 of each), five customers at a time. Until it returns, every Include checkbox, Import, Preview, Match and Start over are disabled, the clicked box still looks ticked, and nothing shows progress. During the walkthrough the gray did not clear while people watched. Afterwards the deselected row stays at 60% opacity with its details removed, so it looks disabled although it can be ticked again. The last included row cannot be deselected at all ("Add at least one row").
2. **"Include" and "Skip" contradict each other.** Include means "send this row to the preview". Skip is the preview's verdict that the row will not import. A row can be ticked Include and say Skip, and never import. Cards carry their own Skip inside rows that do import.
3. **Stripe customers with no Alga client disappear.** `proposeCustomerMatches` returns them as neither a proposal nor an ambiguity, and the summary does not count them. There is no way to create the client.
4. **Several Stripe customers for one client cannot be sorted out.** All of them are reported as ambiguous and none is proposed. The ambiguous list shows only `cus_` ids. "Add as row" appends a row with an empty client and profile, which previews as Skip, "Client or billing profile not found", until the user types names into the text box.

Two smaller defects sit in the same flow:

- When one email or name matches several Alga clients, the reason given is `multiple-customers`, shown as "Matches several Stripe customers". The opposite is true.
- "Match by email, then name" fills the text box with client and billing profile UUIDs.

## Goals

- Every Stripe customer that is not already linked is visible, by name and email, with its matching result.
- A user can finish the whole import from the list, without typing ids or names into a text box.
- Several Stripe customers that match one client can each go to a different billing profile of that client, including one created on the spot.
- A Stripe customer with no matching client can be linked to an existing client or imported as a new one.
- Changing a choice never waits for Stripe and never disables other rows.
- Every row that cannot import says so once, with the reason and what would fix it.

## Non-goals

- One Stripe customer shared by several billing profiles. The mapping, the metadata stamp and `getOrCreateCustomer` all assume one customer per billing profile. Those rows stay blocked with a clear reason. See Open Questions.
- Importing Stripe subscriptions, invoices or payment history.
- Moving or changing links that already exist.
- Changing which saved payment methods can be imported, how the default is chosen, or how auto-pay consent works.
- Merging customers inside Stripe.

## Users and Primary Flows

User: an MSP administrator or billing lead moving to AlgaPSA with an existing Stripe account.

**Main flow**

1. Open the import. AlgaPSA lists the Stripe account's customers and matches them to clients.
2. Review the list. Clear matches are filled in. Rows needing a decision come first.
3. Settle each open row: pick a client and billing profile, create one, or choose not to import.
4. Confirm auto-pay for rows where the client has authorized recurring charges.
5. Import. Each row reports what happened.

**Several Stripe customers, one client.** The rows appear together under that client. Each has a billing profile choice. The user assigns them to different profiles, creating profiles as needed, and marks any leftovers "Don't import".

**No matching client.** The row offers "Link to a client" and "Create a client". Creating shows the name and email that will be used, editable before import.

**File instead of matching.** The user uploads or pastes `client, billing profile, customer id` rows. They fill in choices on the same list. A line that does not resolve shows on its row with the text the user supplied, ready to correct with the pickers.

## UX / UI Notes

One row per Stripe customer:

| Column | Content |
| --- | --- |
| Stripe customer | Name, then email. The `cus_` id is secondary text, needed to tell two customers with the same name and email apart |
| Import to | One control: a client and billing profile, "Create a client", or "Don't import" |
| Saved payment methods | Brand or bank and last four; ones that will not come over give the reason |
| Status | Ready, Needs a choice, Can't import (with reason), Already linked, Not importing |
| Auto-pay | The existing authorization checkbox, only on rows that can enroll |

- The words Include, Skip, Adopt and Conflict leave the screen. "Don't import" is the user's decision. "Can't import" is the system's.
- "Don't import" rows keep their details and full contrast. The Status column carries the state.
- Filters by status, with counts, replace the summary line. "Needs a choice" sorts first.
- Loading payment methods shows progress ("Reading 40 of 220 customers"). Rows can be edited while it runs. A customer that fails to load shows the error and Retry on its own row.
- When Import is disabled, text beside it says why.
- Reuse `DataTable`, `ClientPicker` and `BillingProfilePicker` from `@alga-psa/ui`. `QboCustomerMappingPanel` (link, pick or create per row) and the NinjaOne `OrganizationMappingManager` (client plus billing profile per row) are the closest existing screens.
- All new text goes through `msp/billing-settings` translations.

## Requirements

### Functional Requirements

**FR1. Matching covers every customer.** Each listed Stripe customer gets exactly one outcome: already linked, one match, several candidates, or no match. Outcomes carry the customer's name and email and the candidate clients and profiles. Several Alga clients for one customer and several customers for one profile are separate reasons. A truncated listing (more than 5,000 customers) says so and points to the file route.

**FR2. Choices.** A row's target is one of: existing client and profile; existing client and a new profile (name); new client (name, billing email); do not import. A clear match is prefilled. Ambiguity is never guessed: those rows start at "Needs a choice" with their candidates offered first.

**FR3. Choosing is local.** Stripe is read once per customer per review session. Changing a target, or choosing not to import, makes no Stripe call and disables nothing else. Rules that depend on several rows (the same billing profile chosen twice) re-evaluate at once and name the other row.

**FR4. New billing profile.** Created through the same logic as `createClientBillingProfile`, under the chosen client. A name already used by that client, or by another row in the review, is rejected on the row.

**FR5. New client.** Created through `createClientWithDefaults`, which also provides the default billing profile, contract, tax settings and tenant currency. The billing email is set from the row, so invoices reach the right person. Name and email default from Stripe. If the name already exists, the row offers to link to that client. Two rows may share one new client: the first takes its default profile, the others name additional profiles.

**FR6. Nothing is created before Import.** Reviewing writes nothing to AlgaPSA or Stripe. Records are created only when their row is executed.

**FR7. Execute.** The server rechecks each row against current AlgaPSA and Stripe state. A row that no longer matches what was reviewed is not applied and is reported as changed; other rows continue. The existing order holds: AlgaPSA client and profile, Stripe metadata stamp verified, then the local mapping and payment methods.

**FR8. Retry is safe.** If a row fails after its client or profile was created, the result names what was created. Reviewing again matches that client or profile and does not create a second one.

**FR9. Results.** Each row reports imported, not imported, or failed, by customer and client name, including any client or profile created. The list stays usable afterwards: failed and undecided rows can be corrected and imported without starting over.

### Non-functional Requirements

- With 500 Stripe customers, changing a row's choice updates the screen without a network wait.
- The rules stay in one place. The browser and server run the same pure classifier, and the server's result decides.

## Data / API / Integrations

No schema change. `client_payment_customers` is unique on tenant, client, billing profile and provider, which already supports several Stripe customers for one client on different profiles.

Suggested shape:

- Split classification in two. **Row facts** depend on one customer and one target. **Set rules** depend on the chosen rows together (duplicate customer, duplicate profile, duplicate new names). Both are pure. Set rules run in the browser on each change and again on the server at execute.
- Replace the single plan digest with one per row, so a change to one customer does not reject the whole import.
- Read customer details in batches the screen requests, so progress and per-row failure come naturally. Today one rejected read fails the entire preview.
- Model the target as a tagged union rather than adding optional fields to `RawImportRow`. The CSV parser and the matcher both produce targets.

Main files: `ee/server/src/components/settings/billing/StripeCustomerImport.tsx`, `ee/server/src/lib/actions/stripe-import-actions.ts`, and in `ee/server/src/lib/payments/`: `stripeImportClassifier.ts`, `stripeImportRows.ts`, `StripeCustomerImportService.ts`, `StripePaymentProvider.ts`.

**Order of work.** PR #5155 (bank account import) renames cards to payment methods across the same classifier, service and component. Build on main after it merges.

## Security / Permissions

- The import keeps requiring `billing:update`.
- Creating a client also requires `client:create`. Creating a billing profile requires what `createClientBillingProfile` requires. Without them the create choices are not offered, and the server refuses them.
- Client and profile ids from the browser are resolved inside the caller's tenant.
- All of this is Enterprise code and stays under `ee/`.

## Rollout / Migration

No migration and no feature flag. The new list replaces the current screen in one release.

## Open Questions

1. **Why did the gray last so long?** Not reproduced. The likely cause is the per-click preview over many customers with long payment histories. FR3 removes that path either way. Reproduce it against the Stripe emulator before the rewrite so the fix can be shown to work.
2. **One Stripe customer, several billing profiles.** A client with one legal entity and several locations may have one Stripe customer and want separate invoices per location. That needs a different ownership model for mappings and the metadata stamp, and is separate work. Whether the requesting MSP needs it is unconfirmed.
3. **New client details.** This plan brings over name and billing email. Address and phone are also on the Stripe customer; add them only if wanted.

## Acceptance Criteria (Definition of Done)

- With three Stripe customers matching one client, a user assigns each to a different billing profile, one of them created in the list, and imports all three.
- A Stripe customer with no matching client can be linked to an existing client or imported as a new one, and an invoice payment link for that client then uses the imported Stripe customer.
- Changing any row's choice makes no Stripe request and leaves every other control enabled.
- Any row, including the only one, can be set to "Don't import" and back.
- No row reads as both selected and skipped. Every blocked row gives its reason.
- No client or billing profile id appears on the screen.
- Running the import again after a partial failure creates no duplicate client, profile, mapping or payment method.
