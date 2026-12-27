# PRD — Enforce action-aware asset-record authorization on asset groups, custody, RMA, warranty and site audits (actions and REST)

- Slug: `2026-11-12-security-asset-groups-custody-and-audit-authz`
- Date: `2026-11-12`
- Status: Draft
- Theme: authz (all source findings are high severity)
- Source: `source-findings.md` in this folder (verbatim copy of 16 security follow-up cards, 17 findings)

## Summary

Several asset-adjacent write and read paths check only coarse RBAC (`asset:read` / `asset:update`, or `inventory:update`)
or check the wrong record action (read where update is performed), and several REST controllers drop the verified
API-key identity so key-specific authorization bundles never apply. The result is that a caller who is allowed to
see an asset, or who holds the coarse permission, can mutate or disclose assets, groups, custody episodes,
warranty/RMA records and site-audit snapshots that their per-record authorization bundles deny.

This plan consolidates the findings into one change that introduces (or finishes) a small shared mechanism and applies
it everywhere, instead of patching each endpoint:

1. A fail-closed asset scope evaluator so a kernel decision with `scope.constraints` is never treated as "allowed".
2. One `ApiContext -> AssetAuthUser` mapper that preserves the API-key identity, client scope, roles and user type.
3. An action-aware asset guard for REST (generalizing the read-only guard) so writes evaluate the update bundle.
4. One authorized asset-group boundary (`withAuthorizedAssetGroup` / `isAssetGroupOperationAllowed`) used by server
   actions and REST controllers alike, replacing the weaker `lockAndAuthorize*` helpers.
5. Record-aware authorization for the contact-options lookup, the stock-RMA replacement deployment and the site-audit API.

Scope note: this plan is the single owner of `server/src/lib/api/controllers/ApiAssetGroupController.ts` and `packages/assets/src/lib/assetGroupAuthorization.ts`. Card `8e0df237` (enforce record scope across all REST asset-group operations: list, detail, every mutation, API-key identity, preliminary kind/owner reads, live smoke) moved here from the RMM and documentation integration plan so that two plans never edit the same controller. It is implemented as part of the same group-boundary change as F001, F012-F015 and F019 (features F020-F022, tests T019-T021), not as a second pass over the controller.

## Problem

Every finding is the same class of bug at a different seam:

- **Wrong action / read instead of update.** Group empty-set mutations, custody REST writes and custody service writes
  evaluated the read bundle (or read scope only) for an operation that updates. The shipped "Restricted Asset Operator"
  bundle deliberately uses `selected_clients` for read and `same_team` for update, so read-allowed/update-denied is a
  supported and common configuration, not an edge case.
- **API-key identity dropped.** `context.apiKeyId` is stored separately by API authentication and only reaches the
  authorization subject if explicitly passed. Group and custody controllers rebuild the principal without it, so a key
  narrowed by its own bundle behaves like its broadly authorized owner.
- **Coarse RBAC only on REST.** The asset-group REST API and the site-audit API gate on coarse permission and then call
  raw primitives that mutate members, assignees, locations and history, or return member metadata and contact emails.
- **Scope constraints discarded.** `isAssetActionAllowed` and `filterAssetsAllowedForAction` return the kernel's
  `decision.allowed` while the bundle provider reports narrowing as `scope.constraints` (not `denied`), so a constraint
  such as `client_id = A` does not exclude client B's assets.
- **Un-gated lookups and cross-domain writes.** The ticket-contact-options action takes any asset id; the stock-RMA
  `deployReplacement` rewrites the linked asset without any asset authorization; the warranty claim action accepted a
  caller-chosen ticket id.

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading code on main (several
server-action paths already appear fixed on main; see `SCRATCHPAD.md`), then either fixes it with a regression test that
fails without the fix or records pinned evidence for why it is not real. A finding is never deleted because it looks
fixed: it is closed with evidence.

## Goals

