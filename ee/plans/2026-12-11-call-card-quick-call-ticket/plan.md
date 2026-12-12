# Incoming-call card and quick call ticket (#alga-2026-0003510)

Everything a technician needs while on the phone: the card survives the answer, finds the right
person, links the call to a ticket, and offers one compact screen that creates the ticket, logs the
time and closes it.

All changes are **provider-neutral**. The card state machine, the payload builder, the claims table,
the auto-ticket policy and the quick form key on the canonical call model (`provider` +
`providerCallId` + number + direction), never on 3CX/Yeastar specifics, so the planned Zoom Phone
integration inherits every behaviour with no new UI work.

No customer names anywhere: this ticket number only.

---

## 0. Binding plan-review additions (A–L)

These came from the plan review and **win wherever they differ from the phases below**.

**A. A suppressed automatic ticket must never be lost.** Skipping the auto ticket while a claim is
pending is not enough: if the agent closes the tab, cancels, or the claim expires, that call would
end with no ticket. So hangup that finds a pending claim marks the call record
`auto_ticket_state = 'deferred'` (new column) and a re-check runs at the claim's expiry; explicit
cancel runs the same re-check immediately. The re-check creates the automatic ticket when the call
still has none and the policy still wants one. It is idempotent and safe against a late Save:
`autoCreateTicketForCall` now takes the call record `FOR UPDATE` and compare-and-sets
`ticket_id` only where it is still null, so exactly one ticket exists in every interleaving.

**B. The number+user+time fallback (3CX) must not swallow the next call.** A claim belongs to one
call. Besides provider/number/user, the claim carries `ring_at` and matching requires the call
record's `started_at` to sit inside `CLAIM_CALL_WINDOW_MS` of it (clock-skew tolerance included). A
claim is consumed once (`status` moves off `pending` under the same transaction). If two claims or
two call records are plausible, we do not guess: no suppression, the automatic ticket is created.

**C. Saving is several steps.** Ticket → call link → time entry → close. If a later step fails after
the ticket exists, the form stays open, shows the created ticket number and what failed, and retries
**only the remaining steps**. One idempotency key per form instance (`claim_id`) means a second
click or a retry can never create a second ticket: the claim already carries `ticket_id` and the
save switches to "use existing ticket". Save-and-close refused by close rules leaves an open ticket
and says why.

**D. Wrap-up.** An answered call's card stays after hangup even with no notes, until the agent
closes it or `WRAP_UP_IDLE_MS` (10 min) passes with no interaction. A call that rang here and ended
without being answered here (missed, or a ring-group colleague took it) closes as today — unless
notes were typed. If `ended` never arrives, the timer caps at `MAX_CALL_DURATION_MS` (4 h), the card
shows the call as finished, and the quick form never prefills hours of time.

**E. Several tabs.** The card shows in every tab. Close, notes, picked party and collapsed state
travel through a `storage` event, so tabs stay in step, and the claim is opened once per call: the
claim open is keyed on (tenant, provider, provider_call_id) with a unique index, so a second tab
re-uses the first tab's claim instead of creating one. Stored state holds customer names and notes,
so it is keyed by tenant+user, cleared on sign-out/identity change, and expires.

**F. The server never trusts ids from the browser.** Picked contact, client, ticket and claim are
re-checked for tenant **and** the agent's client access on every action. A number that matches
somebody the agent may not see yields `status: 'restricted'`: no name, and **no** "Create contact"
button (that would mint a duplicate) — the card says the caller could not be shown.

**G. Missed calls.** Do **not** simply drop `Math.max(1, …)`. An answered call under 30 s still
counts 1 minute. Only a zero-length or missed call gets no duration. Readers accept an empty
duration. No backfill of old rows.

