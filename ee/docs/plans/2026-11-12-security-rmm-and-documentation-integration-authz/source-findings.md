# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `018e7152-bf1c-5dc8-8bf8-1f7d0d6d3e41`: Security: authz in getAssetRemoteControlUrl

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4309** · merge `d5ee87a174e4` · review card `d3a87cf2-fe11-5a17-a1ef-5aafc6736989`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/assetRmmActions.ts:232-232` (`getAssetRemoteControlUrl`)
   - Check: Client-scoped operator can obtain remote control for an unauthorized asset
   - Fingerprint: `packages/integrations/src/actions/integrations/assetRmmActions.ts#getAssetRemoteControlUrl`

   **Evidence**
   This predates and was not introduced by the merged PR. GET /api/v1/assets/[id]/rmm/remote-control passes the caller-controlled asset ID to getAssetRemoteControlUrl and returns the resulting remote-control URL (route.ts:15-45). The action checks only coarse asset:update RBAC (assetRmmActions.ts:232-244); resolveDevice loads any asset in the tenant by ID without its client authorization decision (assetRmmActions.ts:43-73). Consequently, an authenticated operator whose authorization bundle limits them to selected clients can supply another client's asset UUID and receive a live provider remote-control URL. The codebase already provides isAssetActionAllowed specifically to combine read visibility and per-record update rules (assetReadAuthorization.ts:165-209), but this path does not call it. Risk check returned no accepted or same-file entries.

   **Suggested fix**
   Create a shared RMM asset-record gate that loads asset_id and client_id, builds createAssetReadContext, and requires isAssetActionAllowed(..., 'update') before resolving or invoking the provider. Use that gate consistently for remote control, reboot, script execution, refresh, and RMM-data reads.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `79417265-c34d-5833-a4a5-3132d68c270a`: Security: authz in withHuntressAccess

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4250** · merge `ef50a08a6a0a` · review card `e4207c5f-5e66-53e4-9c3f-5e7930c8ce80`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `ee/server/src/lib/actions/integrations/huntressActions.ts:75-75` (`withHuntressAccess`)
   - Check: Client users can read and client admins can reconfigure or disconnect Huntress
   - Fingerprint: `ee/server/src/lib/actions/integrations/huntressActions.ts#withHuntressAccess`

   **Evidence**
   withHuntressAccess only authenticates and checks the tenant tier (ee/server/src/lib/actions/integrations/huntressActions.ts:75-81). Consequently, any authenticated client user can call getHuntressConnectionStatus and receive account identity, raw sync_error, routing settings and tenant-wide counts without any permission check (lines 205-257), enumerate every Huntress organization mapping and associated client name (lines 386-399), and list MSP boards, priorities, categories and statuses (lines 486-505). A default client Admin also passes requireSettingsUpdatePermission because it uses client-capable settings:update (lines 84-89; catalog.cjs:280), allowing credential replacement (lines 110-195), settings changes, organization remapping, and deletion of the Huntress API secrets during disconnect (lines 335-350). The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Make withHuntressAccess reject non-MSP principals and require an explicit MSP-only permission for every handler. Use system_settings:read for status, mappings and routing options, and system_settings:update for connection, settings, mapping and polling mutations.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `164e79aa-85bf-5e0a-b5e6-0996530749b5`: Security: authz in loadManagedAsset

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4098** · merge `7a70fcc60f58` · review card `9e3e4381-9773-509d-84a6-24a337a11080`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/assetRmmActions.ts:43-43` (`loadManagedAsset`)
   - Check: Asset RMM actions bypass record-level scope and expose remote command capability
   - Fingerprint: `packages/integrations/src/actions/integrations/assetRmmActions.ts#loadManagedAsset`

   **Evidence**
   loadManagedAsset selects an asset solely by tenant and attacker-supplied assetId and does not accept the caller or client_id needed for a record decision (packages/integrations/src/actions/integrations/assetRmmActions.ts:43-49). Exported server actions perform only coarse asset permissions before calling it: getAssetRmmData returns the logged-in username, LAN/WAN IPs, utilization, and storage (lines 110-159), while refresh, reboot, script execution, and remote-control URL actions use the same unchecked resolver (lines 162-245). The adapters then issue real provider operations, including Tactical's reboot POST and MeshCentral session URL (packages/integrations/src/lib/rmm/tacticalrmm/assetDeviceActions.ts:38-59) and NinjaOne reboot/script/remote-control operations (ee/server/src/lib/integrations/ninjaone/assetDeviceActions.ts:37-51). Thus a user with coarse asset:update but an asset:update bundle denying the target can invoke the server action with a known restricted asset UUID to reboot it, run a script, or obtain a remote session URL. This was found elsewhere in the codebase and was not introduced by the merged PR.

   **Suggested fix**
   Replace loadManagedAsset/resolveDevice with one transaction-taking authorization boundary that loads asset_id and client_id, evaluates the caller's asset read or update action, and only then resolves or calls the external provider. Apply read authorization to cached data and update authorization to every command and remote-session action.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `143b0d3a-7ec6-5d4f-a8ca-756d50e1a64d`: Security: 2 findings in tacticalRmmActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4175** · merge `afab8442827a` · review card `5a5918b7-9f06-5a3f-9cc3-6cd5be7a0ca2`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:681-681` (`updateTacticalRmmOrganizationMapping`)
   - Check: Client-scoped settings users can move an excluded RMM organization and all of its assets
   - Fingerprint: `packages/integrations/src/actions/integrations/tacticalRmmActions.ts#updateTacticalRmmOrganizationMapping`

   **Evidence**
   A selected-client-narrowed user who retains coarse system_settings:update can enumerate every Tactical mapping ID through listTacticalRmmOrganizationMappings (packages/integrations/src/actions/integrations/tacticalRmmActions.ts:640-675), then call updateTacticalRmmOrganizationMapping with an excluded mappingId and an attacker-accessible clientId. The mutation checks only the coarse settings permission (lines 695-696), loads and updates the mapping without authorizing its existing client, integration, destination client, or affected assets (lines 716-732), and invokes moveRmmOrganizationAssets when the client changes (lines 734-742). That helper iterates every organization asset and clears its assignee and group membership, clears billing profile and location, and rewrites client_id (shared/rmm/moveRmmOrganizationAssets.ts:71-155). The merged PR did not introduce this defect; the investigation found it in an adjacent pre-existing RMM settings mutation.

   **Suggested fix**
   Introduce a shared RMM organization-mapping mutation authorizer used by provider actions. Inside the transaction and before any write, authorize the existing integration/client scope, the destination client and referenced contact/profile, and require read plus update authorization for every asset returned by findRmmOrganizationAssetIds; abort the entire move on any denial.
