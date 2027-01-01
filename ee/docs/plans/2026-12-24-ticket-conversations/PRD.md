# PRD: Ticket conversations

- Slug: `ticket-conversations`
- Date: 2026-12-24
- Status: Draft for captain review
- Customer request: ticket alga0002336
- Rollout flag: `ticket-conversations` (new, dedicated; see section 10)
- Companion: [DESIGN.md](DESIGN.md) holds the contracts. [SCRATCHPAD.md](SCRATCHPAD.md) holds the evidence and what this plan replaces.

This plan starts fresh on `main` as of 2026-12-24. It replaces every earlier ticket-conversations plan, branch and card. Where an older document disagrees, this one wins.

## 1. Problem

A ticket often carries several exchanges at once: replies to the customer, emails with a vendor, and an internal discussion about what to do. Alga gives a ticket one stream, so technicians email vendors from outside the ticket or open a second ticket to hold the thread. The history splits, replies land in the wrong place, and forwarding a long chain risks exposing internal notes.

## 2. What we are building

A technician can open named conversations beside the ticket's main stream. Each one has its own participants, audience, drafts and email thread. A vendor's reply returns to the conversation it answers. Useful content moves between conversations only when a person reviews it and sends it.

### Goals

1. A ticket with no named conversations looks and behaves exactly as it does today.
2. The audience of every message is stated in words before it is sent.
3. A vendor reply lands in its own conversation, or is held for review. It never lands in the customer's stream by guesswork.
4. Nothing reaches an outside party without a person reviewing the exact recipients, text and files.
5. AI is optional, sees only what the audience it writes for may see, and never sends anything.

### Non-goals

- Named conversations on opportunities or projects, and a vendor or external-party record. The engine is owner-neutral so a later plan can add both.
- Named conversations on tickets shared between two tenants (co-managed workspaces). Section 9 defines the seam.
- Additional portal-visible conversations. The portal keeps showing the main stream only.
- Changing a conversation's audience after creation. To widen access, share the messages that should move.
- Vendor logins, SMS or Teams transports, per-person restricted conversations, joint drafts, scheduled sends in named conversations, and autonomous AI sending.

## 3. Core model

**The main stream is not a conversation record.** It is every thread whose `conversation_id` is NULL. It keeps today's tabs, audience picker, composer, email, SLA, scheduling, status picker, time logging and portal behaviour. There is no default container, no backfill and no migration of history.

**A named conversation** is a row in `conversations`, attached to an owning record (`ticket` in this plan). It has a name, a kind, an audience and an Open or Done state. Threads that belong to it carry its id.

| Kind | Who can read it | How a message leaves | Edition |
| --- | --- | --- | --- |
| `internal` | Your organization, or your organization plus the client's seat technicians | Post. Never emails anyone outside. | Community |
| `email` | Same choice of audience | Send, after review, to explicit recipients | Pro |

An `email` conversation is not limited to vendors. A technician can address one to anyone, including a customer's manager. That covers "a new conversation directed at the customer" without a second portal thread.

**Audience** uses the existing content-audience engine (`shared/lib/contentAudience.ts`). Named conversations use `organization_private` (the default) and `shared_it`. They never use `requester`, because that is the main stream. `shared_it` is offered only when the ticket's client has a live seat arrangement.

**One exclusion rule protects every older reader.** Ticket stream, portal, search, comment email, exports, REST and mobile read only threads with a NULL `conversation_id`, through one shared SQL helper.

## 4. Users and flows

1. **Technician, ordinary ticket.** Nothing changes. The only addition is a **New conversation** action.
2. **Technician working with a vendor.** Creates an email conversation, enters recipients, writes, reviews exactly what will go out, and sends. The vendor's reply appears in that conversation.
3. **Technicians conferring.** Create an internal conversation, post, mention a colleague, and mark it Done when settled.
4. **Seat technician.** Sees and posts in `shared_it` conversations on their own client's tickets. Never sees private ones, including their names and counts.
5. **Technician relaying an answer.** Shares a vendor's message into the main stream as an editable draft, edits it, then sends it the normal way.
6. **Technician catching up.** Asks AI for a recap or next steps inside an internal conversation, or turns a whole conversation into a draft for another audience.
7. **Mailbox administrator.** Reviews replies the system would not place, and releases each into the right conversation once.

## 5. Navigator and screens

```
Conversations
  > Ticket               customer replies and internal notes
    Vendor: case 4471    email, your organization      2 new
    Escalation notes     internal, your organization   draft
    + New conversation
    All activity
```

