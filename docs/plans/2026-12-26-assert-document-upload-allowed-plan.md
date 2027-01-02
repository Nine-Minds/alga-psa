# Plan: authorize the attach target for every document upload and association

Card `ff47fd03`. Finding f1: `packages/documents/src/lib/documentUploadAuthorization.ts#assertDocumentUploadAllowed`, from the review of PR #4316.

Line numbers refer to `origin/main` at `0e32eb5133` (2026-12-25). The card branch is at `096db67621`, 2,796 commits behind and none ahead. The conclusions below come from reading code; no tests were run for this plan.

## Summary

- **The reported upload exploit is fixed on main and on this branch.** PR #4264 (`28f234d065`, merged 2026-11-21) landed after PR #4316 (`2da15f2be2`, merged 2026-11-12) and put a target check inside `canUploadDocument`.
- **The same defect remains in a sibling path.** `assertEntityAssociationAllowed` checks permission and existence, but not which client owns a client, contact, contract or opportunity. The next check, `isDocumentAssociationCreateAllowed`, allows every client user.
- **The reported HTTP path has no cross-client regression test.** The upload-session suite never signs in as a client user.

The work is to close the sibling path in the shared helpers and add tests for both.

## 1. Defect and entry points

### As reported, at `2da15f2be2`

`canUploadDocument` returned `true` as soon as the caller held `document:create`. Client roles hold it by default (`catalog.cjs:159`), so the target was never examined.

### Current upload gate

`assertDocumentUploadAllowed` → `canUploadDocument` (`documentPermissions.ts:112`) → `areDocumentUploadTargetsAuthorized` (`:100`) → `assertAuthorizedAssociationTarget(..., 'update')` (`shared/lib/documentAssociationTargetAuthorization.ts:514`).

That last function checks target existence, target update permission, client ownership and record scope. It refuses unknown entity types and unknown user types.

| Entry point | Target check | State |
| --- | --- | --- |
| `POST /api/documents/uploads` → `createUploadSession` | `documentUploadSessions.ts:389`, before storage opens | Covered |
| `POST /api/documents/uploads/:id/complete` | `:718`, then again in the document transaction (`createDocumentFromCommittedFile.ts:183`) | Covered |
| `uploadDocument` action (MSP, portal new ticket, clipboard images) | Before storage and again in the transaction | Covered |
| `createDocumentAssociations`, `removeDocumentAssociations` | `documentActions.ts:2404`, `:2553` | Covered |
| `POST /api/v1/documents`, ticket and task multipart routes | Per-entity checks in the controllers and `entityAdapters.ts`. Client-owned API keys are rejected (`apiKeyServiceForApi.ts:229`) | Separate check; not reachable with a client-owned key |
| `uploadClientTaskDocument` (portal) | Own project visibility check | Covered separately |
| Block-content `createBlockDocument` (client and contact notes) | Policy plus `canAuthorizeDocumentAssociation`, which applies relationship rules | Scoped, by a different helper |
| **`associateDocumentWithClient`** (`documentActions.ts:1113`) | Policy only | **Gap** |
| **`associateDocumentWithContract`** (`documentActions.ts:1271`) | Policy only | **Gap** |
| **Documents-package `createBlockDocument`** (`documentBlockContentActions.ts:83`) | Policy only | **Gap** |

### The remaining gap

1. A Client A user uploads a file to their own client. The document is client-visible automatically.
2. They call `associateDocumentWithClient` with Client B's id.
3. They hold `document:create`, and `client:update` is granted by default to every PSA portal role (`catalog.cjs:131`).
4. They can read their own document, Client B exists, and `authorizeRecordCreate` returns `ALLOWED` for client users (`recordCreateAuthorization.ts:69`). The association is inserted.
5. Client B's portal lists client-visible documents associated with its client id (`clientDocumentAccess.ts`, `buildDirectAssociationQuery`).

This has the same impact as the original finding. `createBlockDocument` also writes a cross-client association, but its document is not marked client-visible at creation. Contract targets need `billing:update`, which only the portal Admin role holds by default.

**Not established:** whether a portal session can invoke these actions in a production build. They are exported server actions, but no portal component was found calling them. Treat them as reachable until shown otherwise.

## 2. Authorization mechanism

Keep `assertAuthorizedAssociationTarget` as the one rule for attaching to a record. Do not add checks to individual handlers or actions.

| Requirement | Where it is enforced |
| --- | --- |
| Target exists in the tenant | Entity adapter's tenant-scoped lookup |
| Target update permission | `hasTargetPermission`; `document:create` never substitutes for it |
| Record scope, client user | `clientOwns`, plus ticket board visibility and project rules |
| Record scope, internal user | Kernel read scope for clients, contacts and tickets; asset and project authorizers |
| User type | `resolveAssociationUser` refuses anything that is not a recognized MSP or client principal |

Two shared helpers change:

- **`assertEntityAssociationAllowed`** keeps its permission check and error shape, then also requires `assertAuthorizedAssociationTarget(..., 'update')`. This closes all three gaps together.
- **`isDocumentAssociationCreateAllowed`** stops assuming client users are safe. For a client principal it resolves the target's client and refuses a missing target or another client's record. This is a second barrier for future callers. `authorizeRecordCreate` stays unchanged because other create flows rely on it.

