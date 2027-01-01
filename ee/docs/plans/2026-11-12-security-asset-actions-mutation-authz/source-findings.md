# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `057edd32-447e-525d-9124-b6543346192b`: Security: tenant-scoping in updateAssetRecord

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4300** · merge `1d5e02cc4924` · review card `9f26c5c0-b550-5acc-9c75-735697c4081a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · high — `packages/assets/src/actions/assetActions.ts:1579-1579` (`updateAssetRecord`)
   - Check: Asset client reassignment checks only the asset's old scope
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#updateAssetRecord`

   **Evidence**
   `updateAssetSchema` permits `client_id` changes (`packages/assets/src/lib/schemas/asset.schema.ts:226-266`). The wrapper's authorization hook checks the current asset by ID (`packages/assets/src/actions/assetActions.ts:1773-1778`), but `updateAssetRecord` later constructs and writes `baseUpdateData`, including a replacement `client_id`, without authorizing the resulting asset (`packages/assets/src/actions/assetActions.ts:1541-1559,1579-1583`). Thus a user with access to an asset under client A can reassign it to an out-of-scope client B, modifying B's inventory and associated grouping/billing state. The PR did not introduce this defect; it was found in the analogous update path.

   **Suggested fix**
   Retain the pre-image authorization, then evaluate the fully merged post-update asset record before applying any client reassignment or dependent side effects.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d4ba3489-f81f-50ed-897f-818abce2b477`: Security: authz in updateClientAssetPrefix

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4250** · merge `ef50a08a6a0a` · review card `e4207c5f-5e66-53e4-9c3f-5e7930c8ce80`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetNumberingActions.ts:182-182` (`updateClientAssetPrefix`)
   - Check: Client admins can enumerate other clients and alter their asset numbering
   - Fingerprint: `packages/assets/src/actions/assetNumberingActions.ts#updateClientAssetPrefix`

   **Evidence**
   A client Admin can call listAssetClientPrefixes because it uses client-capable settings:read; the response enumerates every active client's ID, name and asset prefix (packages/assets/src/actions/assetNumberingActions.ts:155-161). The same caller then passes settings:update and supplies any returned clientId to updateClientAssetPrefix, which updates that other client's numbering prefix without checking client ownership or MSP principal type (lines 182-203). The surface also exposes tenant-wide asset-tag audit data and asset tag examples (lines 147-179), and permits marking audits resolved or activating tenant-wide uniqueness (lines 205-221). The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Gate the asset-numbering administration actions on an MSP-only permission such as system_settings:read/update and reject client principals before performing enumeration or writes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `50024804-c848-5b3c-8fe5-f1f491a01694`: Security: authz in createMinimalAssetForLabelIntake

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4210** · merge `41626b1e2bff` · review card `4e1fb8f8-d183-56c1-995b-53e6319d5268`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetNumberingActions.ts:28-28` (`createMinimalAssetForLabelIntake`)
   - Check: Label-first asset creation bypasses client-scoped authorization
   - Fingerprint: `packages/assets/src/actions/assetNumberingActions.ts#createMinimalAssetForLabelIntake`

   **Evidence**
   Introduced by the merged PR. The directly invocable server action accepts an untrusted clientId and checks only coarse asset:create permission before reserving a number and creating an asset for that client (packages/assets/src/actions/assetNumberingActions.ts:28-41). createAssetInTransaction persists that client_id and explicitly relies on its caller for permission checks (packages/assets/src/actions/assetActions.ts:1156-1197,1233-1238). An authenticated operator whose authorization bundle restricts asset creation to client A can therefore invoke this action with client B's UUID and create an asset in B. The scan-resume variant has the same defect: completeScannedAssetReservation creates an asset for the reservation's client after only the coarse permission check (packages/assets/src/actions/assetNumberingActions.ts:61-80). In contrast, the REST controller correctly evaluates the asset:create record context for the submitted client before creation (server/src/lib/api/controllers/ApiAssetController.ts:184-197).

   **Suggested fix**
   Create a shared asset-create authorization helper that evaluates the authorization kernel for resource asset, action create, and the target client inside the write transaction. Require it for label-first creation, scanned-reservation completion, and all reservation creation or lookup paths before returning or consuming client-bound data.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b84687d3-478a-5214-9a53-68ef37f95bef`: Security: authz in assignAssetContact

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4098** · merge `7a70fcc60f58` · review card `9e3e4381-9773-509d-84a6-24a337a11080`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetAssignmentActions.ts:127-127` (`assignAssetContact`)
   - Check: Contact reassignment requires only record-level read, not update
   - Fingerprint: `packages/assets/src/actions/assetAssignmentActions.ts#assignAssetContact`

   **Evidence**
   assignAssetContact checks coarse asset:update, but its transaction authorizes the target with loadReadableAssetById only (packages/assets/src/actions/assetAssignmentActions.ts:127-147). That helper evaluates asset:read, not asset:update (packages/authorization/src/assetReadAuthorization.ts:279-293). A restricted operator whose bundle permits reading an asset but denies updating it can therefore call this exported server action and reach setAssetAssignee, which changes assets.contact_name_id, closes/creates assignment rows, and writes asset history (shared/models/assetAssignmentModel.ts:151-204). The existing test covers unreadable assets but not the read-allowed/update-denied policy split (packages/assets/src/actions/assetAssignmentActions.authorization.test.ts:92-117). This is a pre-existing same-pattern defect found outside the PR.

   **Suggested fix**
   Inside the write transaction, load the asset identity and require isAssetActionAllowed(..., 'update'), which already composes read visibility with update narrowing. Preserve the indistinguishable not-found response for unreadable assets and add a behavioral read-allowed/update-denied test.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `43805c5b-6ddc-5f39-a767-674ccf115d65`: Security: 2 findings in assetActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4173** · merge `16e9e5273a64` · review card `079c3a51-3f19-5085-8460-d20b40f075f1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/assets/src/actions/assetActions.ts:1329-1329` (`createAsset`)
   - Check: Asset creation bypasses client-scoped authorization bundles
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#createAsset`

   **Evidence**
   The investigation found this pre-existing defect elsewhere; PR 4173 did not introduce it. `createAsset` checks only coarse `asset:create` permission at packages/assets/src/actions/assetActions.ts:1329-1343, then passes attacker-controlled data into the creation core. That core validates `client_id` at lines 1115-1116 but writes it directly into the new asset at lines 1165-1169 and 1197-1200 without a bundle/kernel decision. Consequently, a user assigned an `asset:create` selected-client bundle permitting client A can directly invoke the server action with client B's UUID and create an asset for B. The REST implementation enforces the missing invariant by authorizing the prospective `{ clientId }` before creation at server/src/lib/api/controllers/ApiAssetController.ts:179-192.

   **Suggested fix**
   Create a shared prospective-asset authorization operation used by both server actions and REST. After validation and inside the write transaction, authorize an `asset:create` record containing the requested client ID, including relationship templates and scope constraints, before any insert.
