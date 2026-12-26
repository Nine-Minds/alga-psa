# Escalation manager actions: authorization plan

- **Card:** 878a4b35-a9c0-521d-9cfb-f5a8a334192a · **Ticket:** alga-2026-0003761
- **Status:** plan only. Read against `0e32eb5133`; nothing here has been run yet.

## 1. Defect

The finding is confirmed by reading the code. All seven exports in
`packages/sla/src/actions/escalationManagerActions.ts` use `withAuth`, which
authenticates and sets the tenant but checks no permission. Each one names the caller
`_user` and ignores it.

| Action | Access | Product callers | Permission needed |
| --- | --- | --- | --- |
| `getEscalationManagers` | read, includes manager name and email | none | `sla_policy:read` |
| `getEscalationManagersForBoard` | read | none | `sla_policy:read` |
| `getEscalationManagerForLevel` | read | none | `sla_policy:read` |
| `getBoardEscalationConfigs` | read, lists every active board | `EscalationManagerSettings.tsx:59` | `sla_policy:read` |
| `setEscalationManager` | insert, update, delete | `EscalationManagerSettings.tsx:126` | `sla_policy:update` |
| `setBoardEscalationManagers` | insert, update, delete | none | `sla_policy:update` |
| `deleteEscalationManager` | delete | none | `sla_policy:update` |

The component is mounted at `server/src/app/msp/settings/sla/page.tsx:217`. The actions
without callers are still exported from a `'use server'` module, so they get the same guard.

**Impact.** Any signed-in tenant user, including a client-portal user, can list boards and
make themselves an escalation manager. Two services then act on that row:

- `escalationService.ts` adds the user to the ticket as a resource and sends the in-app
  notice and email. The email contains ticket number, title, client, priority and assignee.
- `slaNotificationService.ts:459` adds the user to threshold notices when
  `notify_escalation_manager` is on.

**Two related defects in the same code**

- Both setters check only that the manager exists in the tenant. A client user passes.
- `setBoardEscalationManagers` validates and writes one level at a time, and its `catch`
  *returns* the error inside `withTransaction`. A returned value commits, so a bad
  `level_2` leaves `level_1` saved while the caller sees a failure.

Cross-tenant IDs are already rejected because every query goes through `tenantDb`. The
tests below pin that behavior.

## 2. Authorization mechanism

Every action runs these checks in order, in its transaction, before any other query:

1. **Internal caller.** `user.user_type === 'internal'`. `hasPermission` already ignores
   non-client permissions for portal users; this check still holds if a permission or role
   row is misconfigured. It also excludes service principals, which `hasPermission` accepts.
2. **Permission.** `hasPermission(user, 'sla_policy', 'read' | 'update', trx)`.
3. **Target validation, writes only.**
   - The board exists in the caller's tenant.
   - A non-null manager is a user in the same tenant with `user_type = 'internal'` and
     `is_inactive = false`. This matches what the settings picker offers.

Decisions:

- **Removal uses `update`, not `delete`.** Saving "None" already deletes the row through
  `setEscalationManager`. By default `sla_policy:delete` is Admin only, so using it would
  let a Project Manager set a manager but not clear one.
- **Denials return `slaPermissionError('view' | 'update')`** from `slaActionErrors.ts`. It
  is already translated and the component already displays it.
- **An ineligible manager returns the existing "user not found" error.** That adds no locale
  keys and does not reveal whether an ID belongs to a client, inactive or foreign user.
- **Denial comes before the board lookup,** so the response cannot confirm a board ID.

## 3. Implementation steps

1. **`packages/sla/src/actions/escalationManagerActions.ts`**
   - Add two unexported helpers: `escalationPermissionDenied(user, action, trx)`, returning
     an error or `null`, and `assertEligibleManager(scopedDb, userId)`.
   - Call the permission helper first in all seven actions.
   - Use `assertEligibleManager` in both setters.
   - In `setBoardEscalationManagers`, validate the board and all supplied managers before
     the first write.
2. **`packages/sla/src/services/escalationService.ts`** (`getEscalationManagerInternal`) and
   **`packages/sla/src/services/slaNotificationService.ts`** (escalation manager query)
   - Only return managers whose joined user has `user_type = 'internal'`. Without this, a
     client user saved before the fix keeps receiving ticket details.
   - Escalation then follows its existing "no manager configured" path.
   - Do not filter on inactive here; that would change delivery for existing setups.
3. **`server/src/test/unit/product/support/permissionCoveragePinned.ts`**
   - Delete the seven `escalationManagerActions.ts` entries (lines 255-261). The coverage
     contract fails if an action gains a check and stays pinned.