- No asset, group, custody episode, RMA or audit record is created, changed, deleted or disclosed by a caller whose
  action-specific record authorization (read for reads, update for writes) denies it, over server actions or REST,
  including callers using an API key with its own bundle.
- Denials of ID-addressed operations are indistinguishable from missing records (no existence or count oracle) and never
  echo restricted ids, names, emails or counts.
- One shared mechanism per concern (evaluator, principal mapper, action-aware guard, group boundary), used by all call sites.
- Every group mutation authorizes the full affected set (group client, all current members, all supplied or proposed
  members) before any write, in the same transaction that holds the group's mutation lock.
- Regression tests that fail without each fix, with DB-backed integration coverage for the query-touching paths.

## Non-goals

- Redesigning the bundle / relationship-template model or adding new bundle templates.
- Changing coarse RBAC permission names or role seeding.
- Authorization of other asset surfaces already tracked elsewhere (asset CRUD REST, ticket-asset links, asset read policy
  projection beyond the shared evaluator this plan needs); coordinate with those plans, do not duplicate.
- Adding audit-log, metrics or rollout machinery.
- Per-audit ownership semantics (who started an audit) beyond per-asset authorization.

## Users and Primary Flows

- MSP technician / restricted operator (bundle: read by selected clients, update by same team): manages groups, custody
  and audits from the web UI (server actions) and from the mobile app (REST with API key).
- API-key integrations: a key may be narrowed by its own bundle independent of the owning user.
- Inventory staff holding `inventory:update` but not `asset:update`: works RMAs; must not be able to rewrite client assets.
- Admins: unaffected (their decisions allow everything), so legitimate flows must continue to work.

## Design: shared mechanism

### 1. Fail-closed scope evaluator (`packages/authorization`)

A single function evaluates every `ScopeConstraint` (`{field, operator, value}`) in the decision's scope against a
normalized authorization record (asset id, client id, assignee ids, team ids, owner) and returns allowed only if all
constraints are satisfied. An unknown field or operator, or a missing record attribute, denies. Where a caller filters in
SQL (list paths) the same constraints are compiled to scoped SQL instead. `isAssetActionAllowed`,
`filterAssetsAllowedForAction`, `filterReadableAssets`, `isAssetReadAllowed`, `isAssetMutationAllowed`,
`isAssetClientReadAllowed` and `isAssetClientActionAllowed` all call it; no helper may return `decision.allowed` as the final
answer. Consider also whether swallowing a failed bundle-rule load in `createAssetReadKernel` (returns no rules) should
become a deny.

### 2. `ApiContext -> AssetAuthUser` mapper

One exported mapper (beside `assetReadGuard`) preserving `user_id`, `user_type` (internal, client, service), `clientId`,
`roles`, portfolio client ids and, critically, `context.apiKeyId` (and any delegated-principal restriction carried on
the context). Replaces the hand-rolled copies in `ApiAssetCustodyController.authUser` and `AssetService` (the existing
`LEVERAGE: pattern api-user-to-asset-auth-user` marker comes off when the last copy is gone). The group controller, custody
controller, audit controller/service and anything else that builds an asset authorization context from an API request use it.

### 3. Action-aware REST asset guard

Generalize `assertAssetRecordAccess`/`guardAssetRead` into a guard parameterized by action
(`read` | `update`): coarse RBAC for that action, tenant-scoped record load, then the record decision for that action
(and read visibility), with missing and denied answering the same 404. Keep `guardAssetRead` as a thin read wrapper so
existing callers are untouched. Custody REST writes call it with `update`, and pass the mapped principal on to the
service so the key's `asset:update` bundle is applied.

### 4. One authorized asset-group boundary

