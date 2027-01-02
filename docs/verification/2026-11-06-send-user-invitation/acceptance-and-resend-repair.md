# Invitation acceptance and normalized resend

For the later acceptance attribution and migration rollback changes, see
[Invitation grant attribution and legacy writer compatibility](grant-attribution-and-writer-compatibility.md).

The December 20, 2026 checks cover application revision
`da889dd6c4ccf6cc50534f56018fb597c661e531` in PR #4224. The
[November verification](README.md) records separate browser, HTTP, and GreenMail
runs on earlier revisions. This run used Vitest, isolated database containers,
and controlled delivery. The application server was left untouched.

## Review the acceptance transaction first

[PR #4047](https://github.com/Nine-Minds/alga-psa/pull/4047), merged as
`af4addb85364`, routed team setup through the co-managed seat guard. The
send-time authorization change in `65976be0ad) added user create and update
checks and the MSP permission-subset check. On baseline `5e51771657`,
`userInvitationActions.ts:398–438` still checked only role existence before
calling the system-authorized creation path.
`UserService.ts:334–338` skipped the direct creation role-grant check when an
invitation token was present. The permission catalog grants PSA Project
Managers `user:invite` and reserves the default MSP `user:create` and
`user:update` grants for Admin.

In [UserService.authorizeInvitation](../../../packages/users/src/services/UserService.ts#L279),
the transaction rechecks the unconsumed, unexpired token, normalized address,
and persisted MSP role after seat admission and before any user or role insert.
Ordinary completion resolves `metadata.created_by` to an active MSP
principal in the invitation tenant. The inviter must currently hold
`user:invite`, `user:create`, `user:update`, and every MSP permission in the
requested role. Missing, inactive, cross-tenant, or underprivileged issuers
fail closed. Revoking an inviter’s permissions or expanding a role beyond
their permissions also blocks outstanding invitations. Token verification can
still display an unexpired invitation before completion denies account creation.

The [provisioning worker](../../../ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts#L70)
sets the initial administrator marker and uses the invitation ID reserved by
the sponsor operation. [Seat admission](../../../packages/licensing/src/lib/co-managed-admission.ts#L86)
already validates the pending relationship, the operation’s reserved invitation
ID, token, entitlement, and allocation. Its initial-administrator decision supplies the trusted path
for account creation. The ordinary send action writes the authenticated
creator ID, and the privileged provisioning decision never comes from the
request payload.

## Review resend and delivery rollback

The original table stores the display address. The normalization migration
backfills `email_normalized` with the trimmed, lowercase address and leaves
the display value intact. On baseline `5e51771657`,
`userInvitationActions.ts:206` and `UserInvitationService.ts:85` compared the
normalized input with the display address. The seat-count exclusion compared
against that display column too.

The [seat-count exclusion](../../../packages/users/src/lib/internalUserLicenseGuard.ts#L30)
and [supersession write](../../../packages/users/src/services/UserInvitationService.ts#L83)
now use the tenant-scoped normalized key. One transaction, under the seat
lock, revokes all older active matches and creates the replacement with a fresh
token and the current inviter. Revoked rows remain visible in history. A failed
delivery deletes its unused replacement and releases the seat. Older grants
stay revoked, so retrying delivery requires a new send. Cleanup matches the
exact replacement ID and token so it cannot remove a later grant or an
already-consumed invitation.

## PostgreSQL evidence

The [regression suite](../../../server/migrations/__tests__/userInvitationEmailNormalizedMigration.integration.test.ts)
applies the original and normalization migrations. It uses real PostgreSQL
queries, permission resolution, seat admission, invitation actions, user and
role writes, and the credential-authentication function. The fixture supplies
the authenticated sender, database connection, rate limiter, and email
transport through test adapters.

| Fixture | Baseline observation | Repaired observation |
| --- | --- | --- |
| Unexpired legacy Admin grant issued by an invite-only Project Manager | Completion succeeded, the account and Admin assignment were persisted, credentials authenticated, and the invitation was consumed. | Completion returned `PERMISSION_DENIED_INVITE`. No user or new role assignment appeared, credentials failed, and the invitation stayed unconsumed. |
| Expanded target role, missing or cross-tenant inviter, inactive inviter, or revoked update grant | Completion created accounts for these invitations. | Completion denied each grant. An initial-administrator marker in an ordinary tenant also failed closed. |
| Authorized legacy Reader invitation | The original path did not trim the legacy display address for signup. | The normalized address authenticated, exactly Reader was assigned, and the token was consumed. |
| Migrated mixed-case invitation resent with Reader | One resend left two active rows and two persisted grants for the normalized key. | The display address survived migration. The key matched exactly one active replacement, the superseded token failed setup, and the new account authenticated with exactly Reader. The other tenant’s row and token stayed active. |
| Delivery rejected with one seat left and duplicate legacy reservations | The case-sensitive exclusion reported `LICENSE_LIMIT_REACHED` before calling delivery. | Delivery was attempted once. Both legacy rows were revoked, the undelivered replacement row was deleted, all three tokens failed verification, and the pending seat count and invitee account count were zero. |
| Trusted co-managed initial administrator | Covered by the existing provisioning and shared-work suites. | The real provisioning worker created the reserved invitation without an ordinary creator ID. Team setup consumed it and assigned exactly its persisted role. |

### Replay

Run from the repository root with an isolated PostgreSQL instance. The run used
the `pgvector` image from [docker-compose.images.yaml](../../../docker-compose.images.yaml) in a disposable container bound to a loopback port.
Use the disposable instance for the named workspace databases in these
commands. The canonical, previously normalized, and partially applied
migration checks are in the same PostgreSQL suite.

```bash
export DB_HOST=127.0.0.1 DB_PORT=<disposable-postgres-port>
export TEST_DB_NAME=invitation_repair_workspace
(cd server && npx vitest run --config vitest.workspace-db.config.ts \
  userInvitationEmailNormalizedMigration.integration.test.ts)
export CO_MANAGED_TEST_DB_PORT="$DB_PORT"
(cd ee/temporal-workflows && npx vitest run --config vitest.co-managed-shared-work.config.ts)
(cd ee/temporal-workflows && npx vitest run --config vitest.co-managed.config.ts)
```

For the baseline, copy the PostgreSQL regression test file into a disposable
checkout of `5e517716574fd1c1db1c37ea8504a9abb823ba4c` and run the same
migration-suite command there. Keep the baseline production files in place.

For the Citus compatibility check, use a disposable coordinator and worker
on the same network. The run used `citusdata/citus:13.0.1` for each.
Set `TEST_CITUS_DATABASE_URL` and `TEST_CITUS_WORKER_DATABASE_URL` to their
loopback administration connections and `TEST_CITUS_WORKER_HOST` to the
worker’s name on the shared network. Run the same workspace DB command with
`userInvitationEmailNormalizedCitusMigration.integration.test.ts` as the
filter.

### Focused suites and builds

```bash
npm -w @alga-psa/users test -- userInvitationAuthorization.test.ts userActions.test.ts \
  roleActions.permission.test.ts UserService.roleGrantAuthorization.test.ts \
  UserInvitationService.test.ts internalUserLicenseGuard.test.ts
npm -w @alga-psa/authorization test -- roleGrantAuthorization.test.ts permissionSubset.test.ts
npm -w @alga-psa/licensing test -- co-managed-admission.test.ts
npm -w @alga-psa/auth test -- auth.tenantScoping.test.ts signInUserResolution.test.ts
npm -w @alga-psa/users test -- internalUserSeatAdmission.paths.test.ts
for pkg in users authorization auth; do npm -w "@alga-psa/$pkg" run build; done
for pkg in users authorization auth licensing; do npm -w "@alga-psa/$pkg" run typecheck; done
NX_DAEMON=false npx nx build-deps server
NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck
git diff --check
```

- PostgreSQL passed 13/13 on the repair. The same fixtures on the baseline
  had 3 passes and 10 failures, including both review regressions. Citus
  migration compatibility passed 1/1.
- Co-managed shared work passed 15/15, and co-managed provisioning passed 24/24.
- The focused users suites passed 42/42, authorization 5/5, licensing 17/17,
  and auth 30/30.
- The additional seat-admission wiring suite had 7 passes and 9 failures on
  both revisions. Its model stub omits `getUserRolesWithPermissions`, which
  the pre-existing direct user role-grant check calls.
- The users, authorization, and auth package builds passed. The workspace
  dependency build passed all 64 targets, with 41 read from cache. Licensing
  has a no-op Nx build. Its standalone `tsup` script exited 1 because it has
  no input entry point. All four package typechecks passed.

- The server typecheck completed at 16 GiB and exited 2. All 26 diagnostics
  matched the baseline by file, location, TypeScript code, and message. The
  nine files are in billing reports, document editors, the mobile ticket
  editor, shared editor components, and email HTML sanitization. The
  earlier repair run at 8 GiB hit V8 heap exhaustion before diagnostics and
  exited 134. The baseline 8 GiB run completed with diagnostics and exited 1.
- `git diff --check` passed. The existing local `package-lock.json` edit
  remained outside the repair.

### Cleanup

The PostgreSQL and Citus suites dropped their per-suite databases. The scratch
PostgreSQL container and both Citus containers and their network were removed,
including the workspace databases and migration templates. The baseline
checkout was removed. No shared database fixtures, licensing changes, mail,
or sessions were created by this run.