2. **authz** · high — `packages/assets/src/actions/assetActions.ts:1721-1721` (`updateAsset`)
   - Check: Authorized assets can be moved into an unauthorized client scope
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#updateAsset`

   **Evidence**
   The investigation found this pre-existing defect elsewhere; PR 4173 did not introduce it. `updateAsset` authorizes only the stored asset at packages/assets/src/actions/assetActions.ts:1736-1740 through `createAuthorizedAssetContextForUser`, which resolves and checks the current record at lines 665-674. The update schema accepts `client_id` at packages/assets/src/lib/schemas/asset.schema.ts:257-265, and the update core copies it into the database at packages/assets/src/actions/assetActions.ts:1528-1546. A user whose `asset:update` selected-client bundle permits client A can therefore update an authorized asset in A with `{client_id: B}`, moving it into a client the bundle excludes. The REST controller correctly checks both current and proposed records at server/src/lib/api/controllers/ApiAssetController.ts:76-90 and supplies the proposed client at lines 214-216.

   **Suggested fix**
   Authorize state transitions at both endpoints inside the update transaction: evaluate the stored authorization record and a projected record containing the proposed client ID and retained relationships. Share this transition-authorizer between server actions and REST.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `51a9dd41-724f-54f3-85fe-97e045b2b22f`: Security: authz in authorizedLinkedDocument

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4099** · merge `6bdd86e4e38c` · review card `27336a33-912c-57e3-bc50-b29f81c4d9c1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetNoteActions.ts:63-63` (`authorizedLinkedDocument`)
   - Check: Asset-note mutations evaluate document policies as read operations
   - Fingerprint: `packages/assets/src/actions/assetNoteActions.ts#authorizedLinkedDocument`

   **Evidence**
   The merged PR introduced this defect. authorizedLinkedDocument always calls authorizeAndRedactDocuments at packages/assets/src/actions/assetNoteActions.ts:63, whose kernel request hardcodes action: 'read' at shared/lib/documentAuthorization.ts:407-413. saveAssetNote checks coarse document:update permission and then uses this read-only decision before writing at packages/assets/src/actions/assetNoteActions.ts:144-166; deleteAssetNote does likewise before document deletion at lines 226-246. The policy UI permits separate document update/delete rules at ee/server/src/components/settings/policy/PolicyManagement.tsx:63-72, and bundle rules match the requested action exactly at packages/authorization/src/kernel/providers/bundleProvider.ts:73-77. A user whose document:read policy allows a client-B document but whose document:update or document:delete policy restricts them to client A can call PUT or DELETE /api/v1/assets/{id}/notes for an otherwise accessible client-B asset; the mutation-specific document restriction is never evaluated.

   **Suggested fix**
   Create an action-aware document authorization primitive that requires read visibility and evaluates the requested create, update, or delete action inside the mutation transaction. Use it for every asset-note branch instead of treating read authorization plus coarse RBAC as mutation authorization.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f62ae476-48a9-57b8-a651-1d5ec57b387d`: Security: authz in deleteAssetNote

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4123** · merge `15144c26ef1c` · review card `654748eb-2a57-5759-b80b-f1e8d6e0fd68`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetNoteActions.ts:188-188` (`deleteAssetNote`)
   - Check: Any authenticated user can unlink or destroy asset notes
   - Fingerprint: `packages/assets/src/actions/assetNoteActions.ts#deleteAssetNote`

   **Evidence**
   DELETE /api/v1/assets/{id}/notes invokes deleteAssetNote through runWithApiKeyOrSession without the GET route's asset guard (server/src/app/api/v1/assets/[id]/notes/route.ts:120-133). withAuth supplies authentication only, and deleteAssetNote performs no permission or record check before clearing notes_document_id and, when delete_document=true, deleting block content, associations, and the document itself (packages/assets/src/actions/assetNoteActions.ts:188-237). An authenticated user with no asset:update or document:delete authority can therefore destroy notes for any known tenant asset. This route is outside ApiAssetController and was found elsewhere. Risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Require coarse and record-level asset update authorization plus appropriate document mutation authorization before changing or deleting the note document, and keep all checks and writes in the existing transaction.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `1c3fb645-8571-5227-95dd-7704a126ba16`: Security: 3 findings in assetActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4199** · merge `acd6e8dcc49c` · review card `1ced1336-7929-5dcb-b334-5062356a7559`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (3)
