# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `85ad702a-cb58-5c06-8ff0-fb68e6bd9f40`: Security: tenant-scoping in TicketService.create

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4300** · merge `1d5e02cc4924` · review card `9f26c5c0-b550-5acc-9c75-735697c4081a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · high — `server/src/lib/api/services/TicketService.ts:1997-1997` (`TicketService.create`)
   - Check: REST ticket creation accepts an out-of-scope client
   - Fingerprint: `server/src/lib/api/services/TicketService.ts#TicketService.create`

   **Evidence**
   `POST /api/v1/tickets` reaches the generic controller (`server/src/app/api/v1/tickets/route.ts:9-12`), which checks only coarse `ticket:create` RBAC before calling the service (`server/src/lib/api/controllers/ApiBaseController.ts:316-335`). `TicketService.create` copies the caller's `client_id` into the ticket (`server/src/lib/api/services/TicketService.ts:1960-1966`) and inserts it through `TicketModel.createTicketWithRetry` without any candidate-record decision (`server/src/lib/api/services/TicketService.ts:1996-2008`). Consequently, an API-key user restricted to a client portfolio can submit another tenant client's UUID and create a ticket there. The PR did not introduce this path; its description explicitly excluded REST/MCP creates, and this investigation confirmed the REST exclusion is exploitable.

   **Suggested fix**
   Run candidate-aware create authorization inside the service transaction before insertion. The authorization input must include the effective API user and any acting service principal so both identities' client scopes constrain the candidate.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `9d9109e2-b87a-5917-8999-38a836ebc957`: Security: authz in canAccessTicket

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4283** · merge `5bc410b644d7` · review card `5791a559-4cd3-5c57-a84e-0de01d8f6649`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/authorization/src/portal/ticketAccess.server.ts:64-64` (`canAccessTicket`)
   - Check: Ticket attachment writes bypass the new update-requires-read invariant
   - Fingerprint: `packages/authorization/src/portal/ticketAccess.server.ts#canAccessTicket`

   **Evidence**
   For internal users, canAccessTicket sends both read and update to authorizeResource at packages/authorization/src/portal/ticketAccess.server.ts:64-84. Unlike authorizeMutation, authorizeResource does not evaluate the read prerequisite, so a subject whose ticket:update rule matches but whose ticket:read rule denies is allowed by canWriteTicket at lines 93-94. packages/documents/src/actions/documentActions.ts:2698-2702 trusts this predicate for comment-attachment uploads and inserts the hidden ticket's draft association at lines 2853-2858. The merged PR did not introduce this code; it migrated other ticket mutation consumers but left this same-pattern bypass unchanged. Risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Replace the update branch with authorizeMutation, or delegate both predicates to the canonical authorizeTicketRecordAccess implementation so ticket record construction, portal visibility, bundle rules, and mutation prerequisites cannot drift.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5120452c-5758-5112-8fa7-6853f9cc74e3`: Security: authz in authorizeTeamAssignment

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4171** · merge `17dc67fab147` · review card `de04a0f8-0180-5ab4-b83b-9e405cfbec7c`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/tickets/src/actions/teamAssignmentActions.ts:32-32` (`authorizeTeamAssignment`)
   - Check: Team assignment authorization is not serialized with the protected mutation
   - Fingerprint: `packages/tickets/src/actions/teamAssignmentActions.ts#authorizeTeamAssignment`

   **Evidence**
   The PR's new authorizeTeamAssignment check calls authorizeTicketRecordAccessConcealed inside the transaction (packages/tickets/src/actions/teamAssignmentActions.ts:32-38), but the authorization helper reads the ticket with an unlocked first() query (packages/authorization/src/ticketRecordAuthorization.ts:202-219). assignTeamToTicket then issues a separate core read and unconditional update (packages/tickets/src/actions/teamAssignmentActions.ts:61-65; shared/services/tickets/teamAssignmentCore.ts:53-55 and 105-112). Under the default transaction behavior, a scoped user can begin an assignment while the ticket is visible, race a concurrent reassignment or board/team scope change that removes their access, and have their later update commit after that removal using the stale authorization decision. The merged PR introduced this check-then-use sequence while fixing the broader missing-authorization defect.

   **Suggested fix**
   Create a mutation authorization primitive that selects the ticket FOR UPDATE, evaluates record authorization against that locked row, and returns it for the mutation core to reuse. Use that primitive for assignment, removal, and equivalent REST mutation paths so authorization and state change have a serializable order.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `e1cac80a-11a6-55f6-9479-ba5fe76e689f`: Security: 2 findings in telephonyActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4091** · merge `24619309014a` · review card `ca4f166f-db62-5660-82dd-cd7d6f761c3d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · medium — `packages/integrations/src/actions/integrations/telephonyActions.ts:1173-1173` (`listTelephonyLinkableTickets`)
   - Check: Telephony picker lists hidden tickets for a call's client
   - Fingerprint: `packages/integrations/src/actions/integrations/telephonyActions.ts#listTelephonyLinkableTickets`

   **Evidence**
   When telephony is enabled, listTelephonyLinkableTickets checks only coarse ticket:read at packages/integrations/src/actions/integrations/telephonyActions.ts:1173-1186. It obtains the client from a caller-supplied call record and lists up to 50 open tickets for that client, including IDs, numbers, titles, and statuses, at lines 1188-1218. An interaction reader with bundle- or relationship-limited ticket access can use a visible call ID to enumerate tickets their ticket policy hides. The merged PR did not introduce this; the investigation found it elsewhere.

   **Suggested fix**
   Apply the authorization kernel's ticket read scope directly to the list query, including bundle and contact-visibility constraints, and independently verify the caller may read the referenced call record.
