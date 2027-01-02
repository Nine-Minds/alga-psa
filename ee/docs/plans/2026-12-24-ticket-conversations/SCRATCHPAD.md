# Scratchpad

## Decisions (2026-12-24)

The captain was undecided on the first four and asked for a recommendation. They are proposals until the slices are approved.

| # | Decision | Why |
| --- | --- | --- |
| 1 | Core is Community. Email, held-reply release, the board option and AI are Pro. | The ticket screen needs the core in both editions. Placing Pro code correctly now avoids repeating the co-managed boundary move. |
| 2 | Today's stream stays whole as the first row. | No change for tickets that do not use the feature. It also removes default containers, backfill, a rebuilt customer composer and a composer refactor. |
| 3 | Seat technicians are supported. Tickets shared between tenants wait for a later provider. | Seats use the content-audience engine directly. The cross-tenant code is about to move into `ee/`. |
| 4 | The workflow event is included. External-party records, opportunities and projects are not. | The event is small and answers the original request. The rest needs its own design. |
| 5 | No additional portal-visible conversations. An `email` conversation can be addressed to a customer. | Covers the need without a portal selector and a second customer-reply path. |
| 6 | Audience is fixed at creation. | Widening history is a disclosure problem. Sharing chosen messages is safer and already planned. |
| 7 | The capability gets its own flag. | It is the last user of `release-v2-0-feature`, whose rollout targeting may still be on for some tenants. Check PostHog before the first slice merges. |
| 8 | Extend the existing quarantine queue. | Main added it on 2026-11-14, after the old plan was written. |

## What this replaces

A single-card build (PR 3386, on an abandoned base) and a 21-card stack from 2026-11-09. Three of the 21 merged on 2026-12-14 and are reused:

- `ticket-conversations` capability gate (PR 4247)
- `packages/conversations` file engine (PR 4248)
- MIME header fix for the durable inbound path (PR 4246)

One reached an open PR (4254, a behaviour-neutral composer refactor). This plan does not need it. Its `insertCommentThread` helper and thread-tab changes may be worth lifting separately, on their own merits. The other 17 had design plans and no code.

| Old card | Here |
| --- | --- |
| L0b composer and write-path refactor | Dropped. One prefill prop remains (F027). |
| L1 conversation core | Core, Internal. Default containers dropped. |
| L2a drafts | Drafts |
| L2b, L5c attention engine and screens | Attention |
| L2c, L5a vendor email engine and screens | Email send. Cross-tenant sender grants dropped. |
| L2d, L5d AI context and Ask AI | AI |
| L2e portal conversations | Dropped. Portal exclusion is tested. |
| L3 navigator | Navigator |
| L4, L5f inbound and held replies | Email receive, Held replies, on the existing quarantine |
| L5b customer composer in the navigator | Dropped. The main stream keeps its composer. |
| L5e sharing | Sharing |
| L5g board reopen policy | Board policy |
| L6 synthesis | AI |
| Z end-to-end and rollout | Rollout |
| Workflow event follow-up | Workflow |

## Findings worth keeping

- `retargetAwayFromInternalThread` moves an outside sender's reply to the newest public thread. A vendor thread is internal, so any fall-through would publish the vendor's mail to the customer. This is why closed gates quarantine.
- The email service maps `@enterprise` to Community stubs (`services/email-service/tsconfig.json`). Pro inbound code needs a proven registration path there.
- Changes on main since the old designs that affect this work: content-audience engine and seat readers, comment status picker, comment time entries, mention emails, quoted-history trimming, owner-reply handling, typed sender-authentication evidence, quarantine queue.
- Root thread inserts exist in more than a dozen places. All of them write main-stream threads, so none needs to change.

## Open checks

- Which tenants PostHog still targets for `release-v2-0-feature`.
- How the durable inbound commit phase records `quarantined` today.
- Whether the co-managed boundary plan's Enterprise composition root lands before the inbound slice.

## S9: files on conversation messages (2026-12-27)

- The tenant owner's export carries published named-conversation files as AMP 2.14 `protected_files`;
  an import holds them back. Only a package that holds one is stamped 2.14.0.
  Accepted 2026-12-28: a destination older than 2.14 refuses such a package whole.
- Ticket deletion records stored objects in `file_upload_sessions`; `recover-file-uploads` retries.
  Tenant deletion removes the objects before the rows that record them.
- T010 is proven in `ticketConversationsEngine.integration.test.ts`: S8 brought edit, delete and
  react, this slice the download half.
- Decided 2026-12-28: deleting a message deletes its files, including each upload once no other
  message was made from it. They can no longer be downloaded or exported.
- The Temporal worker must reach the same file storage as the app. `ee/helm/temporal-worker` sets no
  `STORAGE_*` values by default, so setting them on the deployed worker is a rollout prerequisite:
  without them, deletion of a tenant that has conversation files fails and removes nothing.
  Robert sets and checks those values before release (decided 2026-12-28).

## S28: held reply sources (2026-12-31)

- `email_conversation_held_sources` keeps the original message of every Pro matcher quarantine under
  `email-conversation-held/<tenant>/`. No foreign key to the quarantine row: the held row is the only
  record of the object. `held-reply-source-cleanup` purges it after 30 days, open records included.
- The row is kept after the purge, so S29 can tell expired from never held, and can refuse an
  unauthenticated reply from `sender_authenticated`.
- Rollout prerequisite: every process that runs the matcher must use the same file storage as the
  server. `ee/helm/email-service` defaults to a pod-local `emptyDir`; with it, the server cannot read
  a held reply and its cleanup cannot remove it. Set `filesStorage.existingClaim` or use S3 on both.
- Not covered: the durable pipeline's `inbound-email/<tenant>/` staged copy of the same mail has no
  cleanup, so the message can outlive the held source.