2. **secrets** · high — `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:752-752` (`getTacticalRmmWebhookInfo`)
   - Check: Read-only settings permission discloses a credential that can forge RMM alerts and tickets
   - Fingerprint: `packages/integrations/src/actions/integrations/tacticalRmmActions.ts#getTacticalRmmWebhookInfo`

   **Evidence**
   getTacticalRmmWebhookInfo requires only system_settings:read (packages/integrations/src/actions/integrations/tacticalRmmActions.ts:765-766), retrieves or creates the tenant webhook secret, and returns both the secret and tenant-bearing public URL (lines 768-799). The public webhook treats that header secret as its sole authentication factor (server/src/app/api/webhooks/tacticalrmm/route.ts:35-52) and passes attacker-controlled alert data to processRmmAlertEvent (lines 128-153). The pipeline persists a new rmm_alerts row and, when a matching rule requests it, creates and links a ticket (shared/rmm/alerts/processRmmAlertEvent.ts:202-213, 237-251, 303-318). Thus a read-only settings user can obtain a write-capable tenant credential and submit unauthenticated alerts, including alerts associated with excluded clients when a known device or organization identifier is supplied. The merged PR did not introduce this defect; it was found in an adjacent pre-existing RMM trust boundary.

   **Suggested fix**
   Restrict retrieval or generation of this secret to a dedicated secret-management permission or system_settings:update plus global update authorization for the Tactical RMM integration. Do not return the existing secret to read-only callers, and rotate tenant webhook secrets that may already have been disclosed under the old permission.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f2734bba-2f78-50c2-bf2c-07c1e0b8da67`: Security: authz in listRmmSignedInUsers

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4175** · merge `afab8442827a` · review card `5a5918b7-9f06-5a3f-9cc3-6cd5be7a0ca2`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/rmmUserMappingActions.ts:54-54` (`listRmmSignedInUsers`)
   - Check: Settings readers can retrieve signed-in usernames and contacts for assets outside their scope
   - Fingerprint: `packages/integrations/src/actions/integrations/rmmUserMappingActions.ts#listRmmSignedInUsers`

   **Evidence**
   An authenticated user with system_settings:read, but without asset:read or access to the mapped client, can obtain mapping IDs from listTacticalRmmOrganizationMappings, which returns every mapping after only a coarse settings check (packages/integrations/src/actions/integrations/tacticalRmmActions.ts:640-675). They can pass an excluded mapping ID to listRmmSignedInUsers. That action checks only system_settings:read and resolves the caller-supplied mapping without record authorization (packages/integrations/src/actions/integrations/rmmUserMappingActions.ts:54-70). listSignedInUsersForOrganization then reads the organization's asset current_user telemetry and returns raw usernames, device counts, contact IDs, and contact names (shared/rmm/signedInUserMappings.ts:413-481). The merged PR did not introduce this defect; it added record authorization to the neighboring write action but left this pre-existing read path unchanged.

   **Suggested fix**
   Make the shared listing core require a mandatory authorization callback, as the PR now does for suggestions and mutations. Require coarse asset:read, authorize the resolved RMM integration in the mapping's client scope, authorize or filter every asset before reading current_user, and authorize matched contacts before returning their identifiers or names.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f76fd508-485e-5636-a2ff-55a1dff6794e`: Security: authz in resolveDevice

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4123** · merge `15144c26ef1c` · review card `654748eb-2a57-5759-b80b-f1e8d6e0fd68`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/assetRmmActions.ts:56-56` (`resolveDevice`)
   - Check: Scoped users can remotely control out-of-scope RMM devices
   - Fingerprint: `packages/integrations/src/actions/integrations/assetRmmActions.ts#resolveDevice`

   **Evidence**
   The RMM actions check only coarse asset:read or asset:update (packages/integrations/src/actions/integrations/assetRmmActions.ts:76-79, 110-114, 163-193, 232-243). resolveDevice loads any tenant asset by UUID without record-level authorization (lines 56-73). Public asset routes call these actions to refresh, reboot, run scripts, and obtain remote-control URLs (server/src/app/api/v1/assets/[id]/rmm/reboot/route.ts:12-42, script/route.ts:15-63, remote-control/route.ts:15-52). A user restricted by client/team/assignment bundle can therefore operate an excluded device if its UUID is known. These bypassing routes are outside ApiAssetController and were found elsewhere. Risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Create one shared RMM asset resolver that requires the action-specific asset record decision—read for telemetry and both read/update for commands—before exposing provider identifiers or invoking provider actions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `9c177372-9362-5c16-b2ce-e161ae34ca36`: Security: authz in triggerRmmScript

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4011** · merge `928e9ff0f7e7` · review card `9fd9b804-65ef-5462-ae5f-146f31195a68`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/assetRmmActions.ts:191-191` (`triggerRmmScript`)
   - Check: RMM commands bypass record-level asset update restrictions
   - Fingerprint: `packages/integrations/src/actions/integrations/assetRmmActions.ts#triggerRmmScript`

   **Evidence**
   RMM actions check only coarse asset:update permission (packages/integrations/src/actions/integrations/assetRmmActions.ts:76-80). resolveDevice accepts any same-tenant asset ID and resolves its provider device without an asset record authorization decision (packages/integrations/src/actions/integrations/assetRmmActions.ts:56-73), after which triggerRmmScript and the reboot path issue the command (packages/integrations/src/actions/integrations/assetRmmActions.ts:170-202). Provider implementations perform real remote operations, such as Tactical RMM's reboot request (packages/integrations/src/lib/rmm/tacticalrmm/assetDeviceActions.ts:38-45) and NinjaOne's command endpoints (ee/server/src/lib/integrations/ninjaone/assetDeviceActions.ts:37-44). Thus an operator with coarse update permission but a denied record-level update decision can execute scripts or reboot an off-team asset they can identify. PR 4011 did not introduce this defect; its action-aware model exposed the inconsistent RMM path.

   **Suggested fix**
   Make device resolution require the shared asset read-plus-update authorization decision before returning provider coordinates, and use that guard for every RMM command action.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `85cf81c1-5487-5b2a-94ce-194b045c707c`: Security: authz in canExecuteCommands

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4215** · merge `931cd58c155b` · review card `c81e1c4a-b052-5439-8694-cf70912abd92`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/integrations/src/actions/integrations/assetRmmActions.ts:100-100` (`canExecuteCommands`)
   - Check: NinjaOne and Tactical RMM commands bypass the dedicated execution permission
   - Fingerprint: `packages/integrations/src/actions/integrations/assetRmmActions.ts#canExecuteCommands`

   **Evidence**
   `canExecuteCommands` returns true without checking `rmm:execute_command` for every provider except Datto (`packages/integrations/src/actions/integrations/assetRmmActions.ts:100-103`). The reboot, script, and remote-control actions consequently require only `asset:update` before invoking provider adapters (`packages/integrations/src/actions/integrations/assetRmmActions.ts:170-202,232-245`). Technicians and Managers receive `asset:update` by default (`server/migrations/utils/permissions/catalog.cjs:86-89`), whereas `rmm:execute_command` is explicitly an Admin-only permission for raw remote commands (`server/migrations/utils/permissions/catalog.cjs:249`). An affected user can POST the reboot or NinjaOne script routes, or obtain NinjaOne/Tactical remote-control sessions; the adapters issue the actual reboot/script/session requests (`ee/server/src/lib/integrations/ninjaone/assetDeviceActions.ts:37-51`, `packages/integrations/src/lib/rmm/tacticalrmm/assetDeviceActions.ts:38-59`). The existing test explicitly confirms that denying the RMM permission still permits Tactical actions (`server/src/test/unit/assets/assetRmmActions.dispatch.test.ts:132-162`). The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Require `rmm:execute_command` for every provider before reboot, script execution, or remote-control session creation. Keep refresh operations under `asset:update`, and ensure the UI availability check uses the same provider-independent command authorization.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `75833b34-0c17-525e-afa1-0cd3cc76c0ac`: Security: authz in revealHuduPassword

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3802** · merge `c431100390b9` · review card `a1be3ad9-228a-52cb-a2dc-72ed0ac35d55`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `ee/server/src/lib/actions/integrations/huduDataActions.ts:180-180` (`revealHuduPassword`)
   - Check: Legacy Hudu reveal bypasses credential reveal permission and client scope
   - Fingerprint: `ee/server/src/lib/actions/integrations/huduDataActions.ts#revealHuduPassword`

   **Evidence**
   The legacy action is guarded only by system_settings:read (ee/server/src/lib/actions/integrations/huduDataActions.ts:73-90,180-181). It accepts a caller-supplied clientId and password ID, verifies only that the Hudu record belongs to that client's mapped company, then returns record.password (lines 183-226). It never requires credential:reveal or runs the credential authorization kernel. Consequently, an internal user with system_settings:read but without credential:reveal, or a user whose credential bundle is narrowed to other clients, can use the Hudu Passwords tab/server action to retrieve plaintext credentials outside their authority. The unified vault path correctly requires credential:reveal at ee/server/src/lib/actions/credentials/credentialActions.ts:388-393 and applies client bundle scope at ee/server/src/lib/credentials/huduSource.ts:361-370. The merged PR did not introduce this; the investigation found it in the pre-existing Hudu surface.

   **Suggested fix**
   Remove the duplicated reveal implementation and delegate through the unified credential reveal service using a constructed Hudu credential ID. Require credential:reveal and apply the same authorization-kernel client scope before fetching plaintext; use the shared reveal path so auditing and authorization cannot diverge again.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `33c76d6d-4b45-55b2-8503-beced53beff6`: Security: authz in HuduCredentialSource

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3802** · merge `c431100390b9` · review card `a1be3ad9-228a-52cb-a2dc-72ed0ac35d55`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `ee/server/src/lib/credentials/huduSource.ts:445-445` (`HuduCredentialSource`)
   - Check: Hudu credential mutations bypass co-managed read-only write admission
   - Fingerprint: `ee/server/src/lib/credentials/huduSource.ts#HuduCredentialSource`

   **Evidence**
   The write-admission catalog explicitly classifies credentials as operational writes that must be refused in read-only co-managed workspaces (packages/db/src/lib/operationalWriteTables.ts:58-61). Native credential writes pass through guarded tenantDb builders, but HuduCredentialSource.create, update, and remove call createAssetPassword, updateAssetPassword, and deleteAssetPassword directly (ee/server/src/lib/credentials/huduSource.ts:445-463,475-508,520-535) without any admission check. An authenticated credential writer in a co-managed workspace whose lifecycle is read_only or pending_acceptance can therefore mutate or delete external Hudu passwords. Any subsequent audit/database refusal occurs after the external operation, so the remote mutation has already committed even if the action ultimately reports failure. The action layer explicitly recognizes CO_MANAGED_NOT_ACTIVE and CO_MANAGED_READ_ONLY failures (ee/server/src/lib/actions/credentials/credentialActions.ts:273-284,290-292), confirming these writes are intended to be refused. The merged PR did not introduce this; the investigation found it elsewhere.

   **Suggested fix**
   Run credential write admission immediately before every external Hudu mutator, before any irreversible network request. Centralize this in the Hudu credential source or a shared external-mutation boundary, using the credentials operational resource, and add behavioral tests proving all three Hudu mutators are untouched for read_only and pending_acceptance workspaces.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6dc0028c-df46-5358-9b49-6e5c44bb27e0`: Security: authz in uniFiDeviceSyncStrategy

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3711** · merge `fe71ca8c8435` · review card `90e47b48-60d2-5c0d-9acc-4b21fd37e7ae`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `ee/server/src/lib/integrations/unifi/sync/deviceSyncStrategy.ts:12-12` (`uniFiDeviceSyncStrategy`)
   - Check: Job and API-driven UniFi sync bypass the Advanced Assets entitlement
   - Fingerprint: `ee/server/src/lib/integrations/unifi/sync/deviceSyncStrategy.ts#uniFiDeviceSyncStrategy`

   **Evidence**
   The merged PR introduced the UniFi strategy and its registration. Interactive UniFi actions enforce `TIER_FEATURES.ADVANCED_ASSETS` before executing (ee/server/src/lib/actions/integrations/uniFiActions.ts:68-74), but `uniFiDeviceSyncStrategy.syncDevicesIncremental` immediately loads credentials and runs the full sync without a session-free tenant entitlement check (ee/server/src/lib/integrations/unifi/sync/deviceSyncStrategy.ts:12-26). The generic API route requires only `system_settings:update` (server/src/app/api/v1/integrations/rmm/[provider]/sync/route.ts:37-58), and its service runs any registered strategy for an active integration (server/src/lib/api/services/rmmDeviceSyncTriggerService.ts:68-97). UniFi was also added to the recurring-device-sync registry (packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts:65-66,365-370). Consequently, after a tenant falls to the Essentials tier, an authenticated settings user can continue invoking `POST /api/v1/integrations/rmm/unifi/sync`, and existing schedules continue syncing and writing assets, even though the equivalent UniFi action rejects that tenant.

   **Suggested fix**
   Enforce the entitlement inside every sessionless UniFi execution entry point. At minimum, begin `syncDevicesIncremental` with `assertTenantTierAccess(input.tenantId, TIER_FEATURES.ADVANCED_ASSETS)` as the Tanium engine does; apply the same tenant-level gate to scheduled UniFi alert polling, or centralize provider capability entitlements in the job/API dispatch layer.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