`withAuthorizedAssetGroup` / `isAssetGroupOperationAllowed` already: lock the group, resolve the group, its client and all
current members plus supplied ids, require same-client membership, evaluate read and the requested action for the
client and for every asset, and deny a mixed-scope group as a whole. The server actions use it. REST must use the same
boundary with the mapped, API-key-aware principal for every operation: list (filter group by group after authorizing the
requested client), get, create (client + supplied assets), update, delete, add/remove members, contact (owner/user) mutations.
The weaker helpers (`assertAssetGroupAssetsUpdatable`, `lockAndAuthorizeAssetGroupClient`,
`lockAndAuthorizeAssetGroupMembers`, `assertAssetGroupMemberUpdatableIfPresent`) are removed or reduced to thin callers
of the boundary; the empty-group case requires client-level read and update decisions. The mutation response is built only
after the authorization passes and only from authorized data.

## Per-area fix approach

**Asset groups (actions)**: Confirm `createAssetGroup`, `updateAssetGroup`, `deleteAssetGroup`, `addAssetsToGroup`,
`removeAssetFromGroup`, `setAssetGroupOwner`, `addAssetGroupUser`, `removeAssetGroupUser` all go through the boundary and
that group kind or location change, owner reassignment and membership changes cannot touch a member whose update is denied
(F003, F004, F005). Add the read-allowed/update-denied regression tests.

**Asset groups (REST)**: Move every endpoint onto the boundary with the mapped principal (F001, F012, F013, F014, F015);
authorize existing members plus supplied additions or removals under the lock, including an absent or random asset id and
contact operations; stop pre-reading group kind and owner before authorization; make list and get return only authorized
groups; do not put denied ids in error messages.

Card `8e0df237` (F020-F022) is the complete statement of this REST repair and is satisfied by the same change: list and detail authorize the requested client and every member through the boundary in one transaction and filter forbidden or mixed-scope groups without leaking metadata or counts (F020, `verifyFirst`; list/detail are the parts known to be unguarded on main); every mutation variant is re-verified, including create-with-members, owner and user-contact operations and the preliminary kind/owner reads in `removeContact`, which move inside the authorized transaction (F021, `verifyFirst`); the mapped principal carries `apiKeyId` so key-specific narrowing applies (F022, `verifyFirst`). Because the card says to reconfirm on current main before implementation, F020-F022 are all `verifyFirst`, with T019/T020/T021 as the reconfirmation evidence. Tests T019 and T020 separate the sub-cases expected green on main (already-guarded mutations, coarse permission denial, tenant boundary) from those expected red (list/detail scope, `apiKeyId` forwarding, preliminary kind/owner reads, empty-group update-denied, create with forbidden members), and T021 is the live REST smoke with run-marked fixtures and verified cleanup.

**Ticket contact options (F002)**: A contact-options service loads and authorizes the requested asset in one transaction
(record-level read, then, for a shared-workspace member, the whole-group read decision) before any contact is loaded.
Missing and denied ids are indistinguishable (empty options, or the same not-found). The model function itself stays
unauthenticated for trusted server callers (ticket creation, RMM alert worker) that already hold an authorized or system
context.

**Custody (F006, F010, F011)**: Every custody mutation (open, receive, move, hand off, ship, return, update, plus RMA
close/record wrappers) evaluates `update` inside the writing transaction; queries keep `read`. The REST controller
passes the mapped, key-aware principal and uses the action-aware guard for `update` at the boundary. Behavioral test: read
allowed, update denied leaves every custody table and the asset status unchanged.

**Stock RMA (F007)**: `deployReplacement` requires `asset:update` coarse and the record `update` decision for
`rma.asset_id` inside the transaction before any write. Generalize the stock-RMA loader to take the actor and required
record action so every stock workflow that writes a linked asset uses the same mechanism; a read-allowed/update-denied
actor cannot alter the asset, stock units, movement ledger or RMA.

**Warranty claims (F008)**: Keep `ticket_id` off the directly exposed generic action; the ticket-aware composition command
is the only way to name a ticket; the open custody episode's ticket and any named ticket are authorized inside the insert
transaction with denied/missing concealed identically; reject cross-client asset/ticket associations unless the product
supports them. The post-write reload must not return a ticket number the caller cannot read.

