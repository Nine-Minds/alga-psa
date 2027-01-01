# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `442d790d-67cc-59da-9b9d-5b6f349cb18b`: Security: authz in assertAssetGroupAssetsUpdatable

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4182** · merge `368174f785e3` · review card `7a1bc14d-aaf0-5a43-89cb-126627afe381`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/lib/assetGroupAuthorization.ts:45-45` (`assertAssetGroupAssetsUpdatable`)
   - Check: Empty-group mutations enforce client read scope but ignore client update scope
   - Fingerprint: `packages/assets/src/lib/assetGroupAuthorization.ts#assertAssetGroupAssetsUpdatable`

   **Evidence**
   The PR-added assertAssetGroupAssetsUpdatable checks only isAssetClientReadAllowed at assetGroupAuthorization.ts:52-59 and returns immediately for an empty asset list at :60-61. Authorization bundles are action-specific, and isAssetClientActionAllowed exists specifically to evaluate client-level restrictions for update at :273-306. An API principal with coarse asset:update and read access to a client, but whose asset:update selected_clients rule excludes that client, can POST an empty group because ApiAssetGroupController.create calls this helper at server/src/lib/api/controllers/ApiAssetGroupController.ts:154-163. The same weakness reaches update/delete of existing empty groups through lockAndAuthorizeAssetGroupMembers at assetGroupAuthorization.ts:32-41 and contact changes through lockAndAuthorizeAssetGroupClient at :20-29. This defect is in code introduced by the merged PR.

   **Suggested fix**
   Before the empty-list return, require both client read visibility and isAssetClientActionAllowed(trx, tenant, context, clientId, 'update'). Preserve per-asset update checks for non-empty groups and add behavioral coverage where read scope allows a client but update scope excludes it.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ba0d6f41-a12a-5b57-a995-b01cef1d3acb`: Security: authz in getAssetTicketContactOptions

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4185** · merge `d70e14c73151` · review card `f8ece0a4-b30e-555b-be8d-cbe9efec346d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetGroupActions.ts:448-448` (`getAssetTicketContactOptions`)
   - Check: Ticket-contact lookup exposes contacts from unreadable assets
   - Fingerprint: `packages/assets/src/actions/assetGroupActions.ts#getAssetTicketContactOptions`

   **Evidence**
   A restricted authenticated user can invoke `getAssetTicketContactOptions` with the UUID of an asset outside their record scope. The action checks only coarse `asset:read` at packages/assets/src/actions/assetGroupActions.ts:448-455 and passes the arbitrary ID directly to `resolveAssetTicketContactOptions` at :457-459. That resolver returns every shared-workspace user's contact ID and full name at shared/models/assetTicketContactModel.ts:28-42, or the hidden asset's assignee ID and name at :47-56, without any asset or whole-group authorization. The merged PR did not introduce this defect; the investigation found it in an adjacent action left outside the new authorization service.

   **Suggested fix**
   Create an authorized contact-options service that first authorizes the requested asset in the same transaction and, when it belongs to a shared workspace, applies the PR's whole-group read decision before loading contacts. Keep missing and denied IDs indistinguishable.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d69a3401-5354-50a7-a19a-696b19b9a375`: Security: authz in setAssetGroupOwner

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4172** · merge `21c76adce004` · review card `483cbbdd-2357-55b1-8aba-6a9bb007c630`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetGroupActions.ts:307-307` (`setAssetGroupOwner`)
   - Check: Changing a group owner reassigns unauthorized member assets
   - Fingerprint: `packages/assets/src/actions/assetGroupActions.ts#setAssetGroupOwner`

   **Evidence**
   setAssetGroupOwner performs only the coarse asset:update check at packages/assets/src/actions/assetGroupActions.ts:307-320 and then calls setGroupOwner. That helper resolves the group and iterates every member, calling setAssetAssignee for each asset at packages/assets/src/lib/assetGroups.ts:347-377, without evaluating asset:read or asset:update record rules. A restricted operator who knows a group ID can directly invoke the server action against a group containing assets outside their same_team update scope and reassign every member to another contact. The transaction also returns full group details and publishes asset changes. The merged PR did not introduce this defect; the investigation found it in the related group-assignment path.

   **Suggested fix**
   Introduce a transactional asset-group mutation guard that resolves the group and all affected member assets, requires read visibility and asset:update authorization for every member before any write, and then performs the propagation atomically. Reuse it across all group mutations that alter members, assignees, or asset fields.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `8d2eacbf-c3c2-532b-b5ba-c790a2b9158f`: Security: authz in updateAssetGroup

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4011** · merge `928e9ff0f7e7` · review card `9fd9b804-65ef-5462-ae5f-146f31195a68`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetGroupActions.ts:223-223` (`updateAssetGroup`)
   - Check: Asset group updates can mutate update-denied member assets
   - Fingerprint: `packages/assets/src/actions/assetGroupActions.ts#updateAssetGroup`

   **Evidence**
   updateAssetGroup checks only coarse asset:update permission before accepting an arbitrary group ID and patch (packages/assets/src/actions/assetGroupActions.ts:223-240). The underlying updateGroupRow operation can clear assignments from every member when the group kind changes and update every member asset when the location changes (packages/assets/src/lib/assetGroups.ts:417-494, especially 454-460 and 481-483). No record-level update decision is made for the group's current or proposed member assets. A restricted operator can therefore target a group containing off-team assets and indirectly modify all of them despite their asset:update decisions being denied. PR 4011 did not introduce this defect; it was found in another asset mutation family.

   **Suggested fix**
   Before any group or member write, atomically authorize asset:update for every affected current and proposed member through a reusable batch asset-action guard.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7fe06db5-c59a-5b62-ba1e-5ce3624dbc04`: Security: authz in addAssetsToGroup

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4200** · merge `4ea29b5bd3d2` · review card `95c2ea04-0426-5b1b-96ad-807780c39584`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetGroupActions.ts:265-265` (`addAssetsToGroup`)
   - Check: Group membership can mutate bundle-restricted assets
   - Fingerprint: `packages/assets/src/actions/assetGroupActions.ts#addAssetsToGroup`

   **Evidence**
   addAssetsToGroup requires only coarse asset:update and forwards arbitrary assetIds to addAssetsToGroupRows (packages/assets/src/actions/assetGroupActions.ts:265-280). The lower operation inserts group membership and can change each asset's assignee and location, or clear its assignee for a shared workspace (packages/assets/src/lib/assetGroups.ts:231-304), but neither layer applies record-level read/update authorization. A user narrowed to a subset of assets can substitute another same-client asset ID and move or reassign that restricted asset. The merged PR did not introduce this; it inspired discovery of the same missing update gate elsewhere.

   **Suggested fix**
   Resolve and authorize every supplied asset with both canonical read and update checks inside the group transaction before applying any membership, assignee, location, or history changes. Abort the entire batch if any asset is unauthorized.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `fb8a4a0b-5245-5225-a3ac-fea6fc4401ac`: Security: authz in authorizeCustodyEpisode

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4063** · merge `86b0de07065f` · review card `c8cef344-7d79-5c1b-a1e9-567885da6f7f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/lib/custody/service.ts:88-88` (`authorizeCustodyEpisode`)
   - Check: Custody mutations enforce asset read scope instead of update scope
   - Fingerprint: `packages/assets/src/lib/custody/service.ts#authorizeCustodyEpisode`

   **Evidence**
   An authenticated user can have coarse asset:update permission while an authorization bundle allows reading a particular asset but denies updating it; the repository explicitly supports different per-action decisions at packages/authorization/src/assetReadAuthorization.ts:153-168. The mutation entry point checks only coarse asset:update at packages/assets/src/actions/assetCustodyActions.ts:70-81. authorizeCustodyEpisode then authorizes the episode through assertAssetReadable/isAssetReadAllowed at packages/assets/src/lib/custody/service.ts:70-103, after which recordCustodyEventInTransaction performs the write at packages/assets/src/lib/custody/service.ts:205-212; updateCustodyService has the same problem at lines 228-246. Because the user has read access, they can legitimately obtain the custody ID and then invoke move, hand-off, ship, receive, return, or update actions despite lacking record-level asset:update; returning custody can also change the asset status at packages/assets/src/lib/custody/recordCustodyEvent.ts:138-148. The merged PR did not introduce this defect; tracing the custody authorization used by the new RMA work found it elsewhere. The risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Replace the read-only assertion with a shared action-aware asset guard, and make authorizeCustodyEpisode accept the required action. Pass update for every custody mutation, including opening custody and receiving an existing asset, while retaining read for query paths. Evaluate the action decision inside the same transaction as the write and add a behavioral test where read is allowed, update is denied, and every custody table and asset status remains unchanged.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b6f3a377-5421-5073-a78c-6ac5e28ddc7a`: Security: authz in deployReplacement

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4063** · merge `86b0de07065f` · review card `c8cef344-7d79-5c1b-a1e9-567885da6f7f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/inventory/src/actions/rmaActions.ts:632-632` (`deployReplacement`)
   - Check: Stock-RMA replacement deployment bypasses asset update authorization
   - Fingerprint: `packages/inventory/src/actions/rmaActions.ts#deployReplacement`

   **Evidence**
   A user with inventory:update but without asset:update for the linked asset can obtain an RMA they are allowed to read and invoke deployReplacement with its ID. The action checks only inventory:update at packages/inventory/src/actions/rmaActions.ts:632-637, while loadRma performs only tenant and RMA-ID filtering at lines 108-116. It then directly rewrites the asset's serial_number, stock_unit_id, and MAC attributes at lines 649-661 and relinks the stock units at lines 662-688 without either coarse asset:update or the record-level asset update decision. This is precisely the boundary the PR's warranty transitions enforce through assetGate(..., 'update') at packages/inventory/src/actions/rmaWarrantyActions.ts:52-61. The merged PR did not introduce the defect; its correctly gated warranty path exposed the older stock-RMA path. The risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Before any deployment write, require coarse asset:update and evaluate isAssetActionAllowed(..., 'update') for rma.asset_id within the transaction. Generalize the stock-RMA loader to accept the actor and required record action so every stock workflow that writes a linked asset uses the same authorization mechanism, then add a behavioral test proving a read-allowed/update-denied actor cannot alter the asset, units, movement ledger, or RMA.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `564aa7b8-e06d-51fe-9e86-86c65b4f4122`: Security: authz in openWarrantyClaimCore

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4063** · merge `86b0de07065f` · review card `c8cef344-7d79-5c1b-a1e9-567885da6f7f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/inventory/src/lib/rma/warrantyTransitions.ts:189-189` (`openWarrantyClaimCore`)
   - Check: The generic warranty action accepts unauthorized ticket associations
   - Fingerprint: `packages/inventory/src/lib/rma/warrantyTransitions.ts#openWarrantyClaimCore`

   **Evidence**
   openWarrantyClaim is exposed to a client component at packages/inventory/src/components/rma/NewWarrantyClaimDialog.tsx:1-13 and invoked as a server action at lines 91-97. Its schema accepts a caller-controlled ticket_id at packages/inventory/src/lib/rma/warrantySchemas.ts:40-48. For an asset without open custody, openWarrantyClaimCore validates only the asset, then copies that unverified ticket ID into the RMA at packages/inventory/src/lib/rma/warrantyTransitions.ts:197-230. An actor authorized to create a claim for asset A but denied access to same-tenant ticket T can submit T's UUID, create an unauthorized association, and receive T's ticket_number because the post-write reload joins tickets and selects that field at packages/inventory/src/actions/rmaWarrantyActions.ts:28-31 and packages/inventory/src/lib/rmaCaseQuery.ts:26-38. The ticket-aware composition wrapper correctly calls authorizeTicketRecordAccess at packages/msp-composition/src/tickets/rmaTicketActions.ts:27-38, but the directly exposed generic action bypasses it. The merged PR did not introduce this defect; it was found while tracing its asset, custody, and ticket trust boundaries. The risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Remove ticket_id from the directly exposed generic action and make ticket association available only through the ticket-aware composition command, or inject a ticket authorization resolver into the core and authorize the explicit ticket in the insertion transaction. Resolve and conceal missing or denied tickets consistently, and reject cross-client asset/ticket associations unless the product explicitly supports them.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6666bd9f-c43e-5330-aa3f-7161c0cd59a9`: Security: authz in isAssetActionAllowed

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4173** · merge `16e9e5273a64` · review card `079c3a51-3f19-5085-8460-d20b40f075f1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/authorization/src/assetReadAuthorization.ts:168-168` (`isAssetActionAllowed`)
   - Check: Asset authorization helpers discard bundle scope constraints
   - Fingerprint: `packages/authorization/src/assetReadAuthorization.ts#isAssetActionAllowed`

   **Evidence**
   The investigation found this pre-existing defect through PR 4173's authorization model; the PR did not introduce it. The PR's behavioral test explicitly demonstrates that the kernel can return `decision.allowed === true` while `decision.scope.constraints` excludes the record at packages/assets/src/actions/clientLookupActions.authz.test.ts:175-194. Nevertheless, `isAssetActionAllowed` returns only `readDecision.allowed` or `actionDecision.allowed` at packages/authorization/src/assetReadAuthorization.ts:183-190, and `filterReadableAssets` repeats the error at lines 224-231. The bundle provider places constraints into the scope without marking it denied at packages/authorization/src/kernel/providers/bundleProvider.ts:103-108. Thus an authenticated user with `asset:read` and a bundle constraint such as `client_id = A` can call `listAssets`, whose filtering path uses this helper at packages/assets/src/actions/assetActions.ts:2393-2405, and receive client B's assets; by-ID reads and constrained mutations use the same flawed decision interpretation.

   **Suggested fix**
   Add one reusable, fail-closed scope evaluator that applies every kernel constraint to a normalized authorization record or compiles it into scoped SQL. Require all per-record and batch asset authorization helpers to use that evaluator rather than treating `decision.allowed` as the final result.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a8748590-f689-57dc-b8f4-c24421f78c47`: Security: authz in authUser

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4098** · merge `7a70fcc60f58` · review card `9e3e4381-9773-509d-84a6-24a337a11080`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetCustodyController.ts:67-67` (`authUser`)
   - Check: Custody REST writes drop API-key-specific authorization bundles
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetCustodyController.ts#authUser`

   **Evidence**
   API authentication stores the verified key identity separately as context.apiKeyId (server/src/lib/api/middleware/apiMiddleware.ts:270-274), but authUser reconstructs the principal using only user_id, user_type, clientId, and roles (server/src/lib/api/controllers/ApiAssetCustodyController.ts:67-74). The preliminary guard evaluates only asset:read with the API key identity (server/src/lib/api/controllers/assetReadGuard.ts:64-71), while the PR's new mutation gate builds its asset:update context from the incomplete authUser object (packages/assets/src/lib/custody/service.ts:95-100,169-174). Direct API-key bundle assignments are included only when apiKeyId reaches resolveAuthorizationSubjectForUser (packages/authorization/src/assetReadAuthorization.ts:85-92; packages/authorization/src/bundles/service.ts:924-932). Consequently, a key whose owner is broadly authorized but whose key-specific asset:update bundle restricts it to a team can POST custody changes to any asset the key may read, because the update decision omits the key's narrowing rule. The merged PR introduced the new update decision but did not change this dependent principal mapper, leaving API-key callers able to bypass the intended fix.

   **Suggested fix**
   Use a shared ApiContext-to-AssetAuthUser mapper that preserves context.apiKeyId, client scope, roles, and user type, and use it for every custody service call. Exercise an API key with distinct read and update bundle scopes through both custody POST routes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `fe6a7dee-224e-55bb-a56d-d58a5fb056ba`: Security: authz in guardedAsset

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4023** · merge `1688b9a2a13a` · review card `d85d1b21-05a3-58dd-83e2-11020a906f2f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetCustodyController.ts:97-97` (`guardedAsset`)
   - Check: Asset custody writes evaluate the asset read bundle instead of the update bundle
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetCustodyController.ts#guardedAsset`

   **Evidence**
   POST custody routes call guardedAsset with action update (server/src/lib/api/controllers/ApiAssetCustodyController.ts:125-133,140-143). guardedAsset checks coarse asset:update RBAC but then calls guardAssetRead (server/src/lib/api/controllers/ApiAssetCustodyController.ts:97-106), whose kernel request is hardcoded to action read (server/src/lib/api/controllers/assetReadGuard.ts:64-71). The shipped Restricted Asset Operator bundle deliberately uses selected_clients for asset:read and same_team for asset:update (packages/authorization/src/bundles/starterBundles.ts:43-49). Such an operator can therefore open custody or record events for a readable selected-client asset outside their update team, despite the update rule denying it. The merged PR did not introduce this defect; its new leverage marker identified assetReadGuard as the analogous pattern.

   **Suggested fix**
   Generalize assetReadGuard into an action-aware asset authorization guard, retaining the read wrapper for reads, and evaluate asset:update for custody writes. Use the existing isAssetActionAllowed mechanism so RBAC and bundle action semantics remain consistent across REST and server-action paths.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ab362762-b431-555f-a397-b9c69a94da4f`: Security: 2 findings in ApiAssetGroupController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4182** · merge `368174f785e3` · review card `7a1bc14d-aaf0-5a43-89cb-126627afe381`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetGroupController.ts:106-106` (`authorizeExistingAssetsForUpdate`)
   - Check: PR-added REST mutation checks ignore API-key-scoped narrowing rules
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetGroupController.ts#authorizeExistingAssetsForUpdate`

   **Evidence**
   Authenticated API context stores the verified key identity separately as context.apiKeyId at server/src/lib/api/middleware/apiMiddleware.ts:270-274. The PR-added authorizeExistingAssetsForUpdate and authorizeGroupForUpdate methods instead pass only context.user into the asset-group authorization helpers at ApiAssetGroupController.ts:106-126. resolveAuthorizationSubjectForUser includes API-key identity only when supplied explicitly or present on the user object (packages/authorization/src/assetReadAuthorization.ts:59-92), and bundle assignment resolution includes target_type='api_key' only when subject.apiKeyId is present (packages/authorization/src/bundles/service.ts:1018-1027). Consequently, a broadly privileged key owner can use a key assigned a selected-client/same-team narrowing bundle to mutate groups outside that key's scope: the coarse user permission passes, the key's bundle is never loaded, and create/update/delete/member/owner paths proceed. Other API resource controllers explicitly pass context.apiKeyId, for example ApiAssetController.ts:103-116. This defect is in authorization code added by the merged PR, although the REST mutations were even less constrained before it.

   **Suggested fix**
   Make the asset-group authorization helpers accept a verified API authorization subject or an explicit apiKeyId, and resolve the subject with resolveAuthorizationSubjectForUser(trx, tenant, user, context.apiKeyId). Apply the same composed subject consistently to every REST group read and mutation, including delegated-principal restrictions.