1. **authz** · high — `packages/assets/src/actions/assetActions.ts:3678-3678` (`createAssetAssociation`)
   - Check: Asset editors can create links to tickets or projects they are not authorized to access
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#createAssetAssociation`

   **Evidence**
   createAssetAssociation validates only that entity_id is a GUID and entity_type is ticket or project at packages/assets/src/lib/schemas/asset.schema.ts:267-272. The action checks asset:update and the asset's read visibility at packages/assets/src/actions/assetActions.ts:3668-3678, then inserts the attacker-supplied target identifier at lines 3681-3688 without loading or authorizing the ticket or project. The asset_associations schema deliberately has no foreign key to the polymorphic target (server/migrations/20241112031331_create_asset_associations.cjs:5-20). A user who can edit an asset but lacks access to a known ticket or project can therefore attach the asset to it and trigger the ASSET_ASSIGNED workflow emitted at lines 3693-3707. This was found elsewhere and was not introduced by PR 4199.

   **Suggested fix**
   Introduce a canonical cross-resource association command that resolves both tenant-scoped records and evaluates action-specific authorization for both the asset and the ticket or project within the same transaction before inserting the link.
2. **authz** · high — `packages/assets/src/actions/assetActions.ts:3799-3799` (`getAssetSummaryMetrics`)
   - Check: Any authenticated user can read asset summary metrics without asset:read permission
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#getAssetSummaryMetrics`

   **Evidence**
   GET /api/v1/assets/[id]/summary calls getAssetSummaryMetrics directly at server/src/app/api/v1/assets/[id]/summary/route.ts:22. The action at packages/assets/src/actions/assetActions.ts:3795-3855 never calls hasPermission for asset:read; it uses only createAuthorizedAssetReadContextForUser at line 3799. That context's authorization kernel hard-codes rbacEvaluator to true at line 551, while internal subjects are allow-all absent a narrowing bundle. An authenticated internal user lacking asset:read can therefore request a known asset ID and receive health, security, warranty, and open-ticket metrics. This was found elsewhere and was not introduced by PR 4199.

   **Suggested fix**
   Require coarse asset:read before loading the asset and then retain the record-level read decision. Make the API route use the same canonical asset read guard rather than relying on a server action whose kernel intentionally assumes RBAC was already checked.