4. **Tests** from section 6. Write the denial tests first and record them failing on the
   unfixed code.

No migration, permission-catalog, type or locale change is needed.

## 4. Non-goals

- Other unguarded SLA actions, such as those in `slaPauseConfigActions.ts`, which are pinned
  in the same coverage file. They need their own card.
- Eligibility of `boards.manager_user_id`, which `slaNotificationService` also notifies.
- The co-managed reader in `packages/co-managed/src/slaNotification.ts:70`. It has its own
  recipient authorization, which this plan did not trace.
- Deleting existing ineligible rows, or cleaning up ticket resources they already created.
- Hiding or disabling the settings controls for read-only users.
- Any change to `withAuth` or the default role grants.

## 5. Risks and compatibility

| Risk | Handling |
| --- | --- |
| Technician and Manager have `read` but not `update` by default. They can open the tab, but saving now fails. | Intended. They see the translated permission message. Mention it in the release note. |
| Dispatcher and Finance have neither permission by default, so the tab shows an error. | Intended, and the same as the SLA policy actions. |
| Custom roles that relied on the gap lose access. | An admin grants `sla_policy:read` or `sla_policy:update`. |
| AlgaDesk and co-managed products have no `sla_policy` grants. | `/msp/settings/sla` is already `not_found` for both in `productSurfaceRegistry.ts`. |
| A board with a client user as manager stops notifying anyone at that level. | Intended. Before release, count affected rows with the query below. |
| Mocked query builders in `escalationService.test.ts` may not support the added filter. | Update those builders without weakening their assertions. |

```sql
SELECT em.tenant, count(*)
FROM escalation_managers em
JOIN users u ON u.tenant = em.tenant AND u.user_id = em.manager_user_id
WHERE u.user_type <> 'internal'
GROUP BY em.tenant;
```

Rollback is a code revert; no stored data changes shape.

## 6. Tests

### Unit: `packages/sla/src/actions/__tests__/escalationManagerActions.authorization.test.ts`

Mock `withAuth`, `hasPermission` and the database.

- For each of the seven actions, a denied caller gets a permission error and no table is queried.
- Each action requests the exact resource and action from section 1, and passes the transaction.
- A client user and a service user are denied even when `hasPermission` is forced to `true`.
- An allowed internal caller reaches the query (positive control).

### Integration: `server/src/test/integration/sla/escalationManagerActions.authorization.integration.test.ts`

Use real PostgreSQL and the **real** `hasPermission`, with seeded roles and permissions. Stub
only the session in `withAuth`. Every denial also asserts that `escalation_managers` is unchanged.

| Case | Expected |
| --- | --- |
| Internal user with `sla_policy:update` sets, changes and clears a manager | saved, updated, deleted |
| Same user calls the bulk setter and delete-by-ID | succeeds |
| **Client-portal user** calls all seven actions | permission error, no data returned, no change |
| Client-portal user names themselves as manager | permission error, no row |
| Client-portal user whose role and permission rows are wrongly marked `client: true` | still denied |
| **Technician with `read` only** calls the four getters | succeeds |
| Technician with `read` only calls the three writers | permission error, no change |
| Internal user with no `sla_policy` permission calls a getter | permission error |
| Authorized user, **board ID from another tenant** | board not found; neither tenant changes |
| Authorized user, **manager ID from another tenant** | user not found; no row |
| Authorized user, **config ID from another tenant** passed to delete | config not found; the other tenant's row remains |
| Authorized user, client or inactive user as manager | user not found; no row |
| Bulk set with valid `level_1` and client user as `level_2` | error, and `level_1` is **not** saved |

### Service regression: extend the existing SLA integration suites

- `escalationService.integration.test.ts`: insert a client-user manager row directly, then
  escalate. The ticket escalates, with no resource, in-app notice or email for that user.
  An internal manager still gets all three.
- `slaNotificationService.integration.test.ts`: the same row is left out of threshold
  recipients, and an internal manager is still included.

### Commands

```sh
(cd packages/sla && npx vitest run)
(cd server && npx vitest run src/test/unit/product/permissionCoverage.contract.test.ts --coverage.enabled=false)
(cd server && npx vitest run src/test/integration/sla --coverage.enabled=false)
```

Run the integration suites explicitly. `scripts/run-tier1-integration.mjs` does not name the
SLA suites, so a green tier 1 run alone does not show that they ran.

**Done when** all of the above pass, the denial, ineligible-manager and partial-save tests are
shown failing on the unfixed code, and the seven pins are gone.
