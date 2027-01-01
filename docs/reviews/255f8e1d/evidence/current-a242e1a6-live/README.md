# Current-revision live evidence (a242e1a6, isolated database)

Captured 2026-12-01 on checkout `a242e1a6e020d4794427518d266e824a25f7d5c0` against a
fresh, card-owned PostgreSQL database (`alga_card255f8e1d_evidence`) provisioned on
the local Postgres at `127.0.0.1:5472`. The shared `server` database was not migrated,
altered, or dropped.

## Outcomes

| Outcome | Result | Evidence |
| --- | --- | --- |
| Persisted customer comments on NOTIFY-001 | Pass | `db-verification.json` (two published internal comments), `customer-comment-posted.png`, `control-posted.png`, `current-customer-restricted-comment.webm`, `current-control-comment.webm` |
| Restricted sponsor email redaction | Pass | `restricted-comment-mail.eml`, `email-summary.json`, `restricted-sponsor-detail.png` |
| Restricted in-app notification redaction | Pass | `restricted-notification-panel.png`, `db-verification.json`, `notification-ui-summary.json` |
| Unrestricted comment control | Pass | `control-comment-mail.eml`, `visible-notification-panel.png`, `visible-sponsor-detail.png`, `current-control-visible-sponsor.webm` |
| Canonical QA sign-in | Pass | `qa-login.json`, `qa-dashboard.png` |

## Canaries

- Restricted comment: `CANARY-A242-20261201041846` (persisted comment `f6b9ab9e-992a-44f7-95d4-d7d8549c86e6`).
- Unrestricted control comment: `CONTROL-A242-20261201042648` (persisted comment `e19870fc-8b87-4dda-8d2a-6de751bd5a12`).

The restricted mailbox subject is `[Ticket #Shared ticket] New Comment on Ticket: Shared ticket`
and contains neither the title `Fixture restricted title`, the restricted canary, nor the
ticket number `NOTIFY-001`. The restricted persisted in-app preview is `""`. The unrestricted
control retains the title, ticket number and full control comment in both mail and in-app.

## Recipient selection

The notification recipient is the sponsor collaborator assigned to the shared ticket reference.
The fixture was toggled from the restricted principal (`340aa261-...`) to the unrestricted
principal (`395c61f9-...`) for the control comment, then restored. See `reassign.json` and
`db-verification.json`.

## Focused regressions

- `tests-co-managed.log`: 51 passed — projection, routing recovery, current sponsor identity and address.
- `tests-fixtures.log`: 12 passed — fixture apply/reset behavior.
- `tests-inapp.log`: 6 passed — persisted in-app payload redaction.
- `fixture-verify.log`: read-only fixture prerequisite verification after the walkthrough.

## Video mapping

Playwright wrote context videos to temporary directories. The successful recordings are:

- `current-customer-restricted-comment.webm` — customer author posts the restricted Shared IT comment.
- `current-control-comment.webm` — customer author posts the unrestricted control comment.
- `current-control-visible-sponsor.webm` — unrestricted sponsor sees title and control comment.

The temporary paths recorded inside `control-summary.json` are the source files for these
renamed copies.

## Board verification

A `security-finding-resolved` verification was recorded as passed on the Human Review Approval
run with this evidence. No production code changed; PR #4459 remains documentation/evidence only.