2. **authz** · high — `server/src/lib/api/controllers/ApiAssetGroupController.ts:224-224` (`addMembers`)
   - Check: REST member and contact mutations authorize only the supplied target, then disclose the whole restricted group
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetGroupController.ts#addMembers`

   **Evidence**
   The PR-added addMembers path locks the group but authorizes only the newly supplied asset IDs at ApiAssetGroupController.ts:234-240; it never authorizes existing members. removeMember similarly authorizes only the requested target at :254-259, and assertAssetGroupMemberUpdatableIfPresent explicitly returns without member authorization for a missing target at packages/assets/src/lib/assetGroupAuthorization.ts:89-104. Shared-workspace contact mutations check only the group client at ApiAssetGroupController.ts:273-286 and :315-323. Every path then returns getGroupWithDetails, exposing all member asset metadata and contact emails. Thus a same-team-restricted operator can target an allowed asset, a random absent asset ID, or a contact operation on a known mixed-scope group, mutate that group when applicable, and receive details for members the operator cannot read or update. The server-action implementation instead resolves existing members plus supplied IDs as one group scope at assetGroupAuthorization.ts:167-197. These incomplete checks were added by the merged PR.

   **Suggested fix**
   While holding the group mutation lock, authorize the stable existing member set together with every supplied addition or removal target before any write or detailed response. Apply whole-group authorization to contact mutations as well, or return a minimal response that cannot disclose member/contact details if client-only contact administration is intentionally permitted.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ffcb952f-285a-5476-b63a-451a013b3452`: Security: authz in requireContext

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4098** · merge `7a70fcc60f58` · review card `9e3e4381-9773-509d-84a6-24a337a11080`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetGroupController.ts:63-63` (`requireContext`)
   - Check: Asset-group REST API bypasses the group/member record authorization used by server actions
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetGroupController.ts#requireContext`

   **Evidence**
   requireContext performs only coarse asset permission checks (server/src/lib/api/controllers/ApiAssetGroupController.ts:63-76), after which list/get/create/update/delete and membership endpoints invoke raw group primitives directly (lines 98-222). In contrast, the corresponding server actions wrap these primitives in withAuthorizedAssetGroup so the group client and every member must pass record-level read/update policy (packages/assets/src/actions/assetGroupActions.ts:158-204,228-258,321-359). This matters because adding a member can reassign the restricted asset's contact and move its location, as well as writing membership/history (packages/assets/src/lib/assetGroups.ts:228-305). A coarse asset:update caller denied record-level update on a target asset can call the REST membership endpoint and mutate that asset anyway; coarse asset:read likewise exposes restricted group/member details. This existed outside the merged PR.

   **Suggested fix**
   Route every REST operation through withAuthorizedAssetGroup/isAssetGroupOperationAllowed using an API-key-aware principal. Authorize the complete group scope and all supplied/current member assets in the same transaction before invoking the group primitives.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c135bd86-21a9-5cfc-96eb-d60ec4c2a0fa`: Security: authz in ApiAssetGroupController

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4185** · merge `d70e14c73151` · review card `f8ece0a4-b30e-555b-be8d-cbe9efec346d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetGroupController.ts:63-63` (`ApiAssetGroupController`)
   - Check: REST asset-group endpoints ignore record-level asset scope
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetGroupController.ts#ApiAssetGroupController`

   **Evidence**
   An API-key user with coarse asset permissions but a selected-client, portfolio, team, or assignment restriction can access excluded groups. `requireContext` checks only coarse `hasApiContextPermission` at server/src/lib/api/controllers/ApiAssetGroupController.ts:63-75. The list route accepts any tenant-local `client_id` and directly calls `listGroupsForClient` at :98-110; `getById` directly calls `getGroupWithDetails` at :142-148. That response includes member IDs, names, tags and statuses plus contact names and email addresses at packages/assets/src/lib/assetGroups.ts:564-609. The update, delete, member and contact routes likewise invoke low-level mutations without the PR's group-scope decision at ApiAssetGroupController.ts:157-283, allowing changes that propagate to excluded assets. The merged PR did not introduce this defect; its description explicitly left this adjacent REST controller outside scope.

   **Suggested fix**
   Construct an AssetAuthUser from the verified API context, including apiKeyId, and route every REST operation through `withAuthorizedAssetGroup` inside the deciding transaction. Authorize the requested client and supplied assets for creation, filter list results group-by-group, and authorize all current plus affected members before every mutation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ad318563-ec89-5fd8-8559-5ef81269b0eb`: Security: authz in requireAssetPermission

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4207** · merge `efa3db11121d` · review card `b640399f-44fe-54a0-a794-24df0cccab5c`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiAssetAuditController.ts:44-44` (`requireAssetPermission`)
   - Check: Site-audit endpoints bypass asset read and record-level authorization
   - Fingerprint: `server/src/lib/api/controllers/ApiAssetAuditController.ts#requireAssetPermission`

   **Evidence**
   The new controller's central guard checks only coarse asset RBAC at server/src/lib/api/controllers/ApiAssetAuditController.ts:44-56; mutations such as create require update but not read at lines 63-75. AssetAuditService.start selects every tenant asset matching caller-supplied client/location/status scope and returns the resulting items at server/src/lib/api/services/AssetAuditService.ts:79-116, while loadItems exposes asset names, tags, serial numbers and locations at lines 429-454. Thus a role with asset:update but no asset:read can POST an audit and read asset identities. A bundle-narrowed user can likewise snapshot, mark and complete assets outside their record-level read/update scope; completion writes history and last-audit fields for all snapshot assets at lines 239-299. The mobile capability correctly requires both permissions, but that client-side gate is bypassed by calling the API directly. This defect was introduced by the merged PR.

   **Suggested fix**
   Make audit authorization server-side and record-aware: require both asset:read and asset:update for mutations, batch-authorize every asset entering a snapshot, authorize marked assets for both read and update, and reauthorize all affected assets before completion. Reads must reject or filter audits containing assets the caller cannot read without leaking denied records or counts.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `8e0df237-b087-44cb-ade5-dda4b34cafab`: Security: enforce record scope across REST asset-group operations

