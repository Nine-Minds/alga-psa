# PRD — Revised and duplicated draft quotes can be deleted

- Slug: `quote-revision-delete`
- Date: `2026-12-05`
- Status: Implemented on `fix/quote-delete-origin-activities`, awaiting review

## Summary

Deleting a draft quote that is a revision (v2 and later) or a duplicate fails
with "This quote has associated records that must be removed or reassigned
first: 1 quote activity." Fix the deletion guard so a draft's own origin
activity never blocks the delete, and make deleting a draft revision put the
version it superseded back into service.

## Problem

Every quote row is born with one origin activity:

| How the quote was made | `quote_activities.activity_type` |
| --- | --- |
| New quote | `created` |
| Revise (v2, v3, ...) | `created_revision` |
| Duplicate | `duplicated` |
| Save as template | `created_from_quote` |

The quote deletion guard (`DELETION_CONFIGS.quote`, dependency
`quote_activity`, in `packages/core/src/config/deletion/index.ts`) only
ignored `created` and `updated`. Every revision and every duplicate was
therefore undeletable from the moment it existed, from the quotes list, the
quote detail page and `DELETE /api/v1/quotes/{id}`.

A second problem sits behind the first. Revising a quote moves the source
version to `superseded` (terminal) and revokes its client access links. If a
draft revision could be deleted with no other change, the family would be
left with no current version: the old version stays superseded, cannot be
revised again (only sent/rejected/expired/cancelled/accepted quotes are
revisable), and its client links stay dead.

## Goals

- A draft revision, a duplicated draft and a template made from a quote can
  be hard-deleted like any other draft.
- Deleting a draft revision discards it: the version it superseded returns to
  the status it had before the revision, and its client links work again.
- Real business history (sent, status changes, conversions, decisions) keeps
  blocking a hard delete exactly as today.

## Non-goals

- Deleting non-draft quotes. They keep the archive alternative.
- A public webhook / workflow event for the reinstatement (see Open Questions).
- Changing how revisions are created.

## Users and Primary Flows

1. MSP user revises a sent quote, decides against the revision, deletes the
   v2 draft. v2 is gone; v1 is back in the Sent tab, its email link opens the
   quote again, and v1 can be revised again later.
2. MSP user duplicates a quote, then deletes the copy. The delete succeeds.

## UX / UI Notes

No new UI. The quote's activity log shows a `revision discarded` entry on the
reinstated version (the timeline renders activity types generically).

## Requirements

### Functional Requirements

- FR1: The deletion guard ignores every origin activity type and `updated`.
  The list lives once, in `@alga-psa/types`
  (`QUOTE_ORIGIN_ACTIVITY_TYPES`, `QUOTE_DRAFT_LOCAL_ACTIVITY_TYPES`).
- FR2: `Quote.delete` reinstates the superseded predecessor when the deleted
  draft has a `parent_quote_id`, inside the delete transaction.
- FR3: The predecessor is found through its `superseded` activity whose
  `metadata.revised_quote_id` names the deleted draft, and only while it is
  still `superseded`.
- FR4: The restored status is the supersession activity's
  `metadata.previous_status` when it is a revisable status. Supersessions
  recorded before quote lifecycle events (2026-10-27) carry no
  `previous_status`; for those the latest of the predecessor's decision
  timestamps (`sent_at`, `expired_at`, `rejected_at`, `accepted_at`,
  `cancelled_at`) decides.
- FR5: The reinstatement goes through `transitionQuoteStatus` as a system
  transition, allowed only from `superseded` to a revisable status when
  `details.discardedRevisionQuoteId` is given, and writes a
  `revision_discarded` activity.
- FR6: Leaving `superseded` emits no quote lifecycle event: reinstating is not
  a new send or acceptance, so `QUOTE_SENT` / `QUOTE_ACCEPTED` workflows and
  webhooks must not fire again.
- FR7: Client access links revoked with reason `superseded` on the
  predecessor are restored. Links revoked for any other reason stay revoked.
- FR8: The UI action and the REST service pass the acting user, recorded as
  the reinstatement's actor.

### Non-functional Requirements

- Atomic: the delete and the reinstatement commit or roll back together.

## Data / API / Integrations

No schema change. New service `packages/billing/src/services/quoteRevisionDiscard.ts`;
new `restoreSuperseded` in `packages/billing/src/services/quoteAccessLinks.ts`.

## Security / Permissions

Unchanged: `deleteQuote` keeps its billing delete permission and quote read
check.

## Rollout / Migration

None. Existing stuck revisions become deletable on deploy.

## Open Questions

- Should reinstatement publish an event (for example `quote.reinstated`)?
  Webhook consumers saw `quote.superseded` and will not hear that the old
  version is current again. Adding one extends the public webhook vocabulary,
  so it is left to the captain.

## Acceptance Criteria (Definition of Done)

- Deleting a draft v2 succeeds and the v1 it superseded is back in its prior
  status with working links, and can be revised again.
- Deleting a duplicated draft succeeds.
- A quote with real history still refuses a hard delete.
- Unit and real-database tests in `tests.json` pass.
