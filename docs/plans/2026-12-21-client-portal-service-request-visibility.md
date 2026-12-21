# Client portal: Service request submission visibility scoping (Slice 1 of 2)

Card: `901b90cf-8b8a-48d0-b291-eb1a21ca30f4`
PSA ticket: `alga-2026-0003687`
Branch: `feature/client-portal-service-request-submission-visibil`
Base inspected: `bec24333dd`
Status: design only. No production code in this commit.

## 1. Problem and outcome

Client portal users currently see every `service_request_submissions` row for
their client across:

- `/client-portal/request-services/my-requests` (`listMyServiceRequestSubmissionsAction`)
- `/client-portal/request-services/my-requests/[submissionId]`
  (`getMyServiceRequestSubmissionDetailAction`)
- The submit confirmation banner (`getMyServiceRequestSubmissionSuccessMessage`)
- `/client-portal/request-services` recent requests (`listMyRecentServiceRequestsAction`)
- The portal dashboard service-request count and recent activity
  (`getDashboardMetrics`, `getRecentActivity`)
- Potentially the full-text search index if a principal can hold
  `service_request:read` and reach `runAppSearch` / `/api/v1/search`

Service requests can contain sensitive records (for example employee
offboardings). Slice 1 closes that gap by:

1. Adding an independently configurable `service_request_scope` to visibility
   groups, with a lock-step backfill from `ticket_scope` and a narrow fallback
   for contacts without a group.
2. Extending the shared portal-visibility resolver and predicates with a
   service-request predicate (client / contact / group).
3. Routing every client-portal read path through that single predicate and
   exposing the scope in the visibility-group UI/actions.
4. Feeding `service_request_submissions` through the shared authorization kernel
   and the bundle catalog so EE ABAC bundles can narrow reads and redact fields
   on top of visibility groups.
5. Ensuring the search index cannot leak out-of-scope submissions to a
   client-portal search principal.

## 2. Locked decisions and assumptions

### 2.1 Locked decisions from the card

- **Column and backfill:** Add
  `service_request_scope` (`'contact' | 'group' | 'client'`) to
  `client_portal_visibility_groups`. Backfill existing groups from each group's
  `ticket_scope`. New groups default to `'contact'`; a contact with no group
  resolves service-request scope to `'contact'` unless `is_client_admin`, in
  which case the effective scope is `'client'`.
- **Group meaning:** `'group'` scope admits submissions whose `contact_id` is
  either a contact in the same `portal_visibility_group_id` or in the viewing
  contact's `manager_contact_id` reporting tree (self plus transitive reports),
  matching ticket contact-scope hierarchy semantics. Resolve the group contact
  set once per request in
  `packages/authorization/src/portal/visibility.server.ts`; do not put a
  correlated subquery in the predicate (Citus-safe).
- **Kernel/catalog:** Add SQL and JS visibility predicates for
  `service_request_submissions` in
  `packages/authorization/src/portal/visibility.ts`, add a shared read
  authorization helper parallel to `ticketReadAuthorization.ts`, add
  `same_visibility_group` to the relationship templates and template catalog,
  and add `'service_request_submission'` to `BUNDLE_RULE_RESOURCE_TYPES`.

### 2.2 Assumptions recorded as risks

- The referenced plan
  `ee/Docs/Plans/2026-11-29-portal-default-visibility-and-tenant-groups`
  (and `/card 0bdc6ae2`) is not present in this worktree/branch. This plan
  follows the locked card wording and the existing code. Verify the final
  fallback/default semantics against that plan when it is available.
  (This repository uses lower-case `ee/docs/plans`.)
- `'contact'` service-request scope is implemented like ticket/asset/project
  contact scope: the contact themself plus their transitive
  `manager_contact_id` reports. `'group'` adds same-visibility-group contacts
  to that same reporting tree. If product intends `'contact'` to mean strictly
  self-only for service requests, that is a one-branch change in the predicate;
  it is not assumed here.
- Group members are the contacts with the same non-null
  `portal_visibility_group_id` in the same client; the reporting tree is the
  viewing contact's subtree, not the subtree of every group member.
- The default for a contact with no visibility group changes for service
  requests from today's all-client visibility to `'contact'`
  (`is_client_admin` still resolves to `'client'`). Tickets, assets and
  projects keep their existing defaults. This is the locked narrow fallback,
  but it is a customer-visible change for ungrouped portal users.
- Service-request submissions are attributed to contacts through
  `service_request_submissions.contact_id`. Submissions with NULL
  `contact_id` fail closed under `'contact'`/`'group'` scope. The write path
  already records `contact_id` for portal submissions and MSP on-behalf
  submissions; no legacy data backfill is proposed in Slice 1.
- The portal visibility group UI has a second writer in the MSP contacts area
  (`packages/clients`). It is included below as parity work so the new column is
  editable and saved consistently from both management surfaces.

## 3. Current code map