**Authorization helpers (F009)**: Implement the evaluator (design 1) and route all per-record and batch helpers through it.

**Site audits (F016)**: Server-side, record-aware: require `asset:read` and `asset:update` for mutations; batch-authorize every
asset entering a snapshot (filter the scope query by the caller's read and update decisions, so the snapshot and
`expected_count` contain only authorized assets); authorize the marked asset for read and update; re-authorize all
affected assets at completion before writing history and last-audit columns; reads (list, get) reject or filter audits that
contain assets the caller cannot read without leaking denied records or counts. The service receives the mapped principal
including `apiKeyId`.

## Data / API / Integrations

- No schema change expected. REST status codes stay within the existing vocabulary (401/403/404/400); denial of an
  ID-addressed record, for reads and mutations alike, is the same 404 as in the asset read guard; 403 is reserved for a missing
  coarse permission.
- No new RBAC resource or permission.
- Optional: a mapper and guard in `server/src/lib/api/controllers/` (next to `assetReadGuard.ts`); evaluator in
  `packages/authorization/src/` (kernel or `assetReadAuthorization.ts`); contact-options service in `packages/assets`.

## Security / Permissions

Coarse RBAC stays the first gate; record-level authorization is the second, action-specific, evaluated for the acting
principal (user + API key identity + delegated-principal restrictions) on the same transaction as the write. Denials
must not disclose restricted ids, counts, names, contact emails or ticket numbers.

## Risks, ordering and rollout notes

- Order: evaluator (F009) and mapper/guard (F017, F018) first; then groups REST (F001, F012-F015) and custody REST
  (F010, F011); then contact options, RMA deploy, warranty, audits; verification of the likely-fixed items (F003-F006, F008)
  can run in parallel with writing their regression tests.
- Behavior change risk: the evaluator will start denying records that previously leaked through when a bundle has
  `constraints`. Admin/unrestricted callers have no constraints and are unaffected; test an unrestricted caller on every
  endpoint.
- Group REST callers that relied on partial success (for example removing a stale member) now get a uniform denial
  for mixed-scope groups; the web UI already behaves this way, so the UI is unchanged.
- Site audits: snapshots now exclude assets the caller cannot update. Existing in-progress audits created before the
  fix may contain such assets; complete/mark must re-authorize and skip or reject them rather than assume the snapshot is trusted.
- No migrations. No feature flag; the fix is a bug fix.
- Public repo: plan and tests must contain no customer, tenant or ticket details.

## Open Questions

- Resolved: every ID-addressed REST group denial (read or mutation, mixed-scope or excluded or absent group, including a group the caller can partly see) answers the same non-disclosing 404, byte-identical to a nonexistent id; 403 is kept only for a missing coarse permission (no `asset:read` / `asset:update` for the action), because a 403 on mutation would be an existence oracle.
- Should REST audit completion skip, or fail on, snapshot assets that became unauthorized since start (default: fail closed with a generic error and write nothing).
- Is a cross-client warranty-claim ticket association a supported flow (default: reject).

## Acceptance Criteria (Definition of Done)

1. For each of the 16 structured findings (F001-F016) and the free-form card `8e0df237` (F020-F022), the implementer has either (a) a regression test that fails without the
   fix and passes with it, or (b) pinned code evidence recorded in `SCRATCHPAD.md` that the finding is not real on main. Features marked
   `verifyFirst` are re-confirmed before any code change.
2. A read-allowed/update-denied actor (bundle: read by selected clients, update by team) cannot change group, membership,
   assignee, location, custody, stock-RMA/asset, warranty or audit state through any server action or REST route, and the
   database is unchanged after each denied attempt.
3. An API key whose own bundle narrows asset read/update is held to that bundle on group, custody and audit REST routes even
   when its owner is broadly authorized.
