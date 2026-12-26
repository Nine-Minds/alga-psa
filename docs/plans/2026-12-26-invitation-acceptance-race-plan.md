# Invitation acceptance race: plan

- Ticket: alga-2026-0003791 (PR #4327, security review finding f2)
- Code read at: `0e32eb5133` (`origin/main` on 2026-12-26)
- Status: plan only, no product code changed
- Public copy: notes on work outside this change have been removed

## 1. Is the defect real?

Yes. `completeUserInvitationSetup` (`packages/users/src/actions/user-actions/userInvitationActions.ts`) works in two parts:

1. `verifyToken` (line 354) reads the invitation in its own transaction, which then ends.
2. A second transaction (line 403) creates the account from that old copy: role at 416, email and names at 439-452.

For an ordinary PSA tenant, the final step (458-471) checks only `token` and `used_at`. It never compares the role or the expiry with the current row.

A resend updates `role_id` on the same row and keeps the token (`UserInvitationService.ts:97-116`). So a downgrade that commits between the two parts is ignored.

I ran a throwaway test on real Postgres, since deleted. It held the seat lock, started acceptance of an Admin invitation, waited until acceptance blocked, changed the row, then committed:

| Change committed during the wait | Result on current main |
| --- | --- |
| Resend with role Technician (real service method) | **Account created as Admin**; the consumed row says Technician |
| Invitation expired by an update | **Account created as Admin** |
| Expiry time passed during the wait | **Account created as Admin** |
| Invitation revoked (`used_at` set) | Refused, rolled back |
| Invitation deleted | Refused, rolled back |

Revocation and deletion are already safe. Downgrade and expiry are not.

Two related gaps, found by reading the code and not reproduced:

- **The administrator is not told when acceptance wins.** `sendUserInvitation` checks for an existing user at line 133, before it waits for the seat lock at 195. If acceptance commits during that wait, the send creates a new invitation for an existing user and reports success. The administrator believes the downgrade worked, but the account is Admin.
- **A resend can write to a revoked row.** The resend reads the row without a lock and updates it by `invitation_id` alone (102-109). A revoke in between leaves a dead link reported as sent.

## 2. Lock order

The review suggested taking the seat lock first. **That would deadlock.** `UserService.create` and `update` take the role-floor lock and then the seat lock (`UserService.ts:347-353`, `510-519`), and `createFromInvitation` uses the same path. If acceptance took the seat lock first, it would hold it while waiting for the role-floor lock.

Locking the invitation before the co-managed rows is also wrong. Admission and provisioning lock the sponsor rows first and the invitation last (`co-managed-admission.ts:23-47, 96`; `provisioningInvitation.ts:127-134`).

Acceptance will use this order, which matches the existing one:

1. Role-floor lock: `lockClientPortalMutations`
2. Seat lock: `lockTenantSeatState`
3. Co-managed rows: `lockCoManagedSeatScope` (returns null for a PSA tenant)
4. Invitation row: `FOR UPDATE`
5. Role row: `FOR SHARE`, the order `retainInvitation` already uses
6. User, user roles and preferences

`createFromInvitation` takes 1 to 3 again, which does nothing within the same transaction.

| Other path | Locks it takes | Conflict with the new order |
| --- | --- | --- |
| Send or resend | 2, 3, 4 | None |
| Revoke | 4 only | None. It waits, then finds the row used and returns "not found or already used" |
| Send-failure cleanup, expired-row cleanup | 4 only | None |
| User create or update | 1, 2, then user rows | None |
| User delete (removes invitations that user sent) | 1, then rows including 4 | None |
| Co-managed initial administrator resend | 3, 4, 5 | None |
| Seat technician invite, accept, convert | 2, sponsor rows, 4 | None. They never take 1 |

## 3. The new transaction

`verifyToken` stays as an unlocked first look. It supplies only the tenant and the choice between the ordinary and seat technician paths. Then, in one transaction:

1. Check the co-managed capability, as today, before taking any lock.
2. Take locks 1 to 3.
3. Lock the invitation by tenant and token, where `used_at` is null and `expires_at > clock_timestamp()`. No row means `INVALID_OR_EXPIRED_TOKEN`.
4. Refuse the row if its metadata marks a seat technician invitation.
5. Lock and check the role named by that row: it exists, `msp` is true, and `managed_by` is null. Otherwise return `INVALID_ROLE`.
6. Refuse if an internal user already has the row's email.
7. Create the account with email, names and role taken only from the locked row.
8. Mark that row used by `invitation_id` where `used_at` is null. Anything other than one updated row rolls everything back.

Use `clock_timestamp()`, not `now()`. `now()` is fixed when the transaction starts, so an invitation that expires during a lock wait would still pass. Keep it in the `SELECT` only, because Citus restricts volatile functions in updates. `co-managed-admission.ts:97` already does this.

The success response takes `username` from the locked row.

## 4. Sibling paths

| Path | Finding | Action |
| --- | --- | --- |
| Co-managed customer tenant, same action | Not exploitable. Admission locks the row and `createFromInvitation:318` rejects a changed role, but with a generic error | Gets the new flow. Keep the existing check as a backstop |
| Seat technician (`acceptCoManagedSeatInvitation`) | It re-reads under lock and always assigns the fixed seat role | No change here |
| API routes | The v1 invitation routes are for portal invitations. None accepts a team invitation | None |
| Onboarding wizard | Reaches this flow only through the shared team invitation action | None |

## 5. Files

- `packages/users/src/services/UserInvitationService.ts`: add a helper that locks a usable invitation. In resend, read the pending row with `FOR UPDATE` and update only where `used_at` is null.
- `packages/users/src/actions/user-actions/userInvitationActions.ts`: the transaction in section 3. In `sendUserInvitation`, check again for an existing user after taking the seat lock and return `EMAIL_ALREADY_EXISTS`.
- `server/src/test/integration/userInvitationAcceptanceRace.db.test.ts`: new.
- `packages/users/src/actions/user-actions/seatInvitationSetup.test.ts`: update mocks for the ordinary path.
- `server/src/test/unit/product/support/permissionCoveragePinned.ts`: update line 349 if the tables the action touches change.

`UserService.createFromInvitation` keeps its signature.

## 6. Compatibility

- No migration, no new error code, no UI text change. Links already sent keep working.
- If the role changes after the invitee opens the page, setup succeeds with the current role. The page may have shown the old one.
- During a rolling deployment, old servers keep the defect until replaced. Old and new code use the same lock keys, and old code already takes role-floor before seat, so mixing versions adds no deadlock.
- Password hashing already runs while the seat lock is held. This plan does not change that.

## 7. Tests

Write these first, on real Postgres, calling the real `completeUserInvitationSetup`. No test hooks in product code. A separate connection holds the seat lock. The test waits until `pg_stat_activity` shows acceptance blocked, which proves the first read has finished, then makes the change and commits. `internalUserSeatLock.integration.test.ts` uses the same method.

| # | Test | On current main |
| --- | --- | --- |
| 1 | Resend downgrades Admin to Technician while acceptance waits: the user has Technician only | Fails (observed) |
| 2 | Invitation is expired while acceptance waits: refused, no user | Fails (observed) |
| 3 | Expiry time passes during the wait: refused, no user | Fails (observed) |
| 4 | Names changed by the resend: the account has the new names | Expected to fail |
| 5 | Acceptance wins, then the waiting send runs: `EMAIL_ALREADY_EXISTS`, no new invitation | Expected to fail |
| 6 | Resend waits on a revoke: the revoked row is unchanged | Expected to fail |
| 7 | Revoke or delete while acceptance waits: refused, no user | Passes; guard |
| 8 | New role is deleted, `managed_by` or not an MSP role: refused, invitation still unused | Guard |
| 9 | Same token submitted twice at once: one user, one success | Guard |
| 10 | Acceptance and `UserService.create` overlap: both finish, no `40P01` deadlock error | Guard for the lock order |
| 11 | Co-managed customer: downgrade while waiting gives the current role | Expected to fail (refused today) |

For test 5, hold a lock that blocks the `user_roles` insert, so acceptance pauses while holding the seat and invitation locks.

Tests check database rows as well as return values. Also run the existing seat lock, seat acceptance, co-managed provisioning and `packages/users` suites. Citus is not available in this workspace, so Citus behaviour rests on matching existing query patterns.

## 8. Open decisions

1. **Role changed during acceptance.** Recommend succeeding with the current role. The alternative is to refuse and ask the invitee to reload.
2. **The two resend fixes.** Recommend including them. Without the first, an administrator can be told a downgrade worked when it did not.