3. **authz** · medium — `packages/assets/src/actions/assetActions.ts:2805-2805` (`getMaintenanceAggregates`)
   - Check: Maintenance compliance percentage includes assets hidden by record-level policies
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#getMaintenanceAggregates`

   **Evidence**
   getMaintenanceAggregates obtains authorized open occurrences through listMaintenanceOccurrences, but its compliance query independently reads every completed or skipped occurrence in the tenant at packages/assets/src/actions/assetActions.ts:2803-2807. That query neither joins assets nor applies asset record authorization, and the resulting tenant-wide compliance_90d value is returned at line 2828. A restricted operator can therefore receive a metric derived from other clients' or teams' hidden maintenance records. The impact is limited to an aggregate percentage. This was found elsewhere and was not introduced by PR 4199.

   **Suggested fix**
   Build one reusable authorization-aware occurrence set and derive every maintenance aggregate from it. Prefer compiling the asset authorization scope into the occurrence query so open, completed, skipped, ticket, and compliance metrics share identical visibility semantics.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `078227f5-049d-5a75-8e56-a4454eed5b4f`: Security: authz in upsertAssetByExternalIdAction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4215** · merge `931cd58c155b` · review card `c81e1c4a-b052-5439-8694-cf70912abd92`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/inboundActions.ts:66-66` (`upsertAssetByExternalIdAction`)
   - Check: Generic asset webhooks can retire assets belonging to native RMM integrations
   - Fingerprint: `packages/assets/src/actions/inboundActions.ts#upsertAssetByExternalIdAction`

   **Evidence**
   The action describes an upsert using a webhook-scoped external ID, but its RMM branch retains the sender-controlled built-in provider while replacing only `integrationId` and `externalDeviceId` (`packages/assets/src/actions/inboundActions.ts:66-91`). Shared ingestion ignores `integrationId` when resolving mappings, searching by provider and device ID and falling back across realms (`shared/rmm/sharedAssetIngestionService.ts:219-238`). A sender holding any configured asset-upsert webhook credential can therefore submit `provider: "datto"` or another installed provider, `external_id` equal to a real RMM device ID, and `lifecycleState: "deleted"`. The early tombstone branch then retires the real asset and marks its native mapping errored (`shared/rmm/sharedAssetIngestionService.ts:240-257`) before the webhook-slug integration ID is used. The ordinary non-RMM path correctly namespaces mappings with `ctx.webhookSlug` (`packages/assets/src/actions/inboundActions.ts:115-156`). The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Make source identity an explicit part of normalized ingestion and external-mapping keys, distinct from the display/provider type. Use the webhook slug as the namespace for inbound-webhook mappings and restrict tombstone/update resolution to that namespace, so sender-controlled provider values cannot select native integration mappings.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `12bb6138-64b3-5bf4-88be-b0ec4d6fd448`: Security: authz in removeDocumentFromAsset

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4200** · merge `4ea29b5bd3d2` · review card `95c2ea04-0426-5b1b-96ad-807780c39584`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/assets/src/actions/assetDocumentActions.ts:59-59` (`removeDocumentFromAsset`)
   - Check: Asset document removal can delete associations belonging to other entity types
   - Fingerprint: `packages/assets/src/actions/assetDocumentActions.ts#removeDocumentFromAsset`

   **Evidence**
   removeDocumentFromAsset accepts an association_id and, after only a coarse asset:delete check, loads and deletes that row solely by association_id (packages/assets/src/actions/assetDocumentActions.ts:59-84). It never requires entity_type='asset', never resolves association.entity_id as an asset, and never applies record-level authorization. A user with asset:delete can submit a known ticket, client, project, or other document-association UUID and remove that unrelated association, or remove a document from a bundle-restricted asset. The merged PR did not introduce this; the investigation found it elsewhere.

   **Suggested fix**
   Load the association with entity_type='asset', reject every other entity type, resolve the referenced asset, and require canonical read plus the appropriate update/delete record decision before deleting. Use entity-specific actions for non-asset associations.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3b31e712-5983-5b1d-8c87-5c7738d8ed8d`: Security: 3 findings in assetActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3864** · merge `0ddfa95b5d22` · review card `8ca3ff91-6a6b-52cc-8ed4-668346739544`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (3)
1. **authz** · high — `packages/assets/src/actions/assetActions.ts:1871-1871` (`deleteAsset`)
   - Check: Asset deletion paths do not evaluate record-level asset:delete policy
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#deleteAsset`

   **Evidence**
   The underlying defect predates the PR; the PR partially changed maintenance deletion from read to update but still does not check delete. deleteAsset requires coarse asset:delete at packages/assets/src/actions/assetActions.ts:1865-1867, then authorizes the target using only the read helper at lines 1869-1873. removeAssetAssociation repeats the mismatch at lines 3759-3774. deleteMaintenanceSchedule requires asset:delete at lines 2660-2663 but evaluates asset:update at line 2675 before archiving or deleting the schedule at lines 2681-2690. An actor whose bundle allows reading or updating a target while denying asset:delete can therefore delete the asset, remove associations, or delete/archive its maintenance plan.

   **Suggested fix**
   Use the generalized action-aware asset authorization helper with action delete on every path guarded by coarse asset:delete, including deleteAsset, removeAssetAssociation, and deleteMaintenanceSchedule.
