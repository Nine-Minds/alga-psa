# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `6839068b-e8c8-58c6-bc96-0115965c546d`: Security: 2 findings in acl.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4297** · merge `03672300a1aa` · review card `aec56065-95c1-53c3-beca-35153b1a4c1f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/search/src/acl.ts:156-156` (`clientScopeSql`)
   - Check: Selected-client restrictions admit clientless assets
   - Fingerprint: `packages/search/src/acl.ts#clientScopeSql`

   **Evidence**
   The PR's new by_resource path uses NULL_SCOPE_OR_IN_SET, which admits NULL client_scope_id unless the type appears in STRICT_CLIENT_SCOPE_OBJECT_TYPES (packages/search/src/acl.ts:136-166). asset is mapped to the asset authorization resource but omitted from that strict list. The asset indexer writes NULL scope for an unassigned asset while indexing its name, serial number, location, and attributes (packages/search/src/indexers/asset.ts:30-47), and verifyResultVisibility default-admits types without a registered verifier (packages/search/src/acl.ts:266-277); no asset verifier is registered. An internal user with asset:read and the shipped Restricted Asset Operator selected_clients rule can therefore search every tenant-wide unassigned asset, although the canonical selected_clients template rejects records without a matching clientId (packages/authorization/src/kernel/relationshipTemplates.ts:231-236).

   **Suggested fix**
   For every object type governed by a non-null client restriction, make NULL ownership non-matching and verify the current source record through the canonical resource authorization path. Derive this behavior from the resource-policy mapping rather than maintaining a separate strict-type allowlist.
