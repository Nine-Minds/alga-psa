# Design contracts

Checked against `origin/main` at `a23b67c6e5b` (2026-12-24). Verify names when implementing; main wins. Table shapes are logical contracts, and each slice settles exact columns.

## 1. Invariants

1. `comment_threads.conversation_id IS NULL` means main stream. No row represents the main stream.
2. A thread's `conversation_id` is set once, at insert, and never changes.
3. A reply inherits its root's conversation. Any native writer whose parent thread has a `conversation_id` refuses the write. Add the column to the parent read each path already runs, so it costs no statement.
4. A named root always stores an explicit `collaboration_audience` equal to its conversation's audience, and `is_internal = true`.
5. Audience is a restriction applied after ticket access. Ask `isContentAudienceVisible` / `contentAudienceVisibleSql`. Never write a second predicate.
6. Named content never publishes `TICKET_COMMENT_ADDED`, and never touches `response_state`, SLA, first response, bundles or the outbound ticket email path.
7. Every publish has a caller-supplied operation id and a request hash. Same id and hash returns the first result. Same id with a different hash is a conflict.
8. Bind timestamps in application code. Never use `now()` in CASE or COALESCE (Citus).

## 2. What exists on main and must be reused

| Need | Use |
| --- | --- |
| Capability gate and kill switch | `packages/core/src/lib/capability.ts`; seed row reads `release-v2-0-feature` today |
| Audience predicate, seat readers, write admission | `shared/lib/contentAudience.ts`, `shared/lib/commentAudience.ts` |
| Protected files, publication receipts, retention | `packages/conversations/src/files/*`; tables `conversation_files`, `conversation_file_publications` |
| File export hook | `shared/lib/conversationFileExport.ts` (single source today; it needs to accept more than one) |
| UI mount points | `packages/types/src/constants/uiSlots.ts`, `@alga-psa/ui/capability/uiSlotRegistry` |
| Exactly-once delivery claims | `shared/lib/deliveryLedger.ts` |
| Mention email | `server/src/lib/notifications/mentionEmailDelivery.ts` |
| Quarantine record, queue, notifier | `shared/services/email/inboundQuarantine.ts`, `inboundQuarantineActions.ts`, `InboundQuarantineQueue.tsx` |
| Sender identity | `packages/email/src/senderIdentity.ts`, `TenantEmailService.ts` |
| Pro tier check | `packages/types/src/constants/tierFeatures.ts` |
| AI provider and feature types | `resolveChatProvider`, `ee/server/src/lib/aiGateway/types.ts` |

## 3. Community engine: `packages/conversations`

**`conversations`**: `(tenant, conversation_id)` key; `owner_type`, `owner_id`; `name` (1 to 160 characters); `kind`; `audience` in (`organization_private`, `shared_it`); `status` in (`open`, `done`); `revision`; `attention_version`; creator; `creation_operation_id`, unique per tenant. Unique on `(tenant, conversation_id, owner_id)` so the thread foreign key also pins the ticket.

**`comment_threads`** gains nullable `conversation_id`, a partial index where it is not NULL, and a composite foreign key added `NOT VALID` then validated in a separate file.

**Kind registry**: `registerConversationKind({ kind, audiences, publish, composer })`. Community registers `internal`. Pro registers `email`. An unregistered kind reads as text and cannot be created or posted to. That is what a downgraded tenant sees.

**Access provider**: `resolveConversationAccess(owner, actor)`. Native tickets use ticket permission, record scope and content audience. A ticket shared across tenants resolves to "not supported" until a provider registers.

**Writer**: one new function writes a named message and its files, receipt and attention row in one transaction. It does not go through the four existing root inserts, so those stay untouched.

**Exclusion helper**: `mainStreamThreadSql(db, alias)` beside `commentAudienceSql`. Apply it to the ticket stream, co-managed ticket reader, portal ticket detail, involved users and dashboard, search indexer and ACL, comment email subscriber, email HTML export, REST and mobile comment reads, live updates, comment counts, ticket activity, reports and AI chat context. A contract test fails when a new `comment_threads` reader neither uses it nor is listed as conversation-aware.

**Participation**: a tenant is served when it has at least one `conversations` row.

## 4. Drafts

**`conversation_drafts`**: one row per author and destination. Destination is a conversation, or the owner's main stream (NULL conversation). Holds content, reply target, file selection, registered extension fields, provenance and a revision. Discarding or publishing clears the content and keeps the row, so a late autosave cannot bring text back.