Contracts need care in the second helper. The resolver uses `contracts.owner_client_id`, while the target check uses `client_contracts`. Refuse a contract there only when its owner is set and belongs to another client; leave an unset owner to the target check.

## 3. Implementation steps

1. **Update the branch** from `origin/main` and recheck the line references above.
2. **Add the failing tests first** (section 6). The gap tests must fail before the fix. The upload tests are expected to pass already; if one fails, stop and revise this plan.
3. **`packages/documents/src/lib/entityAssociationPolicy.ts`**: call the shared target check after the permission check and throw `EntityAssociationDenied` on refusal. Require a transaction, because the product adapter locks its row. Remove the `limitation` notes that no longer apply.
4. **`packages/documents/src/actions/documentBlockContentActions.ts`**: move the policy call (`:105`) into the existing transaction, before the first insert, and keep the returned error unchanged.
5. **`packages/authorization/src/recordCreateAuthorization.ts`**: add the client-principal rule to `isDocumentAssociationCreateAllowed`.
6. **`packages/documents/src/lib/documentUploadAuthorization.ts`**: update the comments to state that the target check is mandatory. No logic change.
7. **Run the suites** in section 6 and typecheck the affected packages.

No migration, permission catalog or API response change is needed.

## 4. Non-goals

- Replacing the REST `entityAdapters.ts` checks. They return specific 403 and 404 responses and use different task permissions, so merging them would change the public API.
- Changing default portal role grants.
- Scoping unattached uploads, which have no target record.
- Auditing trusted background writers such as inbound email, telephony, imports and workflows.
- `removeDocumentFromContract`, which checks the document but not the contract's client. It removes links rather than adding them; propose a separate card.
- Finding or repairing cross-client associations that already exist. This plan prevents new ones only.

## 5. Risks and compatibility

| Flow | Risk | Handling |
| --- | --- | --- |
| Portal ticket attachments | Low; upload logic is unchanged | Positive control for own-client tickets |
| Portal users loaded without `clientId` | Refused if scope is read only from the session | Resolve it from the database, as `resolveAssociationUser` does; test it |
| MSP block documents on project tasks | The policy requires `project:update`; the shared check adds `project_task:update` | Default roles are unaffected: Admin, Finance and Project Manager hold both (`catalog.cjs:247`, `:253`). A custom role with only the first loses this action, which already matches uploads |
| MSP users narrowed by bundles, and seat technicians | Out-of-scope clients and contacts are now refused | Intended; test one narrowed user |
| Opportunity block documents | The policy checks `opportunity:update`, but the catalog defines `opportunities:update`, so default roles are already refused | Keep the behavior and report it separately |
| Contracts shared by several clients | Client users are refused; internal users are unaffected | Matches current upload behavior |
| Asset import | Uses `associateDocumentWithClient` as an internal user | Keep `importActions.test.ts` passing and add an internal positive control |

A completion refused before the session is claimed leaves it active until it expires. That is existing behavior and creates no document.

## 6. Tests

Each denial must assert that no document, association or session row was added. Each needs a matching positive control, so a blanket refusal cannot pass.

### Unit

`packages/documents/tests/entityAssociationPolicy.test.ts`
- Refuses when permission and existence pass but the shared target check refuses.
- Refuses without calling the target check when permission is missing.
- Allows when both pass.

`packages/authorization/src/__tests__/` (new file for `isDocumentAssociationCreateAllowed`)
- Client user: own client allowed; other client refused; missing target refused.
- Contract: another owner refused; unset owner deferred.
- Internal user in a tenant with no bundles: still allowed.

### Integration, real PostgreSQL

`server/src/test/integration/documentBlockDocumentAuthz.integration.test.ts` (**fails before the fix**)
- Client A user associates their own client-visible document with Client B: refused, and Client B's portal document list does not contain it.
- Client A user creates a block document on Client B, a Client B contact and a Client B contract: refused.
- Same user, own client: allowed.
- Internal user, any in-scope client: allowed.

`server/src/test/integration/documentUploadSessions.integration.test.ts` (**the finding's HTTP path**)

| Case | Expected |
| --- | --- |
| Client A user, Client B ticket or client | 403 at create, no session row |
| Client A user, random target UUID | 403 at create, no session row |
| Client A user, own ticket, no `ticket:update` | 403 at create, no session row |
| Client A user, own ticket, all grants | 201, completes, document associated and client-visible |
| Ticket moves to Client B between create and complete | 403 at complete, no document or association |

These cover behavior that already works. To prove they detect the original defect, restore the early `document:create` return in `canUploadDocument` locally, confirm the denial cases fail, and discard the change. Record that output for the review guide.

Also rerun `documentAssociationCrossClient.integration.test.ts`, which covers the `uploadDocument` action, and `documentAttachAssetAuthz.db.test.ts`, which covers the REST asset path.

## Decision for the captain

This plan extends the card from the reported function to the sibling gap, because the reported exploit is already closed and the sibling has the same impact. The alternative is to record f1 as fixed by PR #4264, add only the upload tests here, and open a separate card for the gap.