2. **authz** · high — `packages/search/src/acl.ts:60-60` (`clientIdsForObjectType`)
   - Check: Closed bundles do not deny unmapped search object types
   - Fingerprint: `packages/search/src/acl.ts#clientIdsForObjectType`

   **Evidence**
   Introduced by the PR's resource mapping. SEARCH_TYPE_RESOURCE covers only a subset of searchable types (packages/search/src/acl.ts:41-54), and clientIdsForObjectType treats every unmapped type as unrestricted (lines 57-62). SEARCH_CLIENT_RESOURCES is derived solely from that map (packages/search/src/runAppSearch.ts:107-143). Thus a user with broad RBAC and a closed bundle naming only ticket read is correctly denied mapped client/contact/document types but can still search unmapped invoice, invoice_item, and invoice_annotation rows. Those indexers expose invoice number, client, total, status, line descriptions, and annotation content (packages/search/src/indexers/invoice.ts:27-42; invoice_item.ts:21-36; invoice_annotation.ts:20-35), despite closed-baseline authorization denying resources the bundle does not name (packages/authorization/src/kernel/providers/bundleProvider.ts:78-96,127-146).

   **Suggested fix**
   Create one exhaustive registry mapping every search object type to its canonical authorization resource and use it for permission filtering, bundle resolution, SQL policy compilation, and verification. Under a closed bundle, an absent or unmapped resource decision must be deny-all rather than unrestricted.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `41016742-c4d7-5fbc-88ba-fd290adc0986`: Security: authz in ticketVisibleToPrincipal

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4298** · merge `5b6086a639d5` · review card `f88cb3b3-e2a3-5995-ad67-03e4c9afbdc7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/acl.ts:277-277` (`ticketVisibleToPrincipal`)
   - Check: Application search bypasses canonical ticket row authorization
   - Fingerprint: `packages/search/src/acl.ts#ticketVisibleToPrincipal`

   **Evidence**
   Search treats every internal user as having unrestricted client access (packages/search/src/runAppSearch.ts:103-122). Its ticket verifier fetches only ticket_id and client_id and approves solely on client equality (packages/search/src/acl.ts:256-289); the adjacent comment explicitly states that portal board and contact visibility are not enforced (lines 273-276). Consequently a bundle-restricted internal user can search tickets outside their selected clients, while a contact-scoped portal user can search hidden same-client tickets and comments. Results expose indexed titles, subtitles, and snippets, and grouped counts are computed before per-row verification (packages/search/src/runAppSearch.ts:163-199). PR #4298 did not change search; following its ticket-scope boundary exposed this existing bypass.

   **Suggested fix**
   Build a canonical authorized-ticket relation and use it to filter both ticket and ticket-comment search hits and counts in SQL. Apply the same field projection used by ticket reads so search snippets cannot restore redacted fields.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b04ec46a-8f37-5add-9424-4f332163741c`: Security: authz in aclPredicateSql

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4282** · merge `e7a2619a1f7f` · review card `eb29a7d7-bd87-5d81-b80d-6a97a7a01774`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/acl.ts:105-105` (`aclPredicateSql`)
   - Check: Client portal search exposes other clients' indexed profile data
   - Fingerprint: `packages/search/src/acl.ts#aclPredicateSql`

   **Evidence**
   Client users receive client:read by default (server/migrations/utils/permissions/catalog.cjs:125) and authenticated callers reach runAppSearch through searchAppAction (server/src/lib/actions/searchActions.ts:74). Although resolveClientAccess scopes a client user to their own client (packages/search/src/runAppSearch.ts:116), client search documents contain the client name, billing email, and notes without setting clientScopeId (packages/search/src/indexers/client.ts:25), so upsert stores NULL (packages/search/src/upsert.ts:80). aclPredicateSql permits NULL client_scope_id for every type except ticket and ticket_comment (packages/search/src/acl.ts:103), and verifyResultVisibility admits client results because no client verifier is registered (packages/search/src/acl.ts:177). Consequently, a client user can invoke search with types=['client'] and matching terms to receive profile data belonging to other clients in the MSP tenant. The merged PR did not introduce this; the ownership investigation found it elsewhere.

   **Suggested fix**
   Populate clientScopeId from the declared ownership for client, contact, interaction, time-entry, and schedule index records, reindex existing rows, and make scoped search deny NULL ownership for every client-owned object type rather than maintaining a ticket-only strict list.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `07c462ff-b292-5128-b29f-5d197f528481`: Security: authz in resolveClientAccess

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4281** · merge `162d10617593` · review card `ae55c75b-e840-5f12-b356-b245a940561a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/runAppSearch.ts:116-116` (`resolveClientAccess`)
   - Check: Global search exposes records outside an internal user's bundle scope
   - Fingerprint: `packages/search/src/runAppSearch.ts#resolveClientAccess`

   **Evidence**
   `resolveClientAccess` explicitly returns `{ mode: 'all' }` for every non-client user at packages/search/src/runAppSearch.ts:116-122. `runAppSearch` uses that unrestricted value for both the SQL query and visibility verifier at :159-186, then returns result titles, subtitles, snippets, URLs, and per-type counts (:124-137 and :188-199). Consequently, an internal user with coarse `ticket:read`, `project:read`, or `asset:read` permission but a narrowing bundle can search for records belonging to other clients and receive their indexed content. This path is shared by the in-app search and public REST search endpoint (:140-149), which is also used by MCP. The merged PR did not introduce this defect; its client-portfolio design exposed the pre-existing authorization bypass.

   **Suggested fix**
   Make search consume the canonical authorization subject and apply the same per-resource read policy as normal list/detail paths. Compile supported relationship rules into the search query and fail closed or perform authoritative per-record evaluation for rules the search index cannot represent; do not use an internal-user `mode: all` shortcut.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `450c93d7-70fe-58fb-8c4e-8049b39856c9`: Security: authz in projectTaskCommentIndexer

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4055** · merge `e23802c60892` · review card `83dddd6b-68d8-589f-8b35-4e2898385754`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/indexers/project_task_comment.ts:78-78` (`projectTaskCommentIndexer`)
   - Check: Client portal users can search MSP-internal project task comments
   - Fingerprint: `packages/search/src/indexers/project_task_comment.ts#projectTaskCommentIndexer`

   **Evidence**
   This was found elsewhere during the investigation; the merged PR did not introduce it. The indexer stores every non-deleted task-comment body and marks it only with `project:read` and the project's client ID (`packages/search/src/indexers/project_task_comment.ts:35-75`). Default PSA client roles hold `project:read` (`server/migrations/utils/permissions/catalog.cjs:227`), `searchAppAction` accepts any authenticated user (`server/src/lib/actions/searchActions.ts:74-91`), and ordinary PSA tenants use the raw index (`packages/search/src/projectSearchAccess.ts:72-74`). The task-comment visibility verifier checks only the parent project's client ID and never requires an internal principal, portal project visibility, or an allowed comment audience (`packages/search/src/acl.ts:358-373`). Therefore a PSA client-portal user can invoke `searchAppAction` with `types: ['project_task_comment']` and common or guessed terms and receive `ts_headline` snippets of internal MSP task comments (`packages/search/src/query.ts:333-340`), including comments on contact-scoped projects they cannot open.

   **Suggested fix**
   Exclude `project_task_comment` from client-principal search until search has a pre-ranking authorized relation for these records. If requester-comment search is required, construct that relation from the canonical portal project visibility, task visibility, requester audience, and contact participation predicates before ranking, pagination, and counts; native task comments must remain internal-only.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `683d6ed3-3733-569e-83a3-d6bf292ad5bc`: Security: authz in toSearchDoc

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4121** · merge `67a30765fd98` · review card `5228a22e-95ae-5923-8ccb-157137da673d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/indexers/client.ts:34-34` (`toSearchDoc`)
   - Check: Client-portal search exposes other companies' records
   - Fingerprint: `packages/search/src/indexers/client.ts#toSearchDoc`

   **Evidence**
   client.ts:25-39 indexes every tenant client's name, billing email, and notes with requiredPermission=client:read but no clientScopeId. Because acl.ts:105-133 permits NULL-scoped results for object type client, authenticated portal users with the default client:read permission can search for and receive records belonging to other companies in the MSP tenant, including billing emails and note snippets. No client visibility verifier subsequently removes those results. This defect was found elsewhere during investigation of the PR's search-index changes and was not introduced by the merged PR.

   **Suggested fix**
   Set clientScopeId to the indexed client's client_id, require non-null client scope for client search documents, add a client visibility verifier, and rebuild the index. Add a behavioral test proving a portal user can find their own company but not another company.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `07455368-7149-5993-a8a8-a278167bb71c`: Security: authz in toSearchDoc

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4121** · merge `67a30765fd98` · review card `5228a22e-95ae-5923-8ccb-157137da673d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/indexers/contact.ts:88-88` (`toSearchDoc`)
   - Check: Client-portal search exposes other clients' contacts
   - Fingerprint: `packages/search/src/indexers/contact.ts#toSearchDoc`

   **Evidence**
   contact.ts:74-92 indexes contact names, email, role, phone, notes, and PR-added location names and cities, but its ACL contains only requiredPermission=contact:read and omits clientScopeId. acl.ts:98-133 treats a NULL client_scope_id as visible to scoped client users for every object type except tickets and ticket comments, while acl.ts:177-198 has no contact visibility verifier to reject the result. Default client-portal roles receive contact:read, and searchAppAction accepts authenticated client users, so a portal user for client A can search known names, phone fragments, locations, or cities and receive client B's contact title, subtitle, snippet, and URL. The merged PR did not create the omitted scope, but directly broadened the searchable cross-client data with location details.

   **Suggested fix**
   Select ct.client_id in the indexer and store it as ACL clientScopeId, classify contact as requiring non-null client scope, register a contact visibility verifier, and rebuild existing search documents. Add a behavioral test proving a client-A portal user cannot find a client-B contact by either contact or location data.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `2b2f638a-1941-5b1c-8c03-0fa14440df56`: Security: authz in verifyResultVisibility

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4038** · merge `d8bbb2cd76ea` · review card `66d84fa9-4544-599f-ada7-c122f145f01e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/search/src/acl.ts:184-184` (`verifyResultVisibility`)
   - Check: Global search bypasses record-level authorization bundles for multiple indexed resources
   - Fingerprint: `packages/search/src/acl.ts#verifyResultVisibility`

   **Evidence**
   An authenticated MSP user with coarse read permissions but a narrowing authorization bundle can retrieve records that canonical application paths deny. Internal users are assigned unrestricted client access in packages/search/src/runAppSearch.ts:103-121; runAppSearch then filters only by coarse permissions and delegates to the search ACL at packages/search/src/runAppSearch.ts:150-186. The verifier admits every type without a registered verifier at packages/search/src/acl.ts:184-188, while its ticket, project, and document verifiers only check existence/client ownership at packages/search/src/acl.ts:277-288, packages/search/src/acl.ts:327-355, and packages/search/src/acl.ts:376-392. Consequently, a restricted technician can search for a denied ticket, asset, project, or document and receive identifiers, URLs, titles, serial numbers, attributes, descriptions, or content snippets indexed at packages/search/src/indexers/ticket.ts:27-42, packages/search/src/indexers/asset.ts:30-47, packages/search/src/indexers/project.ts:21-33, and packages/search/src/indexers/document.ts:40-50. Search returns indexed-body excerpts through packages/search/src/query.ts:333-340. Canonical reads do enforce the missing policies: ticket bundle decisions are evaluated at packages/tickets/src/lib/ticketRecordAuthorization.ts:149-177 and :245-260, project decisions at packages/projects/src/lib/projectReadAuthorization.ts:109-145, asset decisions at packages/authorization/src/assetReadAuthorization.ts:191-211, and document/linked-asset decisions at shared/lib/documentAuthorization.ts:355-425. Both authenticated in-app search and internal-user API-key search reach this code through server/src/lib/actions/searchActions.ts:74-91 and server/src/lib/api/controllers/ApiSearchController.ts:56-68. The merged PR did not introduce the general bypass: it revised the ticket verifier but retained the pre-existing assumption that internal users have unrestricted access, and this investigation found the same pattern across other indexed resources.

   **Suggested fix**
   Build an authorization-aware search relation before matching, ranking, pagination, and counts. Resolve the caller's current bundle rules once, use canonical batch authorization adapters for every policy-bearing object type and its descendants, remove denied rows, and apply authorization redactions before constructing search vectors or snippets. Fail closed when an indexed type requiring record authorization has no adapter. Add behavioral coverage through both the server action and REST endpoint using restricted ticket, asset, project, and document bundle assignments.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5dda213a-bfbe-5b51-a215-eee29c1b0aeb`: Security: authz in search

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4067** · merge `ff474b7a75c7` · review card `746e3c01-0bbb-5dd5-af75-568a5922aa60`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiSearchController.ts:56-56` (`search`)
   - Check: Act-as search derives its entire ACL from the delegated human
   - Fingerprint: `server/src/lib/api/controllers/ApiSearchController.ts#search`

   **Evidence**
   An allow-act-as service principal with no ticket, client, contact, or document read grants can select a privileged active human and call GET /api/v1/search. server/src/lib/api/controllers/ApiSearchController.ts:59-68 passes only apiRequest.context.user—the substituted human—to runAppSearch and performs no principal-aware permission check. packages/search/src/runAppSearch.ts:150-186 derives allowed object types, permissions, query ACLs, counts, and final row visibility exclusively from that human, so the response exposes the human's visible titles, snippets, URLs, and counts. PR 4067 introduced exploitability through global act-as handling; this search controller was found elsewhere and was unchanged by the PR.

   **Suggested fix**
   Change search authorization to accept the complete ApiContext and intersect both subjects' type permissions and row-level ACLs before querying and verifying results. Add a behavioral test proving that a zero-permission principal acting as a privileged human receives no borrowed search results.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `27b2ebaf-2ce9-5bef-958b-e5c310940d4c`: Security: authz in ApiSearchController.search

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4297** · merge `03672300a1aa` · review card `aec56065-95c1-53c3-beca-35153b1a4c1f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiSearchController.ts:63-63` (`ApiSearchController.search`)
   - Check: REST search drops API-key-specific bundle assignments
   - Fingerprint: `server/src/lib/api/controllers/ApiSearchController.ts#ApiSearchController.search`

   **Evidence**
   The API authentication boundary retains apiKeyId in the authenticated context (server/src/lib/api/controllers/ApiBaseController.ts:80-90), but ApiSearchController.search passes only context.user to runAppSearch (server/src/lib/api/controllers/ApiSearchController.ts:59-68). resolveReadableScope consequently calls resolveAuthorizationSubject without the key identity (packages/authorization/src/subject/readScope.ts:101-106). Bundle assignment resolution includes api_key targets only when subject.apiKeyId is present (packages/authorization/src/bundles/service.ts:1086-1101). A key assigned a restrictive or closed bundle can call GET /api/v1/search and receive records allowed by its owner's RBAC/user/role/team assignments rather than the key-specific restriction. This was found in the pre-existing API boundary; the merged PR's new bundle-aware search resolver did not close it.

   **Suggested fix**
   Pass the complete authenticated principal, including apiKeyId, through runAppSearch, resolveClientAccess, resolveSearchPrincipal, and resolveReadableScope. Construct the authorization subject from that principal exactly as other API authorization paths do.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
