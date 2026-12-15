# PRD — Notify the MSP when a client accepts or rejects a quote

- Slug: `quote-decision-msp-notification`
- Date: `2026-12-05`
- Status: Draft

## Summary

When a client accepts or rejects a quote, nobody at the MSP is told. The
client-facing page says the opposite ("Your acceptance has been recorded and
we have been notified."). Send the MSP an in-app notification and an email for
every client decision, exactly once, from the single decision seam.

## Problem

`packages/billing/src/services/quoteDecisionService.ts` is the one place a
sent quote is accepted or rejected (portal user, email-link holder, MSP user).
It records the transition, a `quote_decisions` row, a quote activity and the
`QUOTE_ACCEPTED` / `QUOTE_REJECTED` lifecycle event, and calls
`onQuoteAccepted` (opportunity evidence). It sends nothing to the MSP. The
only signals today are the quote's status and activity log, or a workflow the
tenant built on the lifecycle event. A salesperson learns of an acceptance
only by opening the quote.

Client copy that promises a notification:
`packages/client-portal/src/components/billing/QuoteLinkDecisionPanel.tsx`
(`quotes.publicDecision.accepted.body`, `.rejected.body`) and
`quotes.public.confirmAccept` ("The MSP will be notified.") in
`server/public/locales/*/features/billing.json`.

## Goals

- An MSP-side notification (in-app and email) for every client acceptance and
  rejection, through any client channel (email link, client portal).
- Fires exactly once per decision, only after the decision commits.
- The copy on the public page becomes true.

## Non-goals

- Notifying on views, reminders or expiry.
- Notifying the client (the signer confirmation email already exists in
  `quoteAcceptanceFinalizationService.ts`).
- Per-quote recipient pickers.

## Users and Primary Flows

1. Salesperson sends a quote. Client accepts through the email link. Within a
   minute the salesperson gets an in-app notification and an email: quote
   number and version, client, total, signer name and title, accepted, with a
   link to the quote in the MSP app.
2. Same for a rejection, with the client's reason when one was given.
3. An MSP user records an acceptance on the client's behalf ("Mark as
   accepted", method `msp_marked`): the other recipients are notified; the
   user who recorded it is not.

## UX / UI Notes

- In-app: standard internal notification, type `success` for accepted and
  `warning` for rejected, linking to the MSP quote detail.
- Email: a short system email in the tenant's sales mail class, same facts and
  link. Follows the existing notification email styling.

## Requirements

### Functional Requirements

- FR1: Recipients are the quote's creator and the user who last sent it
  (latest `sent` / `resent` activity's `performed_by`), de-duplicated, active
  internal users only.
- FR2: Trigger at the decision seam for `accept` and `reject` and in the
  email-link finalization path, never in the UI or route layer.
- FR3: Delivery is after commit (the seam's `registerAfterCommit` pattern), so
  a rolled-back decision notifies no one and a retried request does not
  notify twice.
- FR4: For `msp_marked` decisions, the acting user is excluded from
  recipients.
- FR5: New internal notification category/subtypes (`quote-accepted`,
  `quote-rejected`) and templates, with translations for every locale the
  internal notification templates already carry, added by migration.
- FR6: Email goes out through `TenantEmailService` with `mailClass: 'sales'`,
  respecting each user's notification preferences the same way other internal
  notification emails do.
- FR7: A notification failure is logged and never fails or rolls back the
  decision.

### Non-functional Requirements

- No extra latency on the client's accept request beyond enqueueing.

## Data / API / Integrations

- Migration (base `server/migrations`, quoting is CE): notification category,
  subtypes, templates and translations. Citus-safe.
- Reference patterns: `packages/opportunities/src/lib/weeklyDigest.ts` (sales
  mail class email plus in-app), appointment request staff notifications in
  `packages/client-portal/src/actions/client-portal-actions/appointmentRequestActions.ts`
  (`createNotificationFromTemplateInternal`).

## Security / Permissions

Recipients are users already able to read the quote; the link goes to the MSP
quote detail, which enforces its own permissions.

## Rollout / Migration

Additive migration; on by default.

## Open Questions

- Should a tenant be able to add a shared sales mailbox as an extra recipient
  (a billing/sales setting)? Several MSPs want acceptances in a shared inbox.
- Should the opportunity owner (when the quote is linked to an opportunity)
  also be a recipient?

## Acceptance Criteria (Definition of Done)

- Accepting through the email link and through the portal each produce one
  in-app notification and one email per recipient.
- A rejected quote does the same with rejected wording.
- A rolled-back decision produces none.
- Tests in `tests.json` pass, including a real-database test.
