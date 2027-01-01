# Bind calendar OAuth to the user who started it, and keep tokens out of the browser

- Card: 1a70c951 (PR #4277, finding f5). Ticket: alga-2026-0003787.

## Summary

The Google and Microsoft calendar OAuth callbacks did not tie an authorization to the signed-in user who started it, and returned tokens to the browser. This change binds the flow to that user and sends the browser only a status.

## Design

- Initiation requires a calendar provider ID and stores the initiating user ID in the server-side state.
- State is consumed once, with Redis `GETDEL`.
- Before the token exchange, the callback requires a live, revocation-checked session for the stored tenant and user, and a provider of the right type owned by that user.
- Ownership is checked again immediately before saving.
- The callback page receives only status, error fields and the provider ID, posted to its own origin. Both provider forms accept messages only from their own popup and origin.
- Callbacks do not log or display raw exchange and save errors.

- When the callback page cannot report to a form, it shows the failure reason, HTML-escaped. A provider's error text has the request's code and state redacted before it is logged or shown.

The popup helper is `shared/lib/oauth/openerMessaging.ts`, based on the copy in PR #4647. This branch's copy also shows the failure reason on the callback page, so the two need reconciling.

## Tests

Route tests for both providers cover a missing session, the wrong user or tenant, incomplete state, a provider that is missing or not owned, ownership changing during the exchange, a successful connection with no tokens in the page, and a failed exchange with marker secrets. Separate tests cover initiation, single-use state against real Redis, and both forms.

## Compatibility

Release decision: accepted.

> People must be signed in on the same address the provider returns to. Connected calendars are unaffected. Anyone partway through connecting starts again.

There is no migration.
