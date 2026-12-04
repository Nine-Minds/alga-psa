# Cadence integration

The historical Git metadata blocker is resolved. Integration preserves the
existing branch and its two-parent merges; no branch rebuild or snapshot merge
replaced that history.

The reviewed result retains main's per-line pricing schedules, atomic Quick Add,
shared quote-to-contract builder, explicit preset frequency approval, simulator
cadence normalization, and hourly minimum/rounding defaults. Cadence decisions
remain in the shared policy and conversion helper. Engine amount calculation and
the excluded REST client-cycle writer remain unchanged.

The earlier read-authorization coverage failure is repaired. User-reachable
calendar reads from line semantics, service/configuration edits, pricing edits,
REST copies and attachments now check the owning/assigned client's scope before
reading its schedule. The wizard save uses its existing scoped cycle lookup.
No new authorization exemptions were added; stale exemptions were removed.
The coverage contract passes all five tests, including the repository-wide
reachable-read check. Focused scope tests cover both owner and assignment
checks and refusal before reading client calendar data.

[REVIEW_ABC.md](REVIEW_ABC.md) records the current review fixes and verification.
[PR_BODY.md](PR_BODY.md) describes the final behavior, API compatibility impact,
operator-provided exposure findings and known limitations.
