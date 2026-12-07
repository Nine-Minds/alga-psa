# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `b1da4902-c9b9-5d35-91a4-84b1a25b4ed3`: Security: authz in getBundleMasterClosedContextAction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4298** · merge `5b6086a639d5` · review card `f88cb3b3-e2a3-5995-ad67-03e4c9afbdc7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketBundleActions.ts:385-385` (`getBundleMasterClosedContextAction`)
   - Check: Bundle context reads an out-of-scope master ticket by ID
   - Fingerprint: `packages/tickets/src/actions/ticketBundleActions.ts#getBundleMasterClosedContextAction`

   **Evidence**
   The action checks only coarse ticket:read and passes the attacker-controlled masterTicketId directly to getBundleMasterClosedContext (packages/tickets/src/actions/ticketBundleActions.ts:385-405). That utility loads the master by tenant and ID without row authorization (packages/tickets/src/actions/ticketBundleUtils.ts:117-136), then exposes its closed state, status name, board close-rule choices, resolution-comment existence, and child count (ticketBundleActions.ts:409-415). A client-A-restricted user can obtain a client-B master_ticket_id from a readable cross-client child because list rows include master_ticket_id (packages/tickets/src/actions/optimizedTicketActions.ts:1775-1786), then query the hidden master. PR #4298 scopes only the child count; the missing master authorization was found in the touched path.

   **Suggested fix**
   Apply the canonical ticket-read scope to the initial master query, or authorize the loaded master through the ticket kernel before deriving any context. Return the same not-found result for absent and unauthorized masters.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `009444c3-39a5-5ef7-85aa-2c081e98ead3`: Security: 2 findings in ticketBundleUtils.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4292** · merge `048f92da5377` · review card `8aeed687-84f8-55c7-8537-cee410672c0f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/tickets/src/actions/ticketBundleUtils.ts:1359-1359` (`propagateBundleMasterStatus`)
   - Check: Authorized master updates propagate into unauthorized children
   - Fingerprint: `packages/tickets/src/actions/ticketBundleUtils.ts#propagateBundleMasterStatus`

   **Evidence**
   updateTicketInTransaction authorizes only the requested master at packages/tickets/src/actions/optimizedTicketActions.ts:2627-2633, then calls propagateBundleMasterStatus at lines 3283-3308. The engine selects every child at packages/tickets/src/actions/ticketBundleUtils.ts:1411-1413 and updates them at lines 1450-1464; boundary changes similarly update every affected child at lines 1497-1553. Thus a user restricted to client A can change status, priority, or assignment on hidden client-B children of an authorized client-A master. Lines 2661-2666 already reject this fan-out for collaborators because authority over every child is required, confirming that the unrestricted native path is inconsistent. The merged PR did not introduce this defect.

   **Suggested fix**
   Resolve the complete propagation write set and authorize `ticket:update` on every affected child inside the transaction before updating the master. Reject the operation atomically if any child is unauthorized, and use the same write-set authorization in preview and REST paths.