- The navigator appears once a ticket has a named conversation the viewer can read. Before that, only the **New conversation** action shows. This avoids a one-row list on every ticket.
- Selecting **Ticket** shows today's stream and composer, unchanged, in both Entry and Grid layouts.
- Selecting a named conversation shows its messages, a heading with name, audience and kind in words, and its own composer.
- **All activity** is a read-only chronological view across every conversation the viewer can read, with each entry labelled. Reply opens the source conversation.
- The selection lives in the URL: `?conversation=<id>`, `?conversation=all`, and `#comment-<id>` for a message. Back and forward work. Embedded drawers keep the selection in memory.
- An unreadable or unknown id shows one neutral "not available" message that reveals nothing.
- Narrow layouts replace the list with a labelled selector.
- Use existing Alga components, currency-free and ID-free display, translated strings, stable element ids and keyboard conventions.

## 6. Messages, drafts and files

- **Drafts** are private to their author, saved automatically per conversation, and survive reloads. Post or Send consumes exactly the revision the author saw. Retrying returns the original result.
- **Files** use the owner-qualified file engine already in `packages/conversations`. Conversation files never become ticket documents.
- **Edit, delete, reactions and mentions** follow the rules that apply to comments today. Mentions notify only people who can read the conversation.
- **Side effects.** A post or send in a named conversation does not change response state, first response, SLA clocks, ticket status or bundles. The status picker and time logging stay on the main composer.

## 7. Attention

- Each named conversation tracks what each viewer has read. Opening one never clears another.
- Followers, current assignees and mentioned users are notified through the existing in-app and email channels. Access is checked again at delivery.
- Posting or creating makes the author a follower. An explicit unfollow sticks, including for assignees.
- Notification emails link to the exact message and carry no reply token, so replying by email cannot misroute.
- A conversation is Open or Done, independent of the ticket. An outside reply reopens it. Internal posts and automated mail do not.
- Closing a ticket warns about open email conversations and never blocks.
- Drafts, AI output and automated mail never notify.
- The main stream gets no unread badge in this plan. Computing one would add work to the busiest screen.

## 8. Email conversations (Pro)

### Sending

- The sending mailbox is chosen at creation, belongs to the ticket's tenant, and must be able to receive replies. A tenant with no receiving mailbox cannot create an email conversation and is told why.
- **Review** shows the exact From, To, Cc, subject, body and files. If anything changes before Send, the draft is kept and a new review is required. There is no Bcc.
- Each send happens at most once. If the outcome is unknown, the message says so and a person decides whether to retry.
- Each conversation keeps its own email thread. Ticket history, the customer's messages and other conversations are never added.
- Reply-all defaults come from the latest accepted reply. New addresses are highlighted. Correspondents never become contacts, users or watchers.
- Seat technicians can read `shared_it` email conversations. They cannot send from the MSP's mailbox.

### Receiving

- A reply is matched by reply token, by Message-ID references we issued, or by references to a reply we already accepted, always within the receiving mailbox. All evidence must agree. Subject lines and ticket numbers are never evidence.
- A new colleague who replies on the thread is accepted when the evidence and sender authentication hold.
- Bounces and automatic replies are recorded and marked automated. They raise no attention.
- Anything uncertain is quarantined. It does not touch the ticket's main stream.

### Held replies

Main already has an inbound quarantine table, admin queue and notifications. This plan extends that queue. It does not add a second one.

- A quarantined conversation reply keeps its original message so it can be released.
- An administrator with `ticket_settings:update` picks a destination conversation on the same mailbox and releases the reply once, or dismisses it.
- A reply that failed sender authentication can be read and dismissed, not released.

### Closed tickets

A new board option, **Apply the reopen policy to email conversations**, is off by default. When it and the board's existing reopen option are both on, the existing cutoff, status, acknowledgment and rate rules apply. Past the cutoff, a linked follow-up ticket is created with an equivalent conversation. Bounces and automatic replies never create one; they are recorded in the conversation they answer. When it is off, the reply lands in its conversation and the ticket stays closed.

### Workflow event

`TICKET_CONVERSATION_MESSAGE_ADDED` fires for every published message in a named conversation. It carries ids, kind, audience, direction and author type. It does not carry the name or body, because a workflow may be visible to people who cannot read the conversation. "Vendor replied" is a filter: kind `email`, direction `inbound`.

## 9. Sharing, AI and co-managed

**Sharing (Community).** From any message, choose a destination: the main stream or a named conversation. The result is an editable private draft in plain text, with files unselected. Publishing makes a snapshot. Later edits to the source do not follow it. Only people who can read the source see where it came from. An existing draft is never replaced without confirmation.