Follow-up from card 6def2f3e-7510-5e51-a979-9efdec924529 (Security: authz in getAssetGroup), PR https://github.com/Nine-Minds/alga-psa/pull/4185, reviewed head f210b23fafbc3ecff05751029742f322ee5fb33c.

High-priority authorization finding: the unchanged /api/v1/asset-groups REST surface bypasses the group authorization boundary introduced for server actions and asset summaries. Source inspection confirms the bypass; no exploit probe was run during this follow-up triage. Reconfirm on current main before implementation.

Evidence: server/src/lib/api/controllers/ApiAssetGroupController.ts:71-78 checks only coarse hasPermission(user, 'asset', action). list at :98-110 calls listGroupsForClient; getById at :141-148 calls getGroupWithDetails. create/update/delete/member/owner/contact operations through :282 call raw model helpers without withAuthorizedAssetGroup/isAssetGroupOperationAllowed. Routes live under server/src/app/api/v1/asset-groups/. A caller with coarse permission but selected-client or member-level narrowing can reach group metadata, member names and contact data, or mutate a group outside record scope. Tenant-local model invariants do not enforce caller record scope.

Required repair: reuse the shared group authorization mechanism in packages/assets/src/lib/assetGroupAuthorization.ts. Authorize the tenant-local client and every existing/proposed member before list/detail/create/update/delete/member/owner/contact operations. Deny mixed-scope groups atomically; filter forbidden list results without leaking metadata/counts. Evaluate supplied client IDs and asset IDs and preserve verified API-key identity so key-specific narrowing applies. Perform authorization and associated reads/writes in the same transaction. Preserve coarse operation permissions and consistent non-disclosing denial responses; cover preliminary owner/kind reads too.

Acceptance: behavioral API/controller tests fail without the fix and prove allowed operations succeed, excluded-client and mixed-member groups are hidden, supplied forbidden members cannot be added, API-key-targeted restrictions are respected, tenant boundaries hold, and all forbidden mutation variants leave database state unchanged. Exercise actual REST authentication and routes in live smoke with isolated fixtures and verified cleanup. Passing asset-summary tests alone does not satisfy this card.

Dossier: [redacted internal path] ; durable guide [redacted internal path]. The source card records this as an adjacent unguarded surface, not secured by PR 4185. Coordinate with the source card and reuse its shared boundary once available; avoid reimplementing authorization policy in the controller.