2. **authz** · high — `packages/tickets/src/actions/ticketBundleUtils.ts:261-261` (`maybeReopenBundleMasterFromChildReply`)
   - Check: A reply on an authorized child can reopen an unauthorized master
   - Fingerprint: `packages/tickets/src/actions/ticketBundleUtils.ts#maybeReopenBundleMasterFromChildReply`

   **Evidence**
   The client portal verifies only that the commenter can see the child at packages/client-portal/src/actions/client-portal-actions/client-tickets.ts:720, then invokes maybeReopenBundleMasterFromChildReply at line 762. The helper follows `master_ticket_id`, checks only bundle settings/state at packages/tickets/src/actions/ticketBundleUtils.ts:267-300, and calls reopenBundleMasterOnly at line 304; that function updates the master status at lines 227-237 without evaluating the commenter's authority over it. A client-A user can therefore reopen a hidden client-B master by replying to their own bundled child. REST and MSP comment paths call the same helper. The merged PR did not introduce this defect.

   **Suggested fix**
   Pass the verified actor authorization context into the helper and require `ticket:update` authorization on the master before reopening it. Apply one explicit, shared policy for all portal, REST, and MSP callers so the derived mutation cannot inherit authority solely from the child.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6257f826-30bc-5972-9616-e5906a53b2f1`: Security: authz in getBundle

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4292** · merge `048f92da5377` · review card `8aeed687-84f8-55c7-8537-cee410672c0f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/TicketService.ts:4247-4247` (`getBundle`)
   - Check: REST bundle view exposes out-of-scope masters and sibling tickets
   - Fingerprint: `server/src/lib/api/services/TicketService.ts#getBundle`

   **Evidence**
   ApiTicketController.getBundle performs only coarse `ticket:read` permission checking at server/src/lib/api/controllers/ApiTicketController.ts:2211-2215 and never calls the record-level ticket guard. TicketService.getBundle then resolves the master and returns every child with ticket number, title, status, and client ID at server/src/lib/api/services/TicketService.ts:4247-4290. A client-restricted API key can call the route using a readable child's ID and receive its unreadable master and cross-client siblings without guessing their IDs. The investigation found this elsewhere; PR 4292 did not introduce it.

   **Suggested fix**
   Authorize and project the seed ticket, master, and every child using the canonical ticket-read context. Apply SQL narrowing before selecting bundle members, with the kernel fallback for unsupported policies and field redactions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `447bfa56-d394-5b0f-8d3f-0f4b52a1a35c`: Security: authz in findTicketByNumberAction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4091** · merge `24619309014a` · review card `ca4f166f-db62-5660-82dd-cd7d6f761c3d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketBundleActions.ts:213-213` (`findTicketByNumberAction`)
   - Check: Ticket-number lookup exposes hidden tickets and accepts wildcard enumeration
   - Fingerprint: `packages/tickets/src/actions/ticketBundleActions.ts#findTicketByNumberAction`

   **Evidence**
   An authenticated user with coarse ticket:read can invoke this server action with an arbitrary ticketNumber. It checks only hasPermission at packages/tickets/src/actions/ticketBundleActions.ts:219-221, then passes the input directly to ILIKE and returns ticket_id, title, client_id, and bundle state at lines 222-226. Inputs such as '%' or known/sequential ticket-number patterns therefore disclose same-tenant tickets excluded by client visibility or an internal user's bundle scope. The merged PR did not introduce this; the investigation found it elsewhere in the merge snapshot.

   **Suggested fix**
   Resolve the candidate inside the transaction, authorize it with authorizeTicketRecordAccessConcealed using action read, and return null for both missing and unauthorized records. Use exact ticket-number matching or escape ILIKE metacharacters.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `1a17c62a-66a9-5474-b76d-4a1e5af3bb87`: Security: authz in update

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4010** · merge `452bc4b4099c` · review card `09d7bb2e-0ada-5369-a363-02eb5bda0646`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/TicketService.ts:2100-2100` (`update`)
   - Check: Authorized master updates fan out to unauthorized bundle children
   - Fingerprint: `server/src/lib/api/services/TicketService.ts#update`

   **Evidence**
   For a sync_updates bundle, place master M on an update-allowed board and child C on a board excluded by the API key's ticket:update rule. PUT /api/v1/tickets/M/status or /assignment passes PR 4010's callback, but TicketService.update authorizes only currentTicket at server/src/lib/api/services/TicketService.ts:2097-2101. It later calls propagateBundleMasterStatus at :2423-2439. That engine loads every child at packages/tickets/src/actions/ticketBundleUtils.ts:1411-1413 and bulk-updates status, assignee, or priority at :1450-1464 without authorizing C, so updating M changes an out-of-scope ticket. PR 4010 added the single-row hook but did not introduce the existing fan-out; the investigation found the incomplete write-set authorization in the touched path.

   **Suggested fix**
   Generalize the transaction hook to authorize the complete planned write set. Lock the master and all affected children in deterministic order, run ticket:update authorization on every unchanged row, and perform no master or child writes unless all decisions allow.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `42842c74-d11e-5ed9-8822-a3dce613a533`: Security: authz in getBundle

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4010** · merge `452bc4b4099c` · review card `09d7bb2e-0ada-5369-a363-02eb5bda0646`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiTicketController.ts:2187-2187` (`getBundle`)
   - Check: Bundle reads disclose tickets outside ticket:read scope
   - Fingerprint: `server/src/lib/api/controllers/ApiTicketController.ts#getBundle`

   **Evidence**
   GET /api/v1/tickets/{id}/bundle performs only coarse ticket:read RBAC at server/src/lib/api/controllers/ApiTicketController.ts:2187 and calls the service at :2188-2190 without assertTicketReadAllowed. TicketService.getBundle returns the master and every child ticket's ID, number, title, status, and client ID at server/src/lib/api/services/TicketService.ts:4174-4217. A restricted key can request one readable member of a mixed-scope bundle and receive metadata for siblings excluded by its assigned/board/client read rules. PR 4010 did not introduce this defect; it was found in a pre-existing sibling route.

   **Suggested fix**
   Authorize the requested ticket and apply ticket:read authorization and field projection independently to every related master and child before serializing the bundle. Use an authorization-aware relationship loader so hidden members and their identifiers are omitted.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `2720ea04-4028-5ab9-af8b-584a1449bc7c`: Security: authz in bundleTicketsAction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4029** · merge `652b202cdb7e` · review card `35993f30-0dce-524a-a24a-f4aeb346666e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketBundleActions.ts:258-258` (`bundleTicketsAction`)
   - Check: Ticket bundle actions can modify policy-hidden master and child tickets
   - Fingerprint: `packages/tickets/src/actions/ticketBundleActions.ts#bundleTicketsAction`

   **Evidence**
   An authenticated user with coarse ticket:update can supply arbitrary master and child UUIDs to bundleTicketsAction. After the coarse check at packages/tickets/src/actions/ticketBundleActions.ts:257-271, the action calls the attach engine without authorizing any referenced ticket. That engine loads the supplied records and writes master_ticket_id for every child and bundle settings at packages/tickets/src/actions/ticketBundleUtils.ts:791-817 and :884-905. Consequently a user restricted to own or selected-board tickets can attach hidden tickets to a bundle and trigger activity and propagation behavior on them. PR #4029 did not introduce this defect; the investigation found it elsewhere in the merged tree.

   **Suggested fix**
   Introduce a set-oriented ticket authorization helper and require update authorization for the master and every child inside the attachment transaction before any invariant checks or writes. Apply the same boundary to the other bundle mutation actions and read authorization to bundle lookup/preview actions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `9de8b91f-0ab4-52c0-ac42-b4e5db9e55b0`: Security: authz in searchEligibleChildTicketsAction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4025** · merge `18f985ae456f` · review card `3ae81d94-dc6c-5d7d-8715-d603199fd067`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/ticketBundleActions.ts:708-708` (`searchEligibleChildTicketsAction`)
   - Check: Client users can enumerate other clients' ticket identifiers and titles
   - Fingerprint: `packages/tickets/src/actions/ticketBundleActions.ts#searchEligibleChildTicketsAction`

   **Evidence**
   Client roles receive ticket:read by default at server/migrations/utils/permissions/catalog.cjs:323. searchEligibleChildTicketsAction accepts any authenticated principal and checks only that coarse permission at packages/tickets/src/actions/ticketBundleActions.ts:702-710. It then searches the tenant-wide tickets table without client or record-policy filtering and returns ticket_id, ticket_number, title, client_id and client_name at :712-754. Supplying a board ID visible on the attacker's own ticket and searchQuery '%' makes the parameterized ILIKE pattern '%%', returning up to 20 open tickets belonging to other clients. The merged PR did not introduce this defect; the investigation found it in a related ticket lookup path.

   **Suggested fix**
   Restrict bundle-management actions to internal principals and compile ticket:read authorization into the database query before ordering and limiting. Use the shared ticket authorization SQL adapter so client, board, contact and bundle narrowing cannot drift.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6fa7831b-83a0-59b9-a41f-94eb6f134e1f`: Security: 2 findings in ApiTicketController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4023** · merge `1688b9a2a13a` · review card `d85d1b21-05a3-58dd-83e2-11020a906f2f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiTicketController.ts:2188-2188` (`bundleTickets`)
   - Check: Ticket bundle mutations bypass record-level ticket update restrictions
   - Fingerprint: `server/src/lib/api/controllers/ApiTicketController.ts#bundleTickets`

   **Evidence**
   bundleTickets checks only coarse ticket:update RBAC and passes attacker-controlled master and child ticket IDs directly to the service (server/src/lib/api/controllers/ApiTicketController.ts:2188-2201). TicketService documents that authorization is delegated to the controller and then performs only tenant-scoped persistence (server/src/lib/api/services/TicketService.ts:3442-3448,3538-3577). A user with broad ticket:read but a ticket:update bundle restricted to selected clients can therefore POST an out-of-scope master or child and modify its bundle membership. addBundleChildren, unbundleMaster, promoteBundleMaster, updateBundleSettings, and removeBundleChild have the same omission; removeBundleChild additionally ignores the path's master ID and mutates solely by child ID (server/src/lib/api/controllers/ApiTicketController.ts:2256-2271). The merged PR did not introduce this defect and listed bundle handlers as a known, unfixed gap.

   **Suggested fix**
   Introduce a transaction-aware bulk ticket mutation guard that authorizes update on every affected master and child ticket, then use it inside the same transaction for every bundle operation. Bind child removal to both the path master and child IDs.
2. **authz** · high — `server/src/lib/api/controllers/ApiTicketController.ts:2086-2086` (`createFromAsset`)
   - Check: Create-from-asset permits ticket creation against assets the caller cannot access
   - Fingerprint: `server/src/lib/api/controllers/ApiTicketController.ts#createFromAsset`

   **Evidence**
   createFromAsset requires only ticket:create RBAC (server/src/lib/api/controllers/ApiTicketController.ts:2130-2135) and passes the supplied asset_id to TicketService without asset:read RBAC or an asset record-level decision (server/src/lib/api/controllers/ApiTicketController.ts:2137-2152). The service loads the arbitrary tenant asset, derives contact information, creates a ticket, and inserts an asset association (server/src/lib/api/services/TicketService.ts:2267-2275,2294-2302,2304-2335). A user with ticket:create but no asset access can therefore use a known asset UUID to create and associate a ticket with that protected asset and receive asset-derived identifiers in the result. The merged PR did not introduce this defect and listed createFromAsset as a known, unfixed gap.

   **Suggested fix**
   Before creation, require asset:read RBAC and an asset read kernel decision for the supplied asset. Perform that check and the ticket/association creation in one transaction, and derive the ticket client and profile from the authorized asset rather than trusting independently supplied identifiers.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