**Ask AI (Pro).** A composer mode in internal conversations. It lists the conversations it will read and lets the technician narrow them. A source is used only if everyone who can read the answer could read the source. Questions and answers are stored in the conversation, with the answer attributed to AI. No tools, no sending.

**Synthesis (Pro).** Turn one whole conversation into a draft for a destination chosen beforehand. The full source is used, in segments if it is long, or the action says it cannot be completed. Nothing is silently cut. The draft is private until a person sends it.

**Tickets shared between tenants.** Named conversations cannot be created on them yet, and the partner tenant's readers exclude named conversations. The ticket adapter asks a registered access provider for authority, and native tickets use the built-in one. A later plan registers a co-managed provider from `ee/`, after the co-managed boundary move.

## 10. Edition, gating and rollout

- **Community:** containers, internal conversations, drafts, files, navigator, attention, sharing, REST and the workflow event.
- **Pro, all under `ee/`:** the `email` kind and its tables, inbound matching, quarantine release, the board option, Ask AI and synthesis. Their migrations go in `ee/server/migrations`. Community keeps inert registration points and has tests that prove they are inert.
- **Flag.** The `ticket-conversations` capability already exists on main but reads `release-v2-0-feature`. Tenants targeted during the 2.0 rollout may still have that flag, and would see half-built screens. The first slice moves the capability to its own flag.
- **Starting versus serving.** The flag controls starting something new. A tenant that already has a named conversation keeps reading it, and keeps receiving replies, after the flag goes off.
- **Kill switch.** `FORCE_CAPABILITIES=ticket-conversations:off` hides everything, keeps the data, and quarantines conversation replies. They must not fall through to native handling, which could publish a vendor's mail to the customer.
- **First tenant:** Nine Minds' own. Watch for 24 hours before the next.

## 11. Compatibility rules for every slice

1. Main stays releasable after any slice merges alone.
2. Migrations only add. No backfill, no triggers on existing tables, Citus-safe, dated after the newest on main.
3. Tenants without named conversations run no extra statements on `ticket.open`, `comment.add`, `portal.ticketView` or inbound replies. The hot-path budget file proves it.
4. Every new table is registered for tenant scope, export and deletion in the slice that creates it.
5. Do not refactor the existing ticket composers. Named conversations have their own.

## 12. Risks

- **A reader is missed** and shows named content. One helper, a contract test that lists every `comment_threads` reader, and a journey test covering each surface.
- **Pro code in worker processes.** Inbound mail also runs in the email service and Temporal worker, where `@enterprise` may resolve to Community stubs. The inbound slice must prove registration in each runtime. The co-managed boundary plan needs the same Enterprise composition root; whichever lands first builds it.
- **Merge pressure.** `processInboundEmailInApp.ts` and the ticket screen change weekly. Keep hunks small and behind seams.
- **Open security work** on comment, reaction and attachment authorization touches the same paths. Build on whichever lands first and do not copy the older checks.

## 13. Suggested slice order

Guidance for the breakdown, not a contract.

1. Dedicated flag and edition terms for the capability.
2. Container table, thread column, exclusion helper and every older reader.
3. Internal conversation reads and writes, files, REST, tenant registration.
4. Drafts.
5. Attention engine and notifications.
6. Workflow event.
7. Navigator, internal composer, All activity, deep links. First visible slice.
8. Attention controls.
9. Sharing.
10. Email sending engine (Pro).
11. Email conversation screens and review (Pro).
12. Inbound matching and quarantine with retained source (Pro).
13. Quarantine release screen (Pro).
14. Board reopen option and follow-up ticket (Pro).
15. AI context and run engine (Pro).
16. Ask AI (Pro).
17. Synthesis (Pro).
18. End-to-end journeys and rollout runbook.

Slices 5, 6, 9, 10 and 15 can run beside the navigator once their own dependencies land. Email creation stays hidden until inbound matching is on main, so no vendor can reply into a system that cannot place the reply.

## 14. Acceptance

1. With the flag off, or on a ticket with no named conversation, the ticket screen, portal, email, search and query budgets match main.
2. Two email conversations and the main stream on one ticket keep recipients, replies, files and unread state separate.
3. The portal, a seat technician, another tenant and a revoked user each see exactly what they are allowed to see, including names and counts.
4. No draft, share, synthesis, AI answer or internal post ever sends external email.
5. An uncertain or forged reply creates no comment and no ticket, and can be released once.
6. A Community build runs internal conversations end to end and offers no Pro entry point.
7. The kill switch hides everything, loses nothing, and never moves a vendor reply into the main stream.
