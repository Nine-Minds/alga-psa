# Plan: mobile account deletion must respect the last-admin floor

Card `7bbad411` · PSA ticket alga-2026-0003760 · source: security review of PR #4319 (finding f3).
Plan only. Line numbers are from `0e32eb5133`. Findings come from reading code; nothing was run.

## 1. Defect and affected paths

**Confirmed.** `POST /api/v1/mobile/account/delete`
(`server/src/app/api/v1/mobile/account/delete/route.ts`) soft-deletes the caller without the
last-admin check:

- l.28-29: tenant and user come from the API key. The target is always the caller, so there is
  no cross-user or cross-tenant problem.
- l.48-53: counts *other active internal users*, whatever their role, outside the transaction.
- l.56-66: sets `users.is_inactive = true` and disables the user's API keys. It never calls
  `assertUserRoleFloor`.
- l.103: starts tenant deletion only if that count is 0 and billing is `apple_iap`.

| Caller | Today | Problem |
| --- | --- | --- |
| Only admin, other internal users remain | 200, deactivated | **The reported defect**: no active MSP Admin left |
| Two admins delete at the same time | Both 200 | Same result; nothing serializes them |
| Only internal user, not Apple-billed | 200, deactivated | Tenant stays live with nobody able to administer it |
| Only internal user, Apple-billed, Temporal unavailable | 200, `tenantDeleted: false` | User is gone, tenant is not, and the user cannot retry |
| Client-portal or non-admin user, Apple-billed, no *other* active internal user | Starts tenant deletion | The branch never checks who is asking |

The last row needs an unusual state (for example, the admin was already deactivated). API-key
auth accepts client users (`apiMiddleware.ts` l.263-307), so the route itself does not prevent it.

**Other deactivation writers**

- Already guarded: `userActions.ts` l.1109 and l.1399; `UserService.ts` l.583 and l.1409.
- Cannot remove an MSP Admin by design: client-portal, service-principal and co-managed seat paths.
- Intentionally whole-tenant: `deactivateAllTenantUsers` in the deletion workflow.
- **Same gap, not in this card:** SCIM `applyLifecycle` (`ee/server/src/lib/scim/service.ts`
  l.450) and `resolveScimIdentity` (`ee/server/src/lib/scim/adminActions.ts` l.464). See section 4.

## 2. Authorization mechanism

Reuse `assertUserRoleFloor` (`packages/db/src/lib/userRoleFloor.ts`); add no new rule. It takes a
per-tenant advisory lock, identifies the admin role by `system_role_key = 'msp_admin'`, and counts
other active internal holders. The write must be in the same transaction.

The route makes one decision, inside the transaction, before any write:

1. **Floor passes:** deactivate the caller. Never start tenant deletion.
2. **Floor rejects, and the tenant is `apple_iap` with no other active internal user:** this is
   whole-tenant deletion, the only exception to the floor.
3. **Floor rejects otherwise:** throw `ConflictError` (409). Nothing changes.

Because a `last_msp_admin` rejection means the caller is an active MSP Admin, case 2 also
restricts tenant deletion to that admin. The user count no longer authorizes anything by itself.

For case 2, write the deactivation, then start the workflow as the last step before commit. If it
is unavailable, throw a 503 so the transaction rolls back and the user can retry. If the commit
fails after the workflow starts, deletion still proceeds, and its own step deactivates all users.
The reverse order could strand a live tenant with no users.

## 3. Implementation steps

1. **Regression tests first** (section 6). Confirm the sole-admin test fails on current code.
2. **`server/src/app/api/v1/mobile/account/delete/route.ts`**
   - Import `assertUserRoleFloor` and `isUserRoleFloorRejected` from `@alga-psa/db`, and
     `ConflictError` from the API middleware.
   - Move the headcount into the transaction, after the floor call has taken the lock.
   - Apply the three-way decision above. Use `details: { reason: 'last_msp_admin' }` on the 409
     and a stable code, `TENANT_DELETION_UNAVAILABLE`, on the 503.
   - Keep webhook cleanup, Apple token revocation and identity removal after commit, so a
     refused request has no side effects. Remove the old post-commit workflow branch.
   - Update the header comment, which says "Always soft-delete the calling user".
3. **`ee/mobile/src/screens/AccountDeletionScreen.tsx`** and
   **`ee/mobile/src/i18n/locales/en/settings.json`**: on status 409, show "You are the only
   administrator. Make another user an administrator, then try again." Other failures keep the
   current message.