**H. `auto_ticket_directions`.** `null` = all matched calls (today's behaviour), `[]` = none.
Re-checking all three boxes need not restore `null`. An outbound call placed with a ticket intent
keeps its current behaviour (the intent already files it on a ticket).

**I. The number link is not enterprise-only.** `/msp/call` works with no phone provider connected
and in every edition where tickets exist, so it is not mounted behind the (EE-only) incoming-call
surface. A ticket made from the link also writes a claim, so a tenant using the link together with
3CX/Yeastar still gets one ticket. The number is rendered back as text only and length-bounded.

**J. Registration.** `telephony_call_ticket_claims` and the new columns are registered in
`tenantTableManifest`, `tenantTableMetadata`, `tenantTableForeignKeys`, `migrations/utils/tenantDb.cjs`,
the tenant-deletion ordered list and the golden counts. Composite `(tenant, claim_id)` key,
Citus-distributed by tenant. Lifecycle: claims are kept by convention (auditable) on ticket delete
or merge, client merge and user deletion — `clientMergePlan` re-points `client_id`, and the sweep
purges claims older than `CLAIM_RETENTION_DAYS` (7). `OPERATIONAL_WRITE_TABLES`: the claim is
written by the same agent action that creates the ticket, which is already refused for a read-only
co-managed workspace; the claim insert is therefore best-effort and the table follows the
`telephony_call_intents` precedent of staying off the positive list, so opening the form stays a
read.

**K. Locales.** Every new string lands in all 11 locales (de, en, es, fr, it, nl, pl, pt, sv, xx,
yy) for every namespace touched (`msp/core`, `msp/integrations`, `common`). `package-lock.json` is
dirty from slot provisioning and is not committed.

**L. One commit series per phase**, each verified before the next. Race tests run against the slot's
real database. Browser check covers ring → answer → notes → navigation → reload → hangup → save, a
second call during the first, an ambiguous number, and the link signed out. The Temporal worker and
hocuspocus:1234 must run in the slot or the card never appears — a setup problem, not a product bug.

---

## PHASE 1 — Card lifecycle + auto-ticket suppression (scopes 1 + 4)

### 1.1 Per-call state machine

`packages/notifications/src/hooks/incomingCall.ts` keeps a **list** of entries, identity
`provider + callId`:

| event | from | to |
| --- | --- | --- |
| `ringing` | — | `ringing` (dropped when older than `INCOMING_CALL_MAX_AGE_MS`) |
| `connected` | `ringing`/absent | `connected`, `connectedAt` stamped, payload kept |
| `ended` | `connected` | `wrapUp` (D: kept even with no notes) |
| `ended` | `ringing` | removed, unless notes were typed → `wrapUp` |

Stale-ring expiry applies only to `ringing`. A second ring during an active call is appended, so the
first card is never evicted. `IncomingCallPayload` grows `provider`; the Yeastar handler stops
borrowing the 3CX event type.

### 1.2 Persistence and several tabs

`useInternalNotifications` persists the list (payload, notes, collapsed, picked party, claim id) to
`localStorage` under `alga.telephony.incomingCalls.<tenant>.<userId>`, restores on mount, and listens
for `storage` so every tab stays in step. Entries expire by `receivedAt`; the key is cleared when the
identity changes or the socket reports `unauthorized` (sign-out). The 60 s auto-close stays for pure
rings and is dropped once connected; wrap-up uses `WRAP_UP_IDLE_MS`.

### 1.3 Card UI

Running timer from `connectedAt` (capped, D), notes textarea, collapse/expand with keyboard and
`aria-expanded`/`aria-controls`, explicit close, confirmation before discarding non-empty notes.
Cards stack bottom-right.

### 1.4 Claims and the race

New migration `create_telephony_call_ticket_claims`:

```
tenant, claim_id, provider, provider_call_id (nullable), phone_number_e164,
user_id, contact_id, client_id, ticket_id (nullable),
status pending|linked|cancelled|expired, source card|link,
ring_at, created_at, expires_at (+30 min), settled_at, updated_at
primary key (tenant, claim_id)
unique (tenant, provider, provider_call_id) where provider_call_id is not null and status = 'pending'
```

Plus `telephony_call_records.auto_ticket_state` (`null|deferred|done|skipped`).

Writes: opening the quick form / New ticket inserts (or re-uses, E) a pending claim; saving sets
`ticket_id` + `linked`; cancel sets `cancelled` and triggers the re-check (A).

Reads: `ingestCanonicalCall` resolves an inbound claim exactly like `resolvePendingCallIntent` —
exact `provider_call_id` first (Yeastar), else a *single* unambiguous claim by number + window (B,
3CX hashes its ReportCall id) — and stamps `ticket_id` at insert.
`autoCreateTicketForCall` locks the record `FOR UPDATE`, skips when an unexpired pending claim
matches and records `deferred`. The re-check (fanout job `sweep-telephony-deferred-auto-tickets`,
plus the inline call on cancel) creates the ticket for any deferred record whose claim is no longer
pending and that still has no ticket.

### 1.5 Tests

Reducer: ringing, connected, ended, second call, stale events, reload restore, notes retention,
cross-tab merge. DB: card-first, hangup-first, hangup-mid-form, duplicate hangup delivery, cancel
re-check, two calls from one number ten minutes apart with a hand-made ticket for the first (B).

---

## PHASE 2 — Find the right person, link to a ticket (scopes 2 + 3)

`createIncomingCallLookups` / `buildIncomingCallPayload` move from `packages/jobs` into
`packages/telephony/src/services/incomingCallPayload.ts` (shared, provider-neutral). The payload
carries `match.candidates` for ambiguous numbers, and candidates/tickets/interactions are filtered
by the target agent's client access via `resolveReadableScope`, so the broadcast never contains a
record the agent could not open. A number that matches only invisible records broadcasts
`matchStatus: 'restricted'` (F).

Card: candidate picker for ambiguous numbers (picking reloads contact/client/tickets/interactions
for that party through a server action and persists the choice on the claim, which is what the
journaled call links to); a search field over contacts, clients and tickets through the existing
`searchAppTypeaheadAction`, up front when unmatched/ambiguous/restricted and behind "Not this
person?" when matched; "Save this number to the contact" as an explicit button on the existing
contact update path; "Link to existing ticket" writes the claim with `ticket_id` so the interaction
and notes land there.

---

## PHASE 3 — Quick call ticket form + softphone link (scopes 5 + 6)

`QuickCallTicketForm` (compact, one screen) is composed at server level so telephony keeps no static
import of tickets/scheduling: client + contact prefilled, title, description seeded with the card
notes, board/priority/status pickers, assigned-to defaulting to the current user, a time-entry
section prefilled from talk time (editable) rendered only with `time_entry:create`, Save and
Save-and-close. It calls the existing `addTicket`, `saveTimeEntry` and `updateTicketWithCache`
(close status → `enforceTicketCloseRules`) — no second ticket-creation path. Step-wise retry and the
single idempotency key per C.

`/msp/call?number=…&callId=…&direction=…&provider=…`: sign-in enforced by the msp layout (returnTo
preserved); the number is parsed tolerantly (a raw `+` arrives as a space → restored when the rest is
digits; malformed rejected; `anonymous`/empty → unknown-caller UI; length bounded); resolved with
`matchCallParty`; renders the same form with the candidate picker / search. Strictly read-and-prefill:
a GET writes nothing. Settings gain a "Softphone link" card with the URL template and a copy button,
visible with no provider connected (I).

---

## PHASE 4 — Auto-ticket call-type policy + smaller fixes (scopes 7 + 8)

`telephony_providers.auto_ticket_directions jsonb null` — `null` = all matched calls (no backfill,
existing tenants unchanged), `[]` = none (H). Provider state readers/writers expose it;
`runTelephonyAutoTicketTail` receives the ingested call's direction and filters
answered-incoming / missed / outgoing; the 3CX, Yeastar and Teams settings cards grow three
checkboxes under the existing toggle.

Smaller fixes:

- card interactions become buttons that open the interaction in a drawer the provider mounts itself
  (the shell sits above `DrawerProvider`);
- missed-call duration: the 1-minute floor applies only to an answered call with a non-zero
  duration; missed/zero-length journals no duration, the Teams mapper emits `0` for missed, and the
  quick form never prefills time from a missed call (G);
- `CallLink`: distinct recognizable icons per provider, collapsing into one call button with a menu
  when several are enabled; the button is disabled while a call is in flight and briefly after
  success;
- ticket phone: `getConsolidatedTicketData` attaches the contact's phone numbers (default first) and
  resolves the client's default-location phone for the fallback; `TicketProperties` and
  `ticketCallPhone` show the contact's number first and label whose number it is.

---

## 0b. Code-review round (M–R)

Found by the code review of the first implementation; these win over anything above.

**M. A claim's call id is a *card* id until proven otherwise.** Addition B's number+window fallback
excluded claims that carry a `provider_call_id`, which made it dead for 3CX: the card claims with
the PBX's live call id, while the ledger's id is a sha256 of the finished call, so neither the exact
lookup nor the fallback could match and the automatic ticket duplicated the technician's. Matching is
now one shared rule (`claimMatchesCall`, pure and unit-tested): exact `provider_call_id` first;
otherwise number + `CLAIM_CALL_WINDOW_MS`, *including* claims that carry a call id — unless that id
is some other call's ledger id, in which case the claim belongs to that call. A claim opened with no
provider (`manual`, the softphone link) matches whichever provider journaled the call, so addition
I's "the link still gets one ticket" actually holds. The same rule, read from the other end
(`findCallRecordForClaim`), is how the quick form and "Log this call here" find the ledger row —
which also gives "link to ticket" the call window it was missing.

**N. The quick form's time entry needs a service.** A commercial time entry without one is refused
(`serviceRequiredForTimeEntry`), so the screen resolves the client's/tenant's configured default
exactly as the ticket time dialog does, offers the hourly catalog as a picker, and says "choose a
service" *before* writing anything rather than creating the ticket and losing the minutes. A seat
(operational) principal is offered no service at all, since a commercial field on its entry is
rejected by the write core.

**O. Statuses belong to a board.** The form loads the selected board's statuses
(`getTicketStatuses(boardId)`) instead of `getTicketFormData().statuses`, which is always empty, and
takes the closed status for "Save and close" from that same set — a tenant-wide "first closed
status" belongs to another board and is refused by `updateTicketWithCache`.

**P. One owner of the stored cards per tab.** Every `useInternalNotifications` instance hears the
ring, and a `storage` event never fires in the document that wrote it, so the bell's noteless copy
could overwrite the live one and a reload would come back without the typed notes. Only the surface
that renders the cards persists them (`ownsCallCards`); other instances reduce in memory only.

**Q. No card for an outgoing call.** The card now *stays* through `connected`, so a provider that
suppresses the ring for the dialling extension (Yeastar click-to-call) but still reports the answer
would raise a nameless in-call card on the technician's own screen. The Yeastar mapper emits nothing
for an outbound call, and the reducer only creates a card from `connected` when the payload says who
is calling.

**R. Opening the link writes nothing, including no claim.** The claim is opened when the technician
asks for the screen (the card's "New ticket", or picking the caller in the link's party picker —
`claim=1`) or at their first edit of the form, never in a mount effect: a GET that writes a claim
would also defer that call's automatic ticket for half an hour. Per-call-kind automatic tickets also
reach Teams Phone, so scope 7's "separate options per provider" holds for all three.

---

## 0c. Second code-review round (S–Z)

Found by the review of the M–R implementation; these win over anything above.

**S. The hangup-first order was still writing two tickets.** The claim was the only place the save
path looked for an existing ticket, and a claim opened *after* the automatic ticket exists carries
none — so "New ticket" on the wrap-up card created a second ticket, and `attachClaimTicketToCall`
then quietly filed the notes on the automatic one. The claim now adopts the ticket already on its
journaled call (`findCallTicketForClaim`), both when the screen opens — which is what makes it open
as "this call already has a ticket" — and again immediately before the ticket is written, because
the hangup may land while the technician types. The read takes the call record `FOR UPDATE`, so a
tail that is mid-creation is waited out rather than read as "no ticket yet". Exactly one ticket per
call in both orders, locked in against a real database.

**T. "Link to this ticket" was dead for any ticket with call history.** A claim was treated as
consumed as soon as *any* call record carried its ticket — and a ticket worth linking a call to
usually has calls on it already, so ingestion skipped the claim, the automatic ticket added a
second one and the call never reached the ticket the agent chose. Consumption is now decided by the
shared match rule (`claimAlreadyFiled`): only a call the claim itself matches (same caller, inside
the window) counts, which still stops the next call from that number from being filed on this
one's ticket.

**U. The agent's pick has to reach the journal.** `setCallTicketClaimParty` had no caller, so
correcting who is on the phone after a claim was opened left the call filed on the old party.
Picking a party now writes it to the agent's own pending claim, which is what ingestion reads to
attribute the call and its interaction. A pick never *opens* a claim: choosing a caller is not a
promise to write a ticket, and opening one would defer that call's automatic ticket for half an
hour.

**V. Priorities belong to a board as much as statuses do.** The quick screen offered the tenant's
whole priority list and defaulted to the first one, so a tenant whose default board is ITIL (or
whose first priority is of the other family) could not complete the form at all: the ticket path
refuses the mismatch. It now filters through `filterPrioritiesForBoard` and defaults through
`getBoardDefaultPriorityId`, the same helpers every other board-aware picker uses, and re-picks
when the board changes.

**W. A deferred Teams Phone call was re-checked against the 3CX row.** `telephonyAutoTicketDeps`
fell through to 3CX for any provider but Yeastar, so the Teams Phone policy — and the toggle itself
— came from a provider the tenant may not have connected. It now reads the Teams row for
`teams-phone`.

**X. A hand-made link settles the deferral.** `linkTelephonyCallToTicket` (the calls panel) stamped
`ticket_id` without touching `auto_ticket_state`, leaving the call 'deferred' for ever. It now
settles to 'skipped' unless the automatic ticket really did run ('done'). `auto_ticket_state` is
also on `TelephonyCallRecordRow` now, so every reader is typed.

**Y. `/msp/call` is ruled on per product.** A page on disk with no `RouteRule` rides the product
fallback, which decides reachability silently. The quick call screen belongs to telephony, so it
follows the telephony settings: allowed for `psa`, `not_found` for `algadesk` and `co_managed`. It
is reached by a phone system's link and the card, never the sidebar, so it is documented as
intentionally unlinked.

**Z. The pinned contact-phone contract follows the rule into the resolver.** T026 pinned the phone
expression inside `TicketProperties.tsx`; the rule moved into `resolveTicketCallPhoneWithSource`,
shared with the bento layout. The contract now pins the resolver's contact-then-client order and
that *both* surfaces ask it, which is what it was protecting. The unexpected-throw path on the
quick screen also shows a translated sentence instead of `error.message`.

---

## 0d. Third code-review round (AA–AD)

Found by the review of the S–Z implementation; these win over anything above.

**AA. The quick screen could never log time, so it could never close either.** The payload handed
to `saveTimeEntry` left out `created_at`/`updated_at`, which `saveTimeEntryParamsSchema` requires;
`validateData` threw a `ZodError`, no branch of `timeSheetActionErrorFrom` matched it, and the
throw escaped the action — so the default path (minutes prefilled from talk time, an ordinary
technician who may log time) created the ticket, settled the claim, then showed "The call could not
be saved." with no ticket number. The stamps are now sent, as every other caller sends them, and
the step is pinned against the *real* schema rather than a restatement of it. The time and close
steps also no longer let an unexpected throw escape: the ticket exists, so the result says which
step failed and names the ticket, per C.

**AB. The sheet was resolved by the wrong rule, in the wrong zone.** The work date came from
`toISOString()` (UTC, not the technician's day) and the query asked for `end_date >= workDate` and
took `.first()` with no ordering — but time periods are half-open `[start_date, end_date)`, so on
the first day of a period the one that just *ended* also matched and an unordered row won. Both
now match the write core: the day comes from `resolveUserTimeZone` + `workDateInTimeZone`, and
which period covers it is decided by the shared `periodForWorkDate`. The query deliberately admits
both neighbours at a boundary so the shared rule, not row order, picks.

**AC. "Not this person?" was thrown away by the quick screen.** The route resolved the party from
the number first and only honoured the handed-over `contactId`/`clientId` when the number matched
nothing — exactly inverting the one case the ids exist for. Who the screen is about now lives in
`resolveQuickCallParty` (packages/telephony, tested there): a named party wins over the match, a
handover naming somebody unreadable resolves to nobody rather than falling back to the match the
agent rejected, and everything still goes through the scoped lookups.

**AD. `saveQuickCallTicket` had no test at all.** The one module that sequences ticket → call →
time → close is now covered (`server/src/test/unit/telephony/quickCallTicketSave.test.ts`): the
payload against the real save schema, the period rule at a boundary and across a timezone, pg's
`Date` columns, a missing period, a throwing time step and save-and-close. Also keyed the last
English strings on these paths (`Forbidden`, a pass-through throw message, the interaction
dialog's `error.message`).

---

## 0e. Fourth code-review round (AE–AI)

Found by the review of the AA–AD implementation; these win over anything above.

**AE. The claim never carried the call's ring time, so suppression stopped after five minutes.**
Items B and M say a claim is matched to its call by `provider_call_id` when the provider can give
the card one, and otherwise by number plus `|ring_at − started_at| ≤ 5 min`. 3CX can never take the
exact path (its ledger id is a hash of the finished call) and a softphone-link claim has no
provider at all, so for them the window is the only route — and nothing populated `ringAt`:
`buildQuickCallHref` had no parameter for it, so `openCallTicketClaim` stored `now`, the moment the
screen opened. A technician clicking "New ticket" seven minutes into a call, or writing it from the
wrap-up card item D keeps alive for ten, therefore got the automatic ticket *and* their own — notes
and time on one, the call record and its interaction on the other. The card now passes
`entry.receivedAt`, the route reads it back through `parseQuickCallRingAt` (bounded: clock skew
ahead, a stored card's lifetime behind), the candidate picker carries it through a pick, and the
form falls back to the stored card's ring time for a link that arrived without one. The window is
clock-skew tolerance again, not a deadline for the technician.

**AF. A claim's party was taken from the browser unchecked.** Ingestion files the call — and the
interaction it creates — on the claim's contact and client with no acting user left to ask, so
`openQuickCallClaim` writing the ids it was handed skipped the read scope item F requires (the card
action already honoured it). A save that re-uses an existing ticket never reaches `addTicket`'s own
create guard either. Both now resolve the party through `authorizeCallParty`
(`server/src/lib/telephony/callPartyScope.ts`, shared with the card action): absent or unreadable
is refused in the technician's language, and a contact brings its own client so a mixed pair cannot
smuggle one in.

**AG. A retry filed the notes twice.** After a failed time or close step the claim carries the
ticket the attempt just made, which is indistinguishable from adopting the automatic one — so the
notes went up as a comment again, beneath the description they had already seeded. The save now
takes the steps the earlier attempt reported finishing and re-runs only what is left, which is what
item C promised.

**AH. Two privacy leaks in the card's own state.** The discard-notes confirmation lives in the
card's body, which a collapsed card hides, so the second click of the header's X dropped typed
notes with nothing shown or announced; asking now opens the card. And stored cards — caller names
and notes — were cleared only on the socket's `unauthorized`, leaving them under the previous
user's key for up to twelve hours after an ordinary sign-out (item E says sign-out/identity
change): an unauthenticated session now forgets them, and whoever mounts the card surface sweeps
every stored list that is not its own.

**AI. Two smaller agreements.** `attachClaimTicketToCall` re-pointed the call's interaction with no
`whereNull` guard where the automatic path has one, so an interaction a human had filed elsewhere
could be dragged back; both paths now agree. The dead `currentIncomingCallEntry` view and the
`resolveTicketCallPhone` wrapper (test-only callers) are gone.

## 0f. Fifth code-review round (AJ–AL)

Found by the review of the AE–AI implementation; these win over anything above.

**AJ. The ticket page's phone fix spent a statement the hot-path budget had already counted.**
`getConsolidatedTicketData` is the `ticket.open` step of the committed query budget
(`server/src/test/contract/hotPathQueryBudget.json`, 30 statements, asserted for equality on every
PR), and the contact's phone rows were read in a sequential round trip of their own on the hottest
page in the product. They now ride along on the contact read as a scalar projection
(`contactPhoneNumbersForEntityQuery`, jsonb_agg ordered default-first), the same shape the display
tags already use on that query, with the tenant bound *inside* the subquery so Citus keeps it
single-shard. No statement added, so the committed budget needs no re-record, and a contract test
pins the shape against the next edit.

**AK. The enterprise twin of the tenant-table golden was left stale.** The shared golden moved
649 → 650 for `telephony_call_ticket_claims`, but the EE manifest is
`['service_principals', ...shared]`, so its own count had to move 650 → 651. Nothing in CI runs
`temporal-workflows` (it is outside the nx affected lane), so the test that guards EE tenant-deletion
order would have rotted silently.

**AL. Item D's "never prefills hours of time" was only half built.** A card whose `ended` never
arrived stays `connected` with its timer at the 4 h ceiling, and the quick form prefilled a billable
time entry from it: 240 minutes, by default, on the exact failure item D was written for. The rule
is now one named helper the form calls (`incomingCallTimePrefillMinutes`: nothing from a call that
never connected and nothing from a timed-out card), and the card itself reads "Call ended" with the
wrap-up icon once the timer caps, instead of claiming the technician is still talking.

**Left as accepted trade-offs** (raised as non-blocking; each would cost more than it buys here, so
they are written down rather than half-fixed): claim↔call matching still ignores `direction`, so an
outbound call-back inside the five-minute window can consume an inbound claim — a stricter rule
would break the softphone link, whose `direction` parameter is optional and whose claims therefore
default to inbound; the claim the quick screen opens is not patched back onto the card entry, so a
party pick made *after* "New ticket" reaches the claim only through the form; a successful save
leaves the card's notes in place, so dismissing it still offers the discard warning; and the claim
sweep is registered with the telephony jobs, which are Enterprise-only, so a CE tenant using the
softphone link keeps its settled claim rows (item J's retention promise holds on EE only — moving a
telephony job into the CE scheduler is a bigger decision than this ticket).

---

## 0g. Sixth code-review round (AM–AQ)

Found by the review of the AJ–AL implementation; these win over anything above.

**AM. The quick call screen could not be saved by a technician without `time_entry:create`.** Their
time section is not rendered, but the minutes prefilled from the card's talk time were submitted
anyway: `addTicket` succeeded, step 3 refused the time, and "Save and close" never reached the
close — with no visible input to zero. How many minutes a save sends is now one named rule,
`quickCallMinutesToLog` (0 for a technician who may log none, 0 for minutes an earlier attempt
filed, non-negative and rounded as the action rounds), and the prefill plus the initial state are
gated on the same permission, so no state exists that the form cannot show. The save action stays
strict about minutes it is handed — the other half of the contract, and pinned by its own tests.

**AN. A caller with no client of their own was reported as a caller out of reach.**
`resolveQuickCallParty` collapsed "no client resolved" into "nobody", so /msp/call told a technician
they had no access to a contact sitting named on their card (`contacts.client_id` has been nullable
since the initial schema). It now reports its outcome — `resolved | restricted | clientless |
unidentified` — and the route passes that through instead of reading "a party was named" as "a party
was refused". The picker keeps the clientless caller's name, asks only for the client, and carries
the contact through the pick so nobody is asked for twice.

**AO. The loser of a claim race was left holding no claim at all.** `openCallTicketClaim` read
before it inserted, so two tabs (or two agents of one ring group) pressing "New ticket" in the same
instant both read nothing and both inserted; the loser hit the pending-call unique index and its
caller turned the failure into success with no claim — then minted a second, unlinked ticket, the
one thing claims exist to prevent. The loser now re-reads and joins the winner's claim, keeping the
party that claim already carries; anything that is not that one conflict still fails.

**AP. The card's "log this call on that ticket" wrote with a reader's rights.** The card's search
offers any ticket the agent may *read*, which is more than the tickets of the client the call is
attributed to, and linking authorized only `read`. Two consequences, fixed in turn: a journaled call
attributed to client A could be re-pointed onto client B's ticket (the interaction then hangs on a
ticket its own client cannot reach, and is hidden from everyone who can open the ticket) — so the
card now refuses that with the same sentence the call list's own link path uses, decided on the very
row it would later stamp, one lookup answering both; and the two writes a link makes (the call's
`ticket_id`, its interaction's) are exactly what `linkTelephonyCallToTicket` has always demanded
`ticket:update` for, so the card demands it too, with its own keyed refusal in every locale.

**AQ. Three smaller agreements.** `TelephonyProviderRow` had not been given
`auto_ticket_directions`, so the column existed in the database, the migration, the readers and the
writers but not in the shape they are typed by. `setAutoTicketDirections` is now required on the
provider adapter rather than optional, which deletes the unreachable (and unkeyed, untranslated)
"this provider does not offer per-call-type automatic tickets" refusal: a future provider without a
per-kind policy is a compiler question, not an English sentence on a translated settings page. And
the three-card cap dropped the *oldest* card when every card carried notes, which discarded what the
agent had typed with no warning and nothing to copy it from — item E's promise. It now retires the
oldest untouched card (a wrap-up first), never the one that just arrived, and keeps a fourth card
rather than throwing away notes; the list shrinks again as the agent closes them.

---

## Out of scope

New phone providers; answering calls from AlgaPSA where the PBX has no API for it (Yeastar); call
recording changes; the mobile app.

## Operator actions

None. No production mutations are part of this plan.