2. **authz** · medium — `packages/integrations/src/actions/integrations/telephonyActions.ts:1221-1221` (`linkTelephonyCallToTicket`)
   - Check: Telephony calls can be linked to hidden tickets without interaction mutation permission
   - Fingerprint: `packages/integrations/src/actions/integrations/telephonyActions.ts#linkTelephonyCallToTicket`

   **Evidence**
   The action checks only coarse ticket:update at packages/integrations/src/actions/integrations/telephonyActions.ts:1221-1234. It neither requires interaction:create/update nor evaluates record-level access to the supplied ticket; it only compares the ticket's client_id with the call's matched_client_id at lines 1236-1257, then rewrites the interaction and call record at lines 1260-1266. A user with interaction read and coarse ticket update can link a visible call to a same-client ticket hidden by their bundle, even when canResolve is false. The merged PR did not introduce this; the investigation found it elsewhere.

   **Suggested fix**
   Require the interaction mutation permission used by canResolve, authorize the call record, and perform record-level ticket:update authorization inside the transaction before the client-consistency check and writes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a0c46cec-7d3d-58ae-b077-bd7b0f0a9947`: Security: authz in performTicketDelete

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4157** · merge `6e7bf89f158d` · review card `22f47eab-cd4e-5afe-bdb6-93bae33db7af`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/tickets/src/actions/ticketActions.ts:2399-2399` (`performTicketDelete`)
   - Check: Ticket deletion recheck does not lock authorization state, leaving a TOCTOU bypass
   - Fingerprint: `packages/tickets/src/actions/ticketActions.ts#performTicketDelete`

   **Evidence**
   The PR adds its in-transaction recheck at packages/tickets/src/actions/ticketActions.ts:2399, but authorizeTicketRecordAccess loads the ticket with an unlocked SELECT at packages/authorization/src/ticketRecordAuthorization.ts:202-219. Bundle assignments and rules are also resolved without the service's available `{ lock: true }` mode at :173-176; that mode is explicitly documented to retain authorization state through a command transaction at packages/authorization/src/bundles/service.ts:905-911. After the decision, child cleanup runs at ticketActions.ts:2411-2413 before the final ID-only delete at :2415-2417. A bundle-scoped user can start deletion while the ticket is on an allowed board, concurrently move or reassign it outside their scope, and let the final delete remove the now-inaccessible ticket; removable comments can enlarge the race window. TicketService.delete has the same sequence at server/src/lib/api/services/TicketService.ts:596-610. The PR added the recheck and did not create the earlier unrestricted behavior, but its claimed TOCTOU protection remains incomplete.

   **Suggested fix**
   Use a transactional authorization command that locks the ticket row before evaluating policy, reuses that locked row for deletion, and retains the relevant role, team, bundle assignment, bundle rule, and portal-visibility state until commit. Apply the same primitive to both server-action and REST deletion paths and add a behavioral concurrency test that changes scope between preflight and deletion.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `29a8636d-428b-535b-b908-423e13f20207`: Security: 2 findings in ticketImportActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3688** · merge `39dc6b785e03` · review card `8f1a597c-c3bc-50b0-8669-5a200b3a0113`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/tickets/src/actions/ticketImportActions.ts:218-218` (`getTicketImportReferenceData`)
   - Check: Client portal users can retrieve every client's import reference data and the internal user directory
   - Fingerprint: `packages/tickets/src/actions/ticketImportActions.ts#getTicketImportReferenceData`

   **Evidence**
   The investigation found this pre-existing defect elsewhere in the PR-touched CSV import surface; the merged PR did not introduce it. `withAuth` authenticates any user type but does not require an MSP/internal user (`packages/auth/src/lib/withAuth.ts:151-177`). Default client roles possess `ticket:read` (`server/migrations/utils/permissions/catalog.cjs:327-328`), which is the action's only authorization check (`packages/tickets/src/actions/ticketImportActions.ts:210-220`). The action then returns all tenant boards and statuses, all clients and contacts, and active internal users including usernames and email addresses without applying the caller's client scope (`packages/tickets/src/actions/ticketImportActions.ts:227-274`). An authenticated client user can invoke the exported server action directly and enumerate other customers and MSP personnel.

   **Suggested fix**
   Require an active internal/MSP user at the action boundary in addition to `ticket:read`. If client principals must ever use this action, route reads through record-level authorization and restrict clients, contacts, tickets, and related lookup data to the caller's derived client scope; never return the internal directory to client principals.