- Saves compare the draft revision, not the conversation revision. Otherwise a colleague's post would break autosave.
- Publish sends the revision number, never the text.
- Ordinary main-stream typing is not saved here. Main-stream drafts exist only for shared or synthesized content. The native composer shows **Insert prepared draft**, which fills the empty editor through one small prefill prop. If the editor has text, it asks first.
- Post or Send in the main stream then runs exactly as today. After success the client marks the prepared draft consumed with the new comment id, which records the lineage.

## 5. Attention

- `conversation_message_events`: one ordered row per message that deserves attention. AI, system and automated messages get none.
- `conversation_participants`: per viewer read position and a follow choice of default, on or off.
- Reads are acknowledged by displayed message ids. Positions only move forward.
- Notifications are sent after commit through the delivery ledger, with a sweep for lost work. Recipients and access are computed at delivery.

## 6. Pro engine: new package under `ee/packages`

Tables live in `ee/server/migrations`.

- **Channel**: mailbox, subject, root Message-ID, reference chain, revision.
- **Operation**: reviewed envelope, envelope hash, state (`reviewed`, `pending`, `sending`, `sent`, `failed`, `superseded`) and an unknown marker.
- **Route**: token hash and issued Message-IDs, scoped to the receiving mailbox.
- **Correspondent**: addresses seen, for reply-all and "new" highlighting.
- **Inbound receipt**: one per mailbox and Message-ID, holding the accepted source digest.

**Send**: prepare returns the review and its hash. Confirm locks, re-checks authority, sender, body and file bytes, publishes the message and commits. Deliver claims the operation before transport. A crash after transport begins reads as unknown and is never retried automatically. The send bypasses the delayed queue, system fallback sender, notification templates and ticket thread headers.

**Mailbox rule**: usable for sending and backed by a connected inbound provider that receives that address.

**Token**: `tc1:` plus 32 random bytes, stored only as a hash. Never in `email_reply_tokens` or `tickets.email_metadata`.

## 7. Inbound seam

Community adds one admission hook before the native token path in `processInboundEmailInApp.ts`.

- With no `tc1:` token, no conversation-shaped reference and no mailbox stamp, it returns at once and runs no SQL.
- With conversation evidence and nothing registered (Community, downgraded, or kill switch), it quarantines. This check is Community code on purpose.
- With the Pro matcher registered, it returns accepted, quarantined, or not ours.
- Native matching that lands on a thread with a `conversation_id` also quarantines. `retargetAwayFromInternalThread` must never see one.

The mailbox stamp is a nullable column set when a mailbox first accepts a conversation reply. It lets a new colleague's reply match when it carries only the vendor's own references. Read it in the statement that already loads the mailbox.

**Quarantine extension**: new reasons need no migration. Releasing does need more than today's table keeps, since it stores no bodies by design. Pro keeps the source in a linked Pro table (staged object key, digest, evidence, resolution) with its own retention. The existing table gains only a `released` status.

**Known V2 gap to handle**: check how the durable commit phase treats `quarantined` before relying on it. An earlier review found it recorded as a failure on V2.

**Files**: the artifact importer gets a destination. Ticket documents remain the default. Conversation replies import into the conversation file engine.

## 8. Closed-ticket policy

One decision function serves both native and conversation replies, in this order: ticket closed, master switch, side switch, automatic mail, cutoff, other automated signals, internal sender, acknowledgment, rate limit, target status. Automatic mail means `Auto-Submitted` other than `no`, a null `Return-Path`, or a delivery or read report. It is recorded where it was addressed and never reopens or creates a ticket, however late it arrives. Other automated signals (list, bulk and auto-responder headers) apply to native replies only: they stop a reopen inside the cutoff, but a late reply that carries only these still opens a ticket, because a person may have sent it. Follow-up tickets are created once per source conversation, are linked, copy no private history and no watch list, and fall back to quarantine if creation fails.

## 9. AI

- **Source rule**: a source is admissible when every reader of the output can read it and the asker can read it. Test it against the content-audience predicate so the two cannot drift.
- **Runs** store ids and fingerprints, never source or generated text. Access, audience and source are re-checked on completion, and a stale result is discarded.
- **Authorship** needs an explicit AI author type, not a stand-in user.
- **Ask AI** fills newest threads first and states what it left out. **Synthesis** uses everything or refuses.
- Community resolves the AI provider to "unavailable" and shows no control.
- Source text is data. Model output that asks for a tool call is a failure.

## 10. Sharing lineage

`conversation_lineage` links a published copy to its source: conversation or main stream, message, revision and hash. It is written only at publication and is append-only. Nothing about the source goes into comment metadata, the portal or email.