4. An empty group cannot be created, changed or deleted for a client the caller is not allowed to update, and a group cannot be created via REST with a supplied asset the caller cannot read and update (whole batch aborts, DB unchanged; T017).
5. A `scope.constraints` rule that excludes a record excludes it from every per-record and batch asset helper.
6. REST group list/get/mutation responses and audit reads contain only authorized data; denied and missing ids are
   indistinguishable, and error messages and bodies never contain a denied asset's id or metadata (T018).
7. `deployReplacement` and warranty claim open cannot write the linked asset or associate a ticket the actor cannot update/read.
8. Only one `ApiContext -> AssetAuthUser` mapper exists; the weak group helpers are gone or delegate to the boundary.
9. Existing asset-group, custody and RMA tests pass; an unrestricted caller still succeeds on every endpoint.
10. REST asset groups are also exercised by a live smoke run (T021) against the real REST authentication and routes with isolated, run-marked fixtures (clients, assets, groups, narrowed role and API key), including an unauthenticated/invalid-key case and a narrowed-key case, with teardown and a final DB check proving zero residual fixture rows even after a mid-run failure. Passing asset-summary or controller-mock tests alone does not satisfy card `8e0df237`.
11. `docs/AI_coding_standards.md` followed; existing helpers extended rather than near-duplicates added.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| `442d790d-67cc-59da-9b9d-5b6f349cb18b` | Security: authz in assertAssetGroupAssetsUpdatable | #4182 |
| `ba0d6f41-a12a-5b57-a995-b01cef1d3acb` | Security: authz in getAssetTicketContactOptions | #4185 |
| `d69a3401-5354-50a7-a19a-696b19b9a375` | Security: authz in setAssetGroupOwner | #4172 |
| `8d2eacbf-c3c2-532b-b5ba-c790a2b9158f` | Security: authz in updateAssetGroup | #4011 |
| `7fe06db5-c59a-5b62-ba1e-5ce3624dbc04` | Security: authz in addAssetsToGroup | #4200 |
| `fb8a4a0b-5245-5225-a3ac-fea6fc4401ac` | Security: authz in authorizeCustodyEpisode | #4063 |
| `b6f3a377-5421-5073-a78c-6ac5e28ddc7a` | Security: authz in deployReplacement | #4063 |
| `564aa7b8-e06d-51fe-9e86-86c65b4f4122` | Security: authz in openWarrantyClaimCore | #4063 |
| `6666bd9f-c43e-5330-aa3f-7161c0cd59a9` | Security: authz in isAssetActionAllowed | #4173 |
| `a8748590-f689-57dc-b8f4-c24421f78c47` | Security: authz in authUser | #4098 |
| `fe6a7dee-224e-55bb-a56d-d58a5fb056ba` | Security: authz in guardedAsset | #4023 |
| `ab362762-b431-555f-a397-b9c69a94da4f` | Security: 2 findings in ApiAssetGroupController.ts | #4182 |
| `ffcb952f-285a-5476-b63a-451a013b3452` | Security: authz in requireContext | #4098 |
| `c135bd86-21a9-5cfc-96eb-d60ec4c2a0fa` | Security: authz in ApiAssetGroupController | #4185 |
| `ad318563-ec89-5fd8-8559-5ef81269b0eb` | Security: authz in requireAssetPermission | #4207 |
| `8e0df237-b087-44cb-ade5-dda4b34cafab` | Security: enforce record scope across REST asset-group operations (free-form; follow-up of card 6def2f3e-7510-5e51-a979-9efdec924529) | #4185 |

Feature map: F001 442d790d; F002 ba0d6f41; F003 d69a3401; F004 8d2eacbf; F005 7fe06db5; F006 fb8a4a0b; F007 b6f3a377;
F008 564aa7b8; F009 6666bd9f; F010 a8748590; F011 fe6a7dee; F012 and F013 ab362762; F014 ffcb952f; F015 c135bd86;
F016 ad318563; F017-F019 shared mechanism supporting several cards; F020-F022 8e0df237 (REST asset groups: list/detail, every mutation variant, API-key identity).
