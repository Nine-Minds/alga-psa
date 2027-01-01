# Design — assignRoleToUser authz (6961d527)

## Problem
`packages/users/src/lib/roleActions.ts`
- `getRoles` (l.71-79) is `withAuth` only: any authenticated caller, including a client
  portal user, enumerates every tenant role (msp + client).
- `assignRoleToUser` (l.82+) accepts `user:update` OR, for any `role.client && !role.msp`
  role, `client:update`. Portal User/Finance roles carry `client:update` by default
  (catalog.cjs), so a portal user can assign themselves or another portal user a
  privileged client role (client admin / billing). No check that the caller may assign
  to that particular user, and no check that the role is within the caller's own reach.

## Change
1. `getRoles`: require `user:read` for MSP users; for portal admins (`client:update`)
   return only client roles (`client = true AND msp = false`). Never return MSP roles to
   a caller without `user:read`. Keep the `managed_by IS NULL` filter (LEVERAGE note).
2. `assignRoleToUser`: keep `user:update` as the MSP-role path. For the client-role path
   require ALL of:
   - `client:update` on the caller,
   - target `user.user_type` is a client type (`getRoleAssignmentViolation` already
     enforces the role/user pairing — keep it),
   - **no privilege elevation**: compute the caller's own effective permission set for
     this tenant and refuse when the target role grants any permission the caller lacks;
     refuse when the target user is `is_client_admin` and the caller is not.
   Return `permissionError(...,'msp/settings:errors.roles.changePermission')` on refusal.
3. Mirror the same fix in `@alga-psa/auth/actions/policyActions` (the deliberate temporary
   duplicate — the parity is required until the cycle is broken).

## Tests
- portal user with `client:update` cannot assign a client-admin role to self or others;
  can assign a role whose permissions are a subset of their own.
- caller without `user:update` cannot assign MSP roles.
- `getRoles` for a portal admin returns client roles only; for `user:read` returns all.

## Non-goals
Do not change the role catalog defaults; do not alter seat-technician/last-admin guards.