2. **authz** · high — `packages/assets/src/actions/assetActions.ts:2738-2738` (`listMaintenanceOccurrences`)
   - Check: Maintenance queue discloses linked tickets without ticket authorization
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#listMaintenanceOccurrences`

   **Evidence**
   The investigation found this outside the merged PR. listMaintenanceOccurrences requires only asset:read (packages/assets/src/actions/assetActions.ts:2734-2739), selects ticket title, number, closed state, and assignee at lines 2759-2764, joins tickets and users at lines 2780-2784, and filters rows solely with asset:read decisions at lines 2795-2798. asOccurrence spreads the complete joined row into the response at lines 2705-2719. Thus a user who may read an asset but lacks ticket:read, or whose ticket bundle excludes the linked ticket's board/client, can call this server action and receive the ticket ID, title, number, status, and assignee. The asset detail path demonstrates the expected intersection by checking ticket:read and applying per-ticket authorization at lines 844-866 and 3316-3339.

   **Suggested fix**
   Retain asset-authorized maintenance rows, but expose linked-ticket fields only after coarse ticket:read and a ticket:read record decision. Redact ticket_id and joined ticket metadata for denied tickets rather than dropping the maintenance occurrence.
3. **authz** · high — `packages/assets/src/actions/assetActions.ts:2912-2912` (`setOccurrenceTicketAssignee`)
   - Check: Asset maintenance permission can reassign tickets without ticket:update
   - Fingerprint: `packages/assets/src/actions/assetActions.ts#setOccurrenceTicketAssignee`

   **Evidence**
   The PR touched this function's asset check but did not introduce or close the cross-resource defect. setOccurrenceTicketAssignee requires only asset:update at packages/assets/src/actions/assetActions.ts:2910-2913, evaluates record-level authorization only for the asset at line 2917, and directly updates the linked ticket's assigned_to field at line 2919. It never requires ticket:update or evaluates the linked ticket's update policy. An asset maintainer without ticket:update can obtain an occurrence ID from the maintenance queue and a target user ID from listMaintenanceAssignableUsers (lines 2899-2906), then reassign a linked ticket—including one on a board excluded by their ticket bundle.

   **Suggested fix**
   Require coarse ticket:update, authorize the linked ticket for the update action, validate the assignee as an eligible active tenant user, and perform the change through the canonical ticket assignment service so normal activity, events, and side effects occur.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