2. **authz** · high — `packages/tickets/src/actions/ticketImportActions.ts:398-398` (`importTickets`)
   - Check: Default client users can silently import historical tickets for other clients
   - Fingerprint: `packages/tickets/src/actions/ticketImportActions.ts#importTickets`

   **Evidence**
   The investigation found this pre-existing authorization defect in a function modified by the merged PR. Default client roles possess `ticket:create` (`server/migrations/utils/permissions/catalog.cjs:323-324`), and `importTickets` checks only that permission without requiring an internal user or enforcing client-record scope (`packages/tickets/src/actions/ticketImportActions.ts:381-400`). Attacker-controlled `processedTickets[].client_id` is accepted as `resolvedClientId` without comparison to the caller's client (`packages/tickets/src/actions/ticketImportActions.ts:641-656`) and is copied directly into `CreateTicketInput.client_id` (`packages/tickets/src/actions/ticketImportActions.ts:755-763`). The action can additionally set historical open/close timestamps and invokes `TicketModel.createTicket` with `silentTicketCreation` (`packages/tickets/src/actions/ticketImportActions.ts:771-790`). A client user can obtain another client's IDs from the companion reference-data action, then create open or already-closed tickets under that client while suppressing ticket-created SLA, notification, webhook, and workflow effects.

   **Suggested fix**
   Make the CSV importer explicitly MSP-only by requiring an active internal user before any database work. Also authorize every referenced client/contact/board through the record-authorization layer before resolving rows, so future callers cannot bypass scope merely by possessing `ticket:create`.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `8ae86af7-f3c9-5407-9d96-547524b246e7`: Security: authz in TicketService.update

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3688** · merge `39dc6b785e03` · review card `8f1a597c-c3bc-50b0-8669-5a200b3a0113`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/TicketService.ts:2274-2274` (`TicketService.update`)
   - Check: Any ticket updater can forge closure time and actor with a no-op status update
   - Fingerprint: `server/src/lib/api/services/TicketService.ts#TicketService.update`

   **Evidence**
   The merged PR introduced this defect. `PUT /api/v1/tickets/{id}/status` accepts `closed_at` and `closed_by` and requires only `ticket:update` (`server/src/lib/api/controllers/ApiTicketController.ts:1892-1920`); default client roles possess that permission (`server/migrations/utils/permissions/catalog.cjs:329-330`). `TicketService.update` retains both fields and spreads them into `updateData` (`server/src/lib/api/services/TicketService.ts:2092-2111,2274-2277`), while chronology and same-tenant `closed_by` validation occur only during an open-to-closed transition (`server/src/lib/api/services/TicketService.ts:2290-2317`). An authorized client can submit the ticket's current `status_id`, making `statusChanged` false, together with any past `closed_at` and any UUID as `closed_by`; the unchecked values are written at lines 2358-2360. Because `tickets.closed_by` has no foreign key (`server/src/lib/api/services/TicketService.ts:426-433`), this can forge another tenant's UUID as the closing actor and can put closure metadata on an open ticket.

   **Suggested fix**
   Remove `closed_at` and `closed_by` from `cleanedData` before constructing the generic update. Treat them as separate status-transition inputs: require an internal MSP principal with `ticket:update`, accept them only for an actual open-to-closed transition, validate `entered_at <= closed_at <= now`, and validate `closed_by` through the tenant-scoped user lookup. Reject the fields for no-op, open-to-open, and closed-to-closed updates.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `552920e2-24c9-54f9-9fda-5aa842d73baf`: Security: authz in duplicateTicketBatch

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3700** · merge `801e78e7919f` · review card `c4b8bd74-a8e4-5086-a0e4-984e4e3ceaf8`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/tickets/src/actions/ticketActions.ts:1204-1204` (`duplicateTicketBatch`)
   - Check: Batch duplicate trusts a stale contact/client membership snapshot across per-copy transactions
   - Fingerprint: `packages/tickets/src/actions/ticketActions.ts#duplicateTicketBatch`

   **Evidence**
   The merged PR introduced this defect. Preflight records allowed contact IDs from the source's current client in one transaction (packages/tickets/src/actions/ticketActions.ts:1193-1217), but each later copy checks only that cached Set (lines 1222-1229). Its separate creation transaction reloads the source but never reloads or locks the contact before passing the cached contact ID and current source client to createTicketWithSideEffects (lines 1231-1268). Contacts can be moved between clients through updateContact (packages/clients/src/actions/contact-actions/contactActions.tsx:895-900,927-950), and TicketModel.validateBusinessRules has no contact/client validation (shared/models/ticketModel.ts:793-840). An actor can start a long batch for Client A and move a later contact to Client B after preflight; the remaining copy is then created for A with B's contact. Because contact notifications are unsuppressed, the ticket-created subscriber resolves the contact by ID alone, includes the copied description, and sends it to that now-foreign contact (server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts:307-317,1122-1164,1236-1240,1358-1369). The same failure is possible if the source ticket's client changes after preflight. It requires a concurrent client/contact reassignment, so severity is medium.

   **Suggested fix**
   Move contact/client enforcement into TicketModel so every creation path validates the invariant inside the insertion transaction. Lock the matching contact row with FOR SHARE before inserting, or enforce the relationship with a composite database foreign key; either approach prevents a concurrent client move from invalidating the check. The batch action should no longer rely on the preflight Set as its authoritative check.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `dba3324f-f939-54e0-a789-e97100f177f4`: Security: authz in updateTicketWithCache

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4229** · merge `3684cfb7d8c7` · review card `206b34f0-f566-5a23-9418-15ae33858297`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/optimizedTicketActions.ts:3275-3275` (`updateTicketWithCache`)
   - Check: Ticket update actions bypass record-level authorization bundles
   - Fingerprint: `packages/tickets/src/actions/optimizedTicketActions.ts#updateTicketWithCache`

   **Evidence**
   The PR did not introduce this authorization gap; it added the inactive-board guard inside the existing update core. `updateTicketWithCache` restricts callers to internal users and checks only coarse `ticket:update` permission at packages/tickets/src/actions/optimizedTicketActions.ts:3266-3279. `updateTicketInTransaction` then loads the tenant ticket at :2571-2577 and writes attacker-supplied changes at :2868-2871 without record authorization. This contradicts packages/tickets/src/lib/ticketRecordAuthorization.ts:21-29, which explicitly states coarse RBAC is insufficient for bundle-narrowed internal principals, and the REST path requires both ticket readability and mutation authorization at server/src/lib/api/controllers/ApiTicketController.ts:170-186. Consequently, an internal user whose authorization bundle excludes a ticket can invoke the exported server action with its ID and change its title, status, board, client, or assignee. Bulk due-date/status/priority paths likewise call the same core after one coarse check, for example packages/tickets/src/actions/ticketActions.ts:2578-2595 and :2637-2691.

   **Suggested fix**
   Create one transaction-scoped ticket mutation authorizer that requires both record-level read access and the requested mutation action, then invoke it inside the canonical update core before any write. Route the legacy update action and all bulk update paths through that authorized core, with an explicit separate admission mechanism for trusted system jobs.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a1db73e1-5f3a-582d-8b4a-293c87c6782f`: Security: authz in updateTicket

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4025** · merge `18f985ae456f` · review card `3ae81d94-dc6c-5d7d-8715-d603199fd067`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketActions.ts:1314-1314` (`updateTicket`)
   - Check: Legacy ticket updates bypass record scope and the new watcher authorization
   - Fingerprint: `packages/tickets/src/actions/ticketActions.ts#updateTicket`

   **Evidence**
   An internal user whose ticket:update permission is bundle-narrowed to assigned tickets can invoke the exported updateTicket server action with any same-tenant ticket UUID. The action checks only coarse RBAC at packages/tickets/src/actions/ticketActions.ts:1313-1316, loads the target using only tenant and ticket_id at :1318-1325, and writes the caller-controlled update at :1513-1516 without a kernel record decision. Because attributes is accepted by ticketUpdateSchema (packages/tickets/src/schemas/ticket.schema.ts:68,83-94), the caller can include attributes.watch_list with an attacker-controlled active email, bypassing runAuthorizedTicketWatcherWrite entirely. Ticket email delivery trusts that mirror: server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts:1713 and :1807-1833 extract those addresses and send ticket-update content to them. The merged PR did not introduce this defect; it secured the dedicated watcher actions but left this pre-existing alternate write path.

   **Suggested fix**
   Route updateTicket, updateTicketWithCache, and every bulk wrapper through one transaction-scoped ticket mutation command that locks the ticket, evaluates ticket:update against the current authorization record, and only then runs the mutation. Preserve or reject attributes.watch_list in every general update path so TicketWatcherService remains its only writer.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `fc1c22f7-6fcf-57dc-872d-33ed04baaad3`: Security: authz in ticketUpdateSchema

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4025** · merge `18f985ae456f` · review card `3ae81d94-dc6c-5d7d-8715-d603199fd067`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/schemas/ticket.schema.ts:83-83` (`ticketUpdateSchema`)
   - Check: Ticket update schema permits mass assignment of server-owned state
   - Fingerprint: `packages/tickets/src/schemas/ticket.schema.ts#ticketUpdateSchema`

   **Evidence**
   ticketUpdateSchema is constructed as nearly the entire stored ticket schema with only a small omit list at packages/tickets/src/schemas/ticket.schema.ts:83-94. It therefore accepts master_ticket_id, closed_by, closed_at, ticket_origin, source, email_metadata, assigned_team_id, and escalation attribution fields declared at :40-78. updateTicket spreads the parsed object directly into the database update at packages/tickets/src/actions/ticketActions.ts:1513-1516, and the optimized path does the same at packages/tickets/src/actions/optimizedTicketActions.ts:2961-2966 and :2977-2983. A normal internal ticket editor can directly forge closure attribution/provenance or attach a ticket to a bundle without using the guarded domain operations; omitting status_id prevents the later transition logic from correcting forged closed_at/closed_by values. The merged PR did not introduce this defect; the investigation found it in the pre-existing general update schema.

   **Suggested fix**
   Replace the partial stored-record schema with an explicit allowlist of user-editable fields. Derive audit, closure, escalation, provenance, bundle, notification metadata, and watcher fields exclusively inside their domain commands.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `26362e29-fac5-5d4f-b9dc-e89ed7938fa9`: Security: authz in addTicket

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3876** · merge `0a606943eab5` · review card `45b56b25-b242-5619-b7d7-3add7d46627c`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketActions.ts:595-595` (`addTicket`)
   - Check: Client-portal users can invoke the MSP ticket creator with arbitrary client and board IDs
   - Fingerprint: `packages/tickets/src/actions/ticketActions.ts#addTicket`

   **Evidence**
   Client-portal roles receive ticket:create at server/migrations/20250716144947_update_client_portal_permissions.cjs:218. addTicket accepts any user with that permission at packages/tickets/src/actions/ticketActions.ts:595-603, while its client-user rejection applies only when optional extras are present at :617-626. It copies attacker-controlled board_id, client_id, contact_id, status_id, and assigned_to from FormData at :673-683 and stamps the ticket as web_app/INTERNAL at :692-694. A portal user can therefore call this server action directly using hidden board data from getTicketFormOptions and a tenant-local client UUID, creating a ticket for another customer or on a board outside portal visibility and triggering internal-origin processing. The dedicated portal creator demonstrates the required boundary by resolving portal visibility and server-binding client_id/contact_id at packages/client-portal/src/actions/client-portal-actions/client-tickets.ts:1390-1392 and :1502-1515. This was found elsewhere and was not introduced by the merged PR.

   **Suggested fix**
   Make addTicket an internal-only MSP action by rejecting user_type values other than internal before processing FormData. Client sessions must use createClientTicket, which derives client, contact, board, status, and origin from the authenticated portal visibility context.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6a3280af-b26c-5a31-82e1-58a5a4e35894`: Security: authz in ticketAdapter.assertCanAttach

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3980** · merge `94109f2dd346` · review card `c8d69d4d-9dac-5388-9aed-94433fcf9517`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/documents/entityAdapters.ts:160-160` (`ticketAdapter.assertCanAttach`)
   - Check: Document attachment authorizes record read scope instead of update scope
   - Fingerprint: `server/src/lib/api/services/documents/entityAdapters.ts#ticketAdapter.assertCanAttach`

   **Evidence**
   This was not introduced by documentation-only PR #3980; the investigation found it in the document-attachment implementation documented by that PR. `ApiDocumentController.attach` calls the entity adapter before fetching and storing the supplied file (`server/src/lib/api/controllers/ApiDocumentController.ts:59-77`). For tickets, `ticketAdapter.assertCanAttach` checks coarse `ticket:update` RBAC but evaluates record-level authorization using `authorizeApiResourceRead` (`server/src/lib/api/services/documents/entityAdapters.ts:151-169`). Authorization bundle rules are action-specific, and the kernel explicitly states that mutations must be evaluated with `update`, not `read` (`server/src/lib/api/controllers/authorizationKernel.ts:98-137`). Consequently, an authenticated API-key principal with `document:create` and coarse `ticket:update`, whose bundle permits reading a target ticket but excludes it from `ticket:update`, can POST `/api/v1/documents` for that ticket; the endpoint accepts the read decision and inserts the document and association (`server/src/lib/api/services/documents/attachDocument.ts:203-211`). The same read-for-write defect appears for project tasks at `entityAdapters.ts:215-236` and assets at `entityAdapters.ts:245-250`. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Make entity attachment authorization action-aware. For tickets and projects, require both readable scope and `authorizeApiResource(..., action: 'update')`; provide an equivalent mutation-aware asset guard instead of calling the read guard. Centralize this as an adapter-level entity mutation authorization mechanism and keep it before URL resolution or storage. Add behavioral coverage using a principal whose read and update authorization-bundle scopes differ.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