| Concern | Current location |
|---|---|
| Group schema (no `service_request_scope`) | `server/migrations/20260315110000_create_client_portal_visibility_groups.cjs`; `20260912090000_add_client_portal_ticket_scope.cjs`; `20261002090000_add_portal_manager_scope.cjs` |
| Portal visibility context resolver | `packages/authorization/src/portal/visibility.server.ts` (`getClientContactVisibilityContext`) |
| Portal visibility SQL/JS predicates | `packages/authorization/src/portal/visibility.ts` (`applyTicketVisibilityFilter`, `applyAssetVisibilityFilter`, `applyProjectVisibilityFilter`, `ticketMatchesVisibility`, etc.) |
| Client portal settings UI/actions | `packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx`; `packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions.ts` |
| MSP contacts UI/actions (same table) | `packages/clients/src/components/contacts/ContactPortalTab.tsx`; `packages/clients/src/actions/contact-actions/contactActions.tsx` |
| Kernel templates/catalogs | `packages/authorization/src/kernel/relationshipTemplates.ts`; `packages/authorization/src/kernel/contracts.ts`; `packages/authorization/src/bundles/catalog.ts`; duplicate `server/src/lib/authorization/bundles/catalog.ts` |
| Ticket read helper pattern | `packages/authorization/src/ticketReadAuthorization.ts`; `packages/authorization/src/ticketRecordAuthorization.ts` |
| Submission client read functions | `server/src/lib/service-requests/submissionHistory.ts` (`listClientServiceRequestSubmissions`, `getClientServiceRequestSubmissionDetail`, `getClientServiceRequestSubmissionSuccessMessage`) |
| Portal request-services actions | `server/src/app/client-portal/request-services/my-requests/actions.ts`; `server/src/app/client-portal/request-services/actions.ts`; `server/src/app/client-portal/request-services/submissionSuccessMessage.ts`; `server/src/app/client-portal/request-services/page.tsx` |
| Portal dashboard | `packages/client-portal/src/actions/client-portal-actions/dashboard.ts` (`getDashboardMetrics`, `getRecentActivity`) |
| Search indexer/ACL | `packages/search/src/indexers/service_request_submission.ts`; `packages/search/src/acl.ts`; `packages/search/src/runAppSearch.ts` |
| Bundle policy UI/seat policy | `ee/server/src/components/settings/policy/PolicyManagement.tsx`; `packages/co-managed/src/seatAuthority.ts`; `server/public/locales/*/msp/admin.json` |

## 4. Implementation plan

### Phase 1: Schema/migration (Citus-safe)

Create
`server/migrations/20261221100000_add_service_request_scope_to_client_portal_visibility_groups.cjs`
with `exports.config = { transaction: false }` (needed for concurrent index
creation and Citus-safe DDL ordering, matching
`20261002090000_add_portal_manager_scope.cjs`).

`up(knex)` must be idempotent and ordered as follows:

1. `ALTER TABLE client_portal_visibility_groups ADD COLUMN IF NOT EXISTS service_request_scope text`
   (nullable first, so backfill state is detectable and a rerun never
   overwrites an administrator's stored `'group'` value).
2. Backfill existing rows from `ticket_scope`, only where the new column is
   still NULL:
   ```sql
   UPDATE client_portal_visibility_groups
   SET service_request_scope = CASE
     WHEN ticket_scope IN ('client', 'contact') THEN ticket_scope
     ELSE 'contact'
   END
   WHERE service_request_scope IS NULL
   ```
3. Remaining NULL rows (for example an unusual pre-existing row) fall back to
   `'contact'`.
4. `ALTER TABLE ... ALTER COLUMN service_request_scope SET DEFAULT 'contact'`
   and `SET NOT NULL`.
5. Add/check guardedly via `pg_constraint`:
   `client_portal_visibility_groups_service_request_scope_check`
   `CHECK (service_request_scope IN ('client', 'contact', 'group'))`.
6. Add a supporting index for the one-query group-contact resolution:
   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contacts_tenant_client_visibility_group
   ON contacts (tenant, client_id, portal_visibility_group_id)
   WHERE portal_visibility_group_id IS NOT NULL
   ```
   (Leading tenant column keeps it valid on Citus-distributed `contacts`; the
   index is an optimization, not a correctness dependency.)

`down(knex)` drops the check constraint and column if present, and drops the
index concurrently.

Backfill result:

- `ticket_scope = 'client'` → `service_request_scope = 'client'`
- `ticket_scope = 'contact'` → `service_request_scope = 'contact'`
- Existing groups are never silently moved to `'group'`; `'group'` is opt-in via
  the group editor.
- New groups and any row inserted without the column get the locked default
  `'contact'`.

Add a contract test
`server/src/test/unit/migrations/serviceRequestScopeMigration.contract.test.ts`
mirroring `portalManagerScopeMigration.contract.test.ts`: asserts
`transaction: false`, `IF NOT EXISTS`/guarded DDL, backfill from `ticket_scope`,
`DEFAULT 'contact'`/`NOT NULL`, constraint values, rerun idempotency preserving
an existing `'group'`/`NULL` state, and `down` ordering. Add a DB-backed
migration test if the existing migration integration harness supports it.

### Phase 2: Portal resolver and predicates

#### 2.1 `packages/authorization/src/portal/visibility.ts`

Extend the shared visibility model:

```ts
export type PortalVisibilityScope = 'client' | 'contact';
export type ServiceRequestVisibilityScopeType = 'client' | 'contact' | 'group';
```

Add to `ContactVisibilityContext`:

- `serviceRequestScope?: ServiceRequestVisibilityScopeType`
- `effectiveServiceRequestScope?: ServiceRequestVisibilityScopeType`
- `groupContactIds?: string[]`

Add a narrower interface usable by call sites and tests:

```ts
export interface ServiceRequestVisibilityScope {
  contactId: string;
  clientId: string;
  effectiveServiceRequestScope?: ServiceRequestVisibilityScopeType;
  /** Self + transitive reports under manager_contact_id. */
  visibleContactIds?: string[];
  /**
   * Only populated when effective service-request scope is 'group':
   * same-group contacts plus the viewer's self/reports tree.
   */
  groupContactIds?: string[];
  serviceRequestScope?: ServiceRequestVisibilityScopeType;
}
```

Predicates:

- `resolveServiceRequestAllowedContactIds(scope)`:
  - `'contact'`: `resolveVisibleContactIds(scope)` (always includes
    `scope.contactId`, plus `visibleContactIds`).
  - `'group'`: union of `resolveVisibleContactIds(scope)` and
    `scope.groupContactIds ?? []`; an absent list narrows to self/reports,
    never to client-wide.
  - `'client'`: not called.
  - Missing/invalid effective scope reads as `'contact'` (fail closed), matching
    the optional-grant convention used by assets/projects. Missing `clientId` or
    `contactId` narrows to `1 = 0` / `false` rather than throwing from read
    paths.

- `applyServiceRequestVisibilityFilter(query, visibility, { clientColumn, contactColumn })`:

  - Always applies `clientColumn = visibility.clientId` (single choke point).
  - `'client'`: no contact restriction.
  - `'contact'` / `'group'`: restrict `contactColumn` to the resolved allowed
    contact ids; if none can be resolved, `whereRaw('1 = 0')`.
  - Never emits a correlated subquery; the group id list is already resolved and
    bound as an `IN`/`=` predicate.

- `serviceRequestMatchesVisibility(record, scope)`:

  - JS twin of the SQL predicate.
  - Record shape: `{ clientId?: string | null; contactId?: string | null }`.
  - Requires matching `clientId`; `'client'` admits any contact (including
    NULL), `'contact'`/`'group'` require a non-null `record.contactId` in the
    allowed set; missing record/context returns false (never throws).

Tests in `packages/authorization/src/portal/visibility.test.ts` pin SQL/JS parity
for client, contact, group, admin/narrow fallback, other-client denial, NULL
contact denial, and missing `groupContactIds` fail-closed behavior. Also extend
the kernel parity tests for the new `same_visibility_group` template.

#### 2.2 `packages/authorization/src/portal/visibility.server.ts`

Extend `getClientContactVisibilityContext`:

1. **No-group early return:**
   - Keep `ticketScope`, `effectiveTicketScope`, `assetScope`,
     `effectiveAssetScope`, `projectScope`, `effectiveProjectScope` as
     `'client'` (existing behaviour).
   - Set `serviceRequestScope: 'contact'` and
     `effectiveServiceRequestScope: isClientAdmin ? 'client' : 'contact'`.
   - If effective service-request scope is `'contact'`, resolve
     `visibleContactIds` (self + reports) once, using the existing
     `resolveVisibleContactIds` helper. This means a no-group non-admin now
     resolves the subtree; the existing "no group gets no hierarchy" test must
     be updated to reflect the locked service-request fallback. Do not turn on
     ticket profile/watch grants for a ticket-client-scoped user.
2. **Grouped contact:**
   - Select `service_request_scope` alongside `ticket_scope`, `asset_scope`,
     `project_scope` from `client_portal_visibility_groups`.
   - Validate `service_request_scope`; a missing value on a pre-migration mock
     falls back to `group.ticket_scope` (if valid) else `'contact'`, never
     `'client'`. Invalid stored value throws the same fail-closed shape as the
     existing invalid ticket/asset/project scope errors.
   - `effectiveServiceRequestScope = isClientAdmin ? 'client' : serviceRequestScope`.
3. **Subtree and group contact set:**
   - Include `effectiveServiceRequestScope === 'contact' || 'group'` in
     `needsSubtree` so `visibleContactIds` is resolved once.
   - Only when `effectiveServiceRequestScope === 'group'` (admin override does
     not need it), run one plain query:
     ```ts
     const groupMembers = await tenantScopedTable<{ contact_name_id: string }>(
       trx, 'contacts', tenant
     )
       .where({
         client_id: contact.client_id,
         portal_visibility_group_id: contact.portal_visibility_group_id,
       })
       .select('contact_name_id');
     ```
     Compute `groupContactIds = unique([...(visibleContactIds ?? [contactId]), ...groupMembers ids])`.
     No correlated subquery; the query is tenant/client/group indexed.
   - Return `serviceRequestScope`, `effectiveServiceRequestScope`, and
     (only when resolved) `groupContactIds`.
   - Keep workspace ticket/asset resolution limited to ticket/asset scopes as
     today; service requests have no workspace grant.

Update exact-equality tests in
`packages/tickets/src/lib/clientPortalVisibility.test.ts` (T005/T006/T011 and
the "no group" hierarchy expectations) for the new context fields and the
narrow service-request default. Add resolver tests for:
- grouped `'group'` scope resolves same-group contacts plus self/reports;
- two groups for the same client do not see each other;
- client admin with a `'group'`/`'contact'` group resolves effective `'client'`
  and skips group contact lookup;
- invalid `service_request_scope` fails closed;
- ungrouped non-admin has effective `'contact'` and visible contact ids;
- ungrouped admin has effective `'client'`;
- a contact in another client cannot see submissions even if a malformed group id
  matches (existing group client mismatch check remains).

Also update test trx fixtures that mock `contacts`/`client_portal_visibility_groups`
(for example `packages/clients/.../visibilityGroupActions.integration.test.ts`)
to support the new group-member select and the `service_request_scope` column.

### Phase 3: Visibility group UI and actions

#### 3.1 Client portal action/UI (named in card)

`packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions.ts`:

- Extend `visibilityGroupSchema` with
  `serviceRequestScope: z.enum(['client', 'contact', 'group']).default('contact')`.
- Extend `VisibilityGroup` with
  `service_request_scope: 'client' | 'contact' | 'group'`.
- Include `service_request_scope` in list/detail selects.
- On create insert `service_request_scope: payload.serviceRequestScope`.
- On update use the same omitted-means-unchanged pattern as asset/project:
  `...(input.serviceRequestScope !== undefined ? { service_request_scope: payload.serviceRequestScope } : {})`
  so an older caller that omits the field cannot reset `'group'` to a default.

`packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx`:

- Add `serviceRequestScope` state, default `'contact'` (locked narrow default),
  reset to `'contact'`.
- Hydrate on edit from `group.service_request_scope ?? 'contact'`.
- Send `serviceRequestScope` in create/update payload.
- Render a `RadioGroup` alongside Ticket / Device / Project scopes with three
  options: client, contact, group. Use distinct labels/descriptions for service
  requests; do not reuse ticket copy that mentions watchers/boards.
- Add service requests to the group summary line, e.g.
  `Tickets: … · Devices: … · Projects: … · Service requests: …` with
  `scopeSummaryAll` / `scopeSummaryOwn` / a new `scopeSummaryGroup` label.

#### 3.2 MSP contacts parity (same table)

Because `packages/clients/src/actions/contact-actions/contactActions.tsx` writes
the same `client_portal_visibility_groups` table:

- Extend `VisibilityGroupListItem`, `VisibilityGroupRow`,
  `VisibilityGroupPayload`, `isVisibilityScope`/validation to accept `'group'`
  for `serviceRequestScope` only (`ticketScope`/`assetScope`/`projectScope`
  stay `'client' | 'contact'`).
- Select `service_request_scope` in list/detail; insert default `'contact'`;
  update only when supplied.
- Extend `ContactPortalTab.tsx` types/state/hydration/payload/summary and add the
  three-option service-request radio. Include `service_request_scope === 'contact' || 'group'`
  in `selectedGroupIsContactScoped` so the manager-scope note reflects service
  request visibility too.

#### 3.3 Locales

Update every locale file that has visibility group keys (the test
`visibilityGroupsLocales.test.ts` requires identical key sets across
`en, de, es, fr, it, nl, pl, pt, xx, yy`):

- `server/public/locales/*/client-portal.json` under
  `clientSettings.visibilityGroups`
- `server/public/locales/*/msp/contacts.json` under `portal.visibilityGroups`

Add keys for the service-request scope label/options/descriptions, group
summary label, and include `serviceRequests` in `scopeSummary` (and update
`assignmentHelp` to mention service requests). Update the locale tests' expected
keys/defaults.

Tests:

- `packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions.test.ts`:
  create sends default/selected `service_request_scope`; update sends it only
  when supplied; list/detail selects include it.
- `packages/client-portal/src/components/settings/VisibilityGroupsSettings.test.tsx`:
  default is `'contact'`, all three options render, create/update payloads
  include it, edit hydration reads it, summary includes service requests.
- MSP contact portal tests/fixtures for the parallel UI/actions.

### Phase 4: Authorization kernel, catalogs and shared read helper

#### 4.1 Relationship template `same_visibility_group`

- `packages/authorization/src/kernel/contracts.ts`: add
  `'same_visibility_group'` to `RelationshipTemplateKey`.
- `packages/authorization/src/kernel/relationshipTemplates.ts`:
  - `matches(input)`: true only when `input.record?.contactId` is non-empty and
    `input.contactVisibility?.groupContactIds` contains it. Missing record,
    contact id, contact visibility, or resolved group list → false (fail
    closed). This intentionally works only when the resolver populated
    `groupContactIds` (group service-request scope); an ungrouped/admin/internal
    subject gets no group grant.
  - `compileSql(builder, ctx)`: requires
    `ctx.contactVisibility?.groupContactIds` and `ctx.adapter.contactColumn`;
    otherwise `whereRaw('1 = 0')`. Otherwise emit an `IN`/`=` predicate on
    `contactColumn` from the unique non-empty group contact ids. No correlated
    subquery, no new adapter column needed.
- Add `'same_visibility_group'` to:
  - `AUTHORIZATION_TEMPLATE_CATALOG` in
    `packages/authorization/src/bundles/catalog.ts`
  - the duplicate catalog in
    `server/src/lib/authorization/bundles/catalog.ts`
  - EE policy UI `TEMPLATE_SUMMARY_KEYS` in
    `ee/server/src/components/settings/policy/PolicyManagement.tsx` and the
    `policyManagement.templateSummaries.sameVisibilityGroup` key in all
    `server/public/locales/*/msp/admin.json` locales.
- Update tests:
  - `server/src/test/unit/authorization/bundle.catalog.test.ts` includes the new
    template key.
  - `server/src/test/unit/authorization/kernel.relationshipSql.test.ts`
    `ALL_TEMPLATES` includes it and pins allow/deny SQL.
  - Add `packages/authorization/src/portal` or kernel tests for JS/SQL parity of
    `same_visibility_group`, including missing `groupContactIds` deny and
    same-group hit.

#### 4.2 Register `service_request_submission` in the bundle catalog

- Add `'service_request_submission'` to `BUNDLE_RULE_RESOURCE_TYPES` in
  `packages/authorization/src/bundles/catalog.ts` (single list used by policy
  UI/preview/starter bundles).
- Add English label under `policyManagement.resourceTypes.service_request_submission`
  in all `server/public/locales/*/msp/admin.json` (the policy resource-section
  test requires an English label for every catalog type).
- Update `packages/co-managed/src/seatAuthority.ts`:
  `SEAT_AUTHORITY_POLICY` must classify the new catalog resource or
  `seatAuthority.test.ts` fails. Add an explicit denial for
  `service_request_submission` (service-request submissions are client-generated
  intake records outside the co-managed seat technician surface), with a
  non-empty reason; add/confirm it appears in seat policy tests.
- Check `packages/authorization/src/__tests__/bundles/closedBundlePreview.test.ts`
  and `starterBundleUpgrade.test.ts`: they derive from the catalog, so adding a
  type should remain consistent, but the closed-preview expectation may now
  deny `service_request_submission` for bundles that do not name it. Update
  expectations if any hard-code the list.

#### 4.3 Shared read helper

Create `packages/authorization/src/serviceRequestReadAuthorization.ts` and
export it from `packages/authorization/package.json` (subpath
`./serviceRequestReadAuthorization`) and where appropriate from
`packages/authorization/src/index.ts`. Mirror `ticketReadAuthorization.ts`:

- `ServiceRequestReadScope` type:
  `{ tenant, subject: AuthorizationSubject | null, rules: BundleNarrowingRule[], contactVisibility: ContactVisibilityContext | null | undefined, requestCache }`.
  `contactVisibility` is `undefined` for internal principals, `null` for a
  client principal whose context failed (deny all), and the resolver context for
  client principals.
- `createServiceRequestReadScope(trx, tenant, user, options?: { requestCache?; contactVisibility? })`:
  - Uses `resolveClientVisibility(trx, tenant, user)` (exported from
    `ticketRecordAuthorization.ts`) unless a pre-resolved context is passed by
    the dashboard.
  - Uses the same `probeTenantAuthorizationScope` fast path as ticket reads:
    internal user with no published assignments and no resolver subjects returns
    `subject: null, rules: []` with no subject load.
  - Otherwise resolves the authorization subject and calls
    `resolveBundleNarrowingRulesForEvaluation(trx, { subject, resource: { type: 'service_request_submission', action: 'read' }, contactVisibility, requestCache, knex: trx })`.
  - Returns the reusable scope; callers create it once per request.
- `toServiceRequestAuthorizationRecord(row)`:
  - `id: row.submission_id`
  - `clientId: row.client_id`
  - `contactId: row.contact_id`
  - `ownerUserId: row.submitted_by_user_id ?? row.requester_user_id ?? null`
    (MSP on-behalf submissions belong to the submitting MSP user; self-service
    portal submissions belong to the requester portal user).
- `createServiceRequestRelationshipSqlAdapter(alias = 'submission')`:
  - `idColumn: ${alias}.submission_id`
  - `clientColumn: ${alias}.client_id`
  - `contactColumn: ${alias}.contact_id`
  - `applyOwnerUsers(builder, userIds)` matching the owner expression above
    (`submitted_by_user_id IN (...) OR (submitted_by_user_id IS NULL AND requester_user_id IN (...))`),
    denying when `userIds` is empty.
  - `applyAssignedUsers` denies (no assignment relation on submissions); no
    board/team columns.
- SQL narrowing `narrowServiceRequestQueryToReadable(trx, scope, builder, alias = 'submission')`:
  - Base visibility: if `contactVisibility === null`, deny (`1 = 0`); if
    defined, apply `applyServiceRequestVisibilityFilter(builder, contactVisibility, { clientColumn, contactColumn })`;
    if undefined (internal), no contact restriction.
  - If `scope.subject !== null`, compile bundle rules with
    `compileResourceReadAuthorizationSql(builder, { resourceType: 'service_request_submission', action: 'read', builtinRules: [], bundleRules: scope.rules, ctx: { subject, contactVisibility, adapter } })`.
  - If SQL compilation is unsupported (for example a rule template the compiler
    cannot express), mirror the ticket helper's fallback: take the caller's
    candidate rows (clear select/order/limit/offset, select authorization
    columns plus `submission_id`), evaluate the base JS predicate plus the
    kernel per row, then narrow the original builder by readable submission ids.
  - Never filter after pagination or after count; apply before selecting/counting.
- JS/per-row helper `authorizeServiceRequestRows(trx, scope, rows)` (and a
  single-row variant):
  - For each row evaluate `serviceRequestMatchesVisibility` when
    `contactVisibility` is defined (`null` denies all) AND the kernel decision
    for `service_request_submission:read` with the bundle provider and
    `toServiceRequestAuthorizationRecord(row)` (so `own`, `same_visibility_group`
    and any other template/constraint compose with AND semantics).
  - Pass `contactVisibility` in the kernel evaluation input so
    `same_visibility_group` can read `groupContactIds`.
  - Apply `decision.redactedFields` through `projectReadableRecord`. To support
    real field redaction, add `'service_request_submission'` to
    `ProjectableResource` and `DEFINITIONS` in
    `packages/authorization/src/recordProjection.ts`, with aliases/identifiers
    for `submission_id`, `request_name`, `submitted_payload`, `contact_id`,
    `contact_name`, `client_id`, `client_name`, `created_ticket_id`, and related
    snake_case/camelCase spellings. A redacted identity drops the row.
- `readableServiceRequestIds(trx, scope, ids)` for narrow lookups.
- Tests: new unit tests alongside the helper (SQL compile parity with the base
  predicate, internal fast path, client visibility context, bundle `own` +
  `same_visibility_group` layering, `hide_sensitive_fields` redaction, failed
  bundle resolution denies/fails closed, empty ids no-op) and an integration
  parity test with real Postgres if the existing ticket ABAC test pattern is
  reused.

### Phase 5: Wire every call site through the shared predicate/helper

#### 5.1 `server/src/lib/service-requests/submissionHistory.ts`

Change the three client-facing functions to take the resolved scope instead of
only a raw `clientId`, so a caller cannot accidentally read client-wide:

- `listClientServiceRequestSubmissions(knex, tenant, scope: ServiceRequestReadScope)`
  (or a narrow `ServiceRequestVisibilityScope` where the helper is not needed;
  use the read scope so EE bundle rules apply): apply
  `narrowServiceRequestQueryToReadable` / `applyServiceRequestVisibilityFilter`
  to the `service_request_submissions as submission` query with
  `{ clientColumn: 'submission.client_id', contactColumn: 'submission.contact_id' }`,
  replacing the current `.where({ 'submission.client_id': clientId })`. Apply
  row projection/redaction if bundle rules redact fields. Keep ordering and
  joins unchanged.
- `getClientServiceRequestSubmissionDetail(knex, tenant, scope, submissionId)`:
  apply the same predicate (and row authorization/projection) before returning;
  out-of-scope returns `null` (same not-found semantics, no existence oracle).
  Keep `contact_id` selected internally for `resolveLookupLabels`, not in the
  portal DTO.
- `getClientServiceRequestSubmissionSuccessMessage(knex, tenant, scope, submissionId)`:
  apply the same predicate; out-of-scope returns `null`. This closes the
  confirmation-banner read for another contact's submission.
- Keep the admin functions (`listServiceRequestSubmissionsForDefinition`,
  `getServiceRequestSubmissionDetailForDefinition`,
  `getServiceRequestSubmissionHistoryDetail`) unchanged.
- Update all direct test callers (41 references across these integration test
  files) to pass an explicit client-scope read scope:
  - `server/src/test/integration/serviceRequestClientOwnership.integration.test.ts`
  - `serviceRequestVersionIntegrity.integration.test.ts`
  - `serviceRequestWorkflowExecution.integration.test.ts`
  - `serviceRequestPortalHistory.integration.test.ts`
  - `serviceRequestTicketExecution.integration.test.ts`
  - `serviceRequestStoreOnlySubmission.integration.test.ts`
  - `serviceRequestSubmissionLifecycle.integration.test.ts`
  Add a small test-local helper or export a factory for constructing a
  client-scoped scope so these fixtures stay readable.

#### 5.2 Portal request-services server actions

- `server/src/app/client-portal/request-services/my-requests/actions.ts`:
  - In each action, after `isClientUserType`, require
    `currentUser.contact_id`; inside the transaction call
    `createServiceRequestReadScope(trx, tenant, currentUser)` once and pass it
    to `listClientServiceRequestSubmissions` /
    `getClientServiceRequestSubmissionDetail`. Missing contact or failed
    visibility resolution returns `[]` / `null` (fail closed).
  - `getAuthenticatedClientId` may remain as the session client check, but the
    actual query restriction comes from the shared scope (assert the resolved
    context `clientId` matches the authenticated client or rely on the
    contact-derived `clientId`).
- `server/src/app/client-portal/request-services/actions.ts`:
  - `listMyRecentServiceRequestsAction`: create the shared read scope once per
    transaction and pass it to `listClientServiceRequestSubmissions` before
    slicing to the limit.
- `server/src/app/client-portal/request-services/submissionSuccessMessage.ts`:
  - Resolve the same read scope from `currentUser` and pass it to
    `getClientServiceRequestSubmissionSuccessMessage`; this is the extra caller
    not listed in the brief but directly calls the changed helper.
- `server/src/app/client-portal/request-services/page.tsx` already looks up
  `submittedSummary` from `allSubmissions`; both now come from the narrowed
  action, so no additional filter is needed.
- `server/src/app/client-portal/request-services/[definitionId]/actions.ts`
  (submission creation/catalog) is unchanged in Slice 1.

#### 5.3 Portal dashboard (`packages/client-portal/src/actions/client-portal-actions/dashboard.ts`)

- Import the service-request predicate/read helper.
- `getDashboardMetrics`:
  - Build the service-request read scope using the already-resolved `visibility`
    context (extend `createServiceRequestReadScope` to accept an optional
    pre-resolved `contactVisibility` so the dashboard does not resolve the
    group context twice) and narrow the:
    ```ts
    scopedDb.table('service_request_submissions')
      .where({ 'service_request_submissions.client_id': clientId })
    ```
    query through the shared predicate/helper before `.count('* as count')`.
  - Keep total-any-status behavior; do not filter by `execution_status`.
- `getRecentActivity`:
  - Narrow the recent service-request query with the same shared
    predicate/helper (before `.orderBy('created_at', 'desc').limit(3)`); apply
    row projection/redaction if bundle rules redact fields.
- Update `dashboard.visibility.test.ts` and `dashboard.contract.test.ts` /
  `dashboard.recurringServicePeriods.test.ts` mocks:
  - Update the mocked visibility context with
    `effectiveServiceRequestScope` (and `contactId`), and assert that the
    count/activity query receives the service-request predicate for contact,
    group, client-admin, and no-group-narrow scopes. Add a test that a
    contact-scoped user's dashboard count and recent service-request items omit
    another contact's submissions, and that an admin/no-group fallback behaves
    per locked decision.

#### 5.4 Search non-leak verification

`packages/search/src/indexers/service_request_submission.ts` itself only maps
rows to documents and does not decide visibility, so the leak boundary is the
search ACL/visibility layer:

- `packages/search/src/acl.ts`:
  - Add `service_request_submission: 'service_request_submission'` to
    `SEARCH_TYPE_RESOURCE` so internal bundle client restrictions resolved by
    `resolveClientAccess` map to this search type.
  - Add `'service_request_submission'` to `STRICT_CLIENT_SCOPE_OBJECT_TYPES`
    so a scoped client principal cannot see an index row with NULL
    `client_scope_id`.
  - Mirror the ticket visibility integration in `prepareSearchVisibility`:
    when `allowedTypes` includes `service_request_submission` and the principal
    is a client portal principal (or a bounded principal with contact
    visibility / bundle rules), resolve a `ServiceRequestReadScope` and compile
    the service-request query restriction (using
    `narrowServiceRequestQueryToReadable` /
    `readableServiceRequestIds` against `service_request_submissions`) into a
    source-visibility SQL fragment keyed on `s.object_id`. On resolution failure,
    emit `s.object_type NOT IN ('service_request_submission')` (fail closed), as
    tickets do.
  - Register a default `service_request_submission` visibility verifier (and
    compiler where possible) that loads the live submission row and applies the
    shared base predicate + kernel read decision (including `same_visibility_group`
    and redaction). A stale/missing index row must not widen access.
- `packages/search/src/runAppSearch.ts`: `service_request_submission` already
  maps to `service_request:read` for coarse filtering. Note:
  `service_request:read` is not a seeded client-portal catalog permission today,
  so default client roles do not reach this type; the ACL/source visibility
  above is defense-in-depth for API/custom-role/service-principal paths and
  future client search surfaces. Do not rely on permission absence alone.
- Tests:
  - Unit test in `packages/search` for `prepareSearchVisibility` /
    `aclPredicateSql` with a client principal in contact scope, group scope, and
    client scope: out-of-scope submission rows are excluded before counts/pages
    and the verifier rejects stale/out-of-scope hits.
  - Add/update an integration test under `server/src/test/integration` that
    seeds submissions for two contacts in one client (same group / different
    group / reporting tree) and runs `runAppSearch` (or the shared
    `runSearchPage` path) for a client user holding a test role with
    `service_request:read`; assert only in-scope submission ids/bodies appear.
  - Keep `server/src/test/unit/searchIndexers.test.ts` indexer contract assertions
    unchanged (it verifies flattened payload/secrets and ACL metadata).

### Phase 6: Verification matrix

Run targeted tests (and typecheck/lint per package scripts) after each phase:

- `packages/authorization`: portal visibility parity, kernel relationship
  templates, bundle catalog/closed preview, new service-request read helper,
  typecheck/build.
- `packages/client-portal`: visibility group actions/settings, dashboard
  visibility/contract tests.
- `packages/clients`: contact visibility group actions/integration/UI tests.
- `packages/search`: ACL visibility tests + indexer contract tests.
- `packages/co-managed`: seat authority catalog classification tests.
- `server`: migration contract test, service-request portal history/client
  ownership integration tests, new service-request visibility + search
  integration tests, unit search indexer tests, policy resource/catalog tests,
  `contactActionsTenantScoped.contract.test.ts` if it inspects group actions.
- Locale tests: `visibilityGroupsLocales.test.ts`, admin locale/policy tests.
- Typecheck packages touched by new exports (`@alga-psa/authorization`,
  `@alga-psa/client-portal`, `@alga-psa/clients`, `@alga-psa/search`,
  `@alga-psa/co-managed`, server).

Acceptance outcomes to explicitly assert:

1. A no-group non-admin contact sees only own (+ reports) service requests on
   My Requests, detail (direct ID returns not found), confirmation banner,
   catalog recent list, dashboard count/activity, and search.
2. A no-group `is_client_admin` sees all client submissions.
3. A contact in group scope sees only submissions submitted by/for contacts in
   the same `portal_visibility_group_id` plus their own reporting tree; a
   different group in the same client and a different client are excluded.
4. A contact in contact scope cannot open a sibling contact's submission by
   guessing its ID; list, detail, success message, dashboard and search agree.
5. A group's scope can be independently configured as client/contact/group from
   both portal settings and MSP contact portal settings; existing groups are
   backfilled from `ticket_scope`; new groups default to `contact`.
6. EE bundle rules for `service_request_submission:read` using `own`,
   `same_visibility_group`, or `hide_sensitive_fields` narrow/redact only
   further, never widen a client-portal visibility result.
7. `client_portal_visibility_groups` migration is safe to rerun and contains no
   correlated subqueries in the service-request read predicates.

## 5. Out of scope (Slice 2: `82166b67-be9c-4410-90ed-9db2e7ab15fb`)

Do not implement in Slice 1:

- Inline live ticket status on Service Request pages.
- Public technician comments on the linked ticket.
- Service-request attachment downloads/content authorization changes beyond
  keeping the submission detail list scoped to readable submissions.
- A client reply composer on Service Request pages.
- The built-in kernel grant for linked tickets on hidden Service Request boards.
- Any change to the service-request submission write/execution/attachment
  storage paths, ticket visibility rules, or admin/MSP service-request
  management surfaces (except the visibility-group UI parity above).
- Any broad portal default-visibility rollout beyond the locked
  `service_request_scope` fallback in this card.

## 6. Open risks / items to confirm before implementation

1. **Missing referenced plan:** reconcile the locked backfill/default wording
   with `2026-11-29-portal-default-visibility-and-tenant-groups` if that plan
   lands/changes, especially whether `'contact'` scope for service requests
   includes the reporting tree (this plan assumes yes, matching tickets).
2. **Behavior change for ungrouped users:** existing no-group non-admin portal
   contacts currently see all client submissions; after Slice 1 they see only
   their own/reports. Confirm this is intended as the narrow fallback and that
   no tenant depends on ungrouped users seeing all submissions; admins retain
   client-wide access.
3. **Group membership set:** confirm that `'group'` is group-mates plus the
   viewer's reporting tree (not group-mates' reports). If group-mates' reports
   should also be included, extend the single resolver query in one place.
4. **Dual UI surfaces:** the card names `VisibilityGroupsSettings.tsx` and
   `visibilityGroupActions.ts`; the MSP contacts UI writes the same table. If
   MSP parity is deferred, new groups created from MSP would get the safe
   `'contact'` DB default and MSP users could not edit `'group'`; recommend
   including the parity change in Slice 1.
5. **Search permission:** `service_request:read` is not in the seeded permission
   catalog for client roles today and there is no client-portal global search
   page. The plan still adds search visibility enforcement so a custom role,
   API key, or future client search surface cannot leak; verify no existing
   internal search caller expects unresolved client-visibility contexts.
6. **Redaction projection:** supporting `hide_sensitive_fields` on
   `service_request_submission` requires adding a projection descriptor in
   `recordProjection.ts`; if that is too broad for Slice 1, the helper must
   still fail closed (deny or fall back) rather than return unredacted payloads
   when a redaction rule matches.
7. **Citus migration:** the table-wide backfill `UPDATE` runs on the
   visibility-groups table (small per-client table); verify on the distributed
   integration environment that the guarded `ADD COLUMN`/`UPDATE`/constraint
   ordering and the concurrent contacts index apply cleanly.