4. Run the tests in section 6, plus server and mobile typechecks.

No migration, new endpoint, permission or shared-helper change is needed.

## 4. Non-goals

- **SCIM.** Refusing a directory deprovision affects identity-provider retries and offboarding,
  so it needs its own decision. Recommend a separate card for the two paths in section 1.
- Changing the floor's rules, or auditing role-removal and user-deletion paths.
- Redesigning the tenant-deletion workflow, its duplicate-start handling or Apple notifications.
- Repairing tenants that already have no active admin.
- Replacing the generated placeholder OpenAPI entry for this route.

## 5. Risks and compatibility

- **Decision for the captain: only user on a non-Apple tenant.** Today this returns 200; the plan
  returns 409. Allowing it leaves a live, possibly still billed, tenant with no admin. Refusing
  it means that user cannot finish deletion in the app, which may matter for App Store guideline
  5.1.1(v), cited in the route. Recommended: refuse, and have product confirm the App Store
  position and the wording. "Make another user an administrator" does not help someone who is
  alone; they need a cancel-workspace or support route.
- **Older mobile builds** show the generic "Unable to delete your account" on 409. They stay
  signed in and nothing is lost.
- **Temporal outage:** Apple sole-user deletion changes from a misleading 200 to a retryable 503.
- **Transaction held during the Temporal call.** This affects only a tenant's sole-user deletion.
- **New user added during tenant deletion.** User creation does not take the floor lock, so a
  small race remains, as today.
- **Tenants without a keyed admin role:** the floor does not apply, so the caller is deactivated
  and tenant deletion does not start. The migration and tenant seeds set the key, so this should
  be rare. The same applies when the last active user is not an admin.

## 6. Tests

**Unit: extend `server/src/test/unit/mobileAccountDeleteRoute.test.ts`.** The fake database must
support the floor's queries, or mock only `assertUserRoleFloor` and leave its logic to the
integration suite. Make the fake transaction discard writes on throw.

| Case | Expected |
| --- | --- |
| Floor rejects, other internal users exist | 409; no user, key, webhook, Apple or workflow side effects |
| Floor rejects, non-Apple tenant, no other users | 409; no side effects (replaces the current Stripe 200 test) |
| Floor rejects, Apple tenant, no other users | 200; workflow started once |
| Same, workflow unavailable | 503; writes rolled back; no post-commit cleanup (replaces the current 200 test) |
| **Control:** floor passes, other users exist | 200; caller and keys deactivated; no workflow |
| **Control:** floor passes, Apple tenant, no other users | 200; no workflow |
| **Control:** floor call | Uses the transaction, caller's tenant and `deactivate_user`, before any write |
| **Control:** no or invalid key; missing tenant row | Existing results unchanged |

**Integration: new `server/src/test/integration/mobileAccountDeleteRoleFloor.integration.test.ts`.**
Use real Postgres and the real floor, following `updateUserActiveState.integration.test.ts`. Mock
only authentication, Apple calls and the workflow client.

1. Sole admin plus a technician: 409; user and API key still active. **Must fail before the fix.**
2. Second user holds a custom role named "Admin" without the system key: 409.
3. Second admin is inactive: 409.
4. Another tenant has an active admin: 409, proving tenant isolation.
5. Two admins delete concurrently on separate connections: one 200, one 409, one active admin left.
6. **Control:** two active admins, one deletes: 200; the other is untouched.
7. **Control:** a technician deletes while an admin remains: 200.
8. Apple sole admin: workflow available gives 200 and an inactive user; unavailable gives 503
   with the user and key still active.
9. **Control:** a client user on an Apple tenant with no active internal users: 200; no workflow.

**Mobile: extend `ee/mobile/src/screens/AccountDeletionScreen.test.tsx`.** A 409 shows the
administrator message, does not log out and re-enables the button. **Control:** a 500 still shows
the generic message.

```sh
(cd server && npx vitest run src/test/unit/mobileAccountDeleteRoute.test.ts --coverage.enabled=false)
(cd server && npx vitest run src/test/integration/mobileAccountDeleteRoleFloor.integration.test.ts --coverage.enabled=false)
(cd ee/mobile && npx vitest run src/screens/AccountDeletionScreen.test.tsx)
```
