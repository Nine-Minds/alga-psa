# Invitation grant attribution and legacy writer compatibility

Review the [acceptance check](../../../packages/users/src/services/UserService.ts#L279)
and the [database insert trigger](../../../server/migrations/utils/userInvitationEmailCompatibility.cjs#L3)
first. This offline run compares baseline `530d1961d80634bd2b2a05d42adf2fa5f2a84967`
with implementation `ef790258efc358419d7f1cfc186bbdff1d1a635f` in
[PR #4224](https://github.com/Nine-Minds/alga-psa/pull/4224).
The [earlier acceptance and resend results](acceptance-and-resend-repair.md)
apply to the earlier revision.

## Role UUID canonicalization follow-up

At `6d8dd44d51bcdfaac18a0ced5bfd49f8a90f92cb`, an authorized sender could
deliver a replacement by passing an uppercase role UUID. PostgreSQL stored the
role column in its canonical lowercase form, while the grant JSON retained the
uppercase spelling. The regression confirmed that strict grant matching returned
`PERMISSION_DENIED_INVITE` at completion after delivery succeeded.

[The send action](../../../packages/users/src/actions/user-actions/userInvitationActions.ts#L127)
now uses the role UUID returned by the tenant-scoped role lookup for both the
permission-subset check and issuance. The PostgreSQL regression sends the
replacement with an uppercase UUID, verifies that both stored role fields match,
and requires acceptance to assign exactly Reader. Strict acceptance matching
still denies a changed role. If an outstanding invitation already has mismatched
role fields, an authorized sender can issue a fresh replacement.

The follow-up implementation is `14a4a3107621bddcb9b2c9cba1731ba32ac4992c`.
To reproduce the failure, copy only
`server/migrations/__tests__/userInvitationEmailNormalizedMigration.integration.test.ts`
from that revision to a disposable checkout of `6d8dd44d51` and use the
PostgreSQL environment below.

```bash
(cd server && npx vitest run --config vitest.workspace-db.config.ts \
  userInvitationEmailNormalizedMigration.integration.test.ts -t 'uppercase role UUID')
```

The same filter failed on the baseline and passed on the follow-up, with 15
tests filtered out in each run. The full focused rerun used the commands below.

| Check | Follow-up result |
| --- | --- |
| PostgreSQL and Citus | PostgreSQL 16/16. Citus 13.0.1 and 12.1.6 each 4/4. |
| Users, authorization, licensing and auth | 42/42, 5/5, 17/17 and 30/30. |
| Co-managed shared work and provisioning | 15/15 and 24/24. |
| Package builds, package typechecks and server dependency build | Passed. Nx ran 64 targets with 41 from cache. |
| Server typecheck and older seat-wiring suite | Same 26 TypeScript diagnostics and nine failing seat-wiring cases as the previously established baseline. The other seven seat-wiring cases passed. |

The full focused rerun passed 157 tests without skips. The targeted replay was
separate. Only disposable database containers were used, with controlled mail
delivery and no application server. The disposable containers and network
were removed after verification.

## Ordinary invitation acceptance

The resend in [the original merged service](https://github.com/Nine-Minds/alga-psa/blob/af4addb85364903aed93ef144bf2bbec23be1113/packages/users/src/services/UserInvitationService.ts#L82-L123)
reused the pending token while updating the name, role and expiration.
The row kept its original creator metadata. The
[baseline acceptance check](https://github.com/Nine-Minds/alga-psa/blob/530d1961d80634bd2b2a05d42adf2fa5f2a84967/packages/users/src/services/UserService.ts#L300-L314)
checked that original creator’s current authority.

[Issuance](../../../packages/users/src/services/UserInvitationService.ts#L85)
now writes the authenticated sender and exact role together in `metadata.role_grant`
when it inserts the replacement. Acceptance requires that role to match the
persisted MSP role. Under the seat lock it still checks the active tenant-local
sender, current `user:invite`, `user:create`, `user:update` and the shared MSP
permission-subset rule before writing a user or assignment. Outstanding ordinary
invitations without this attribution fail at completion even when the link
still verifies. An authorized sender can send a new invitation with the
intended role. This supersedes the earlier token and keeps the existing
delivery-failure seat cleanup.

The [PostgreSQL regression](../../../server/migrations/__tests__/userInvitationEmailNormalizedMigration.integration.test.ts#L261)
seeds the original schema with a Reader invitation created by an Admin and
applies the historical in-place resend fields for the invite-only sender.
At baseline, completion consumed the unchanged token, created one account
and one Admin assignment, and the new credentials authenticated. With the repair,
the original creator still holds Admin. Completion returns
`PERMISSION_DENIED_INVITE`, creates zero accounts and zero assignments, leaves the
token unconsumed, and credentials fail. The authorized replacement supersedes
that token and completes with exactly Reader. Separate cases exercise new
ordinary invitations, a changed persisted role, missing or cross-tenant
attribution, inviter deactivation, revoked permissions and an expanded target
role. Caller-supplied grant and provisioning fields are ignored. A persisted
bootstrap marker alone still requires ordinary authority.

Trusted co-managed initial administrator acceptance still comes from
[seat admission](../../../packages/licensing/src/lib/co-managed-admission.ts#L86),
which binds the reserved invitation to a pending sponsor operation. The
shared-work suite exercises the real provisioning worker, completes its
reserved invitation, and verifies the assigned administrator role.

## Email key migration and rollback

The [baseline migration](https://github.com/Nine-Minds/alga-psa/blob/530d1961d80634bd2b2a05d42adf2fa5f2a84967/server/migrations/20261103130000_add_normalized_email_to_user_invitations.cjs#L63-L79)
enforced `NOT NULL` and kept it on rollback. Both the [original ordinary writer](https://github.com/Nine-Minds/alga-psa/blob/af4addb85364903aed93ef144bf2bbec23be1113/packages/users/src/services/UserInvitationService.ts#L110-L123)
and [original provisioning writer](https://github.com/Nine-Minds/alga-psa/blob/af4addb85364903aed93ef144bf2bbec23be1113/ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts#L71-L82)
omitted the new column. PostgreSQL rejected the old insert with SQLSTATE
`23502` after the old rollback.

The card database read-only ledger query returned only
`20260722130000_create_user_invitations_table.cjs` for this table. Its live catalog
already had required `email_normalized`, the tenant/email key index and the
nullable `invited_user_id`. The production migration ledger was outside this check. The
[amended migration](../../../server/migrations/20261103130000_add_normalized_email_to_user_invitations.cjs#L9)
installs the insert fallback before backfill and enforcement. The
[follow-up migration](../../../server/migrations/20261103130100_preserve_legacy_user_invitation_writes.cjs)
installs the same fallback for ledgers that already ran normalization.
On Citus, trigger DDL uses a transaction-local setting and propagates to
the worker placements. The trigger fills an omitted key from the trimmed,
lowercase address and preserves explicitly supplied keys and the display address.
Both down handlers keep the bridge, required column and indexes in place and
propagate setup errors.

| Stage | Fresh PostgreSQL and Citus evidence |
| --- | --- |
| Before upgrade | The fixtures record the original columns, nullability, indexes and existing rows. The standard schema accepts both old writers before the column exists. The pre-existing normalized schema starts with the required key and tenant-scoped index. |
| Upgrade and mixed versions | Tenant-scoped normalized lookup returns the original rows, including rows issued before the migration. Both old writers succeed immediately after the original migration, before the corrective migration runs. Current writes with explicit keys also succeed. |
| Rollback | Both old writers succeed after both down handlers. Historical inputs include mixed case, spaces, a tab and a nonbreaking space. The same address in another tenant resolves to its own invitation. Original indexes and required columns remain in place. |
| Re-upgrade | Both writers’ rollback rows are still found by normalized lookups. The fixture also verifies the independent corrective migration against an already-required key. |
| Citus placements | Four remote shards per version retain `NOT NULL` and the tenant-scoped index. When the fixture keeps a null on one shard during backfill, the migration reports the failed constraint enforcement and leaves the coordinator catalog nullable. Retry after removing the test fault backfills the row and enforces the constraint on all four shards. |

## Deployment and rollback order

1. Apply the repaired migrations from this revision before deploying the web
   application or provisioning workers. If the original normalization migration
   is already recorded, apply its follow-up through the same migration runner.
   A reported shard failure requires a successful migration retry before rollout.
2. Route team invitation completion to repaired web instances. During the
   transition, pause completion if older instances still receive those requests.
   Older web and provisioning writers can insert during deployment. Ordinary
   invitations issued by older writers require a fresh send from the repaired
   web application before they can be completed there. Trusted initial
   administrator invitations can still complete through the existing sponsor operation.
3. For application rollback, leave the repaired database objects and migration
   history in place. If also rolling back these two migration entries, run the
   repaired down handlers. Do not roll back the original table creation.
   Use the repaired migration runner for later migration operations so it
   recognizes both filenames. Older writers remain usable. Keep ordinary
   completion paused if rolling back all repaired web instances.
4. Reapply the repaired migrations before redeploying the web application and
   workers. Reissue outstanding ordinary grants without attribution from an
   authorized sender.

## Offline replay

Use a disposable loopback PostgreSQL 16 instance with pgvector and a separate
Citus coordinator and worker on a private Docker network. Set the admin
credentials to the disposable instance values. Use an empty directory for
`SECRET_FS_BASE_PATH` so local application secrets never override the test
credentials. The two Citus runs used `citusdata/citus:13.0.1` (PostgreSQL 17.2)
and `citusdata/citus:12.1` (Citus 12.1.6 on PostgreSQL 16.6).

```bash
export SECRET_FS_BASE_PATH=<empty-test-secret-directory>
export DB_HOST=127.0.0.1 DB_PORT=<disposable-pg-port>
export DB_USER_ADMIN=postgres DB_USER_SERVER=app_user
export DB_PASSWORD_ADMIN=<disposable-admin-password> DB_PASSWORD_SERVER=<test-app-password>
export TEST_DB_NAME=invitation_repair_workspace
(cd server && npx vitest run --config vitest.workspace-db.config.ts   userInvitationEmailNormalizedMigration.integration.test.ts)
```

For each Citus version, export `TEST_CITUS_DATABASE_URL` and
`TEST_CITUS_WORKER_DATABASE_URL` to the respective loopback admin connections,
and `TEST_CITUS_WORKER_HOST` to the worker’s container name. This suite also
uses a separate PostgreSQL workspace database during Vitest global setup.

```bash
export TEST_DB_NAME=invitation_repair_citus_workspace
(cd server && npx vitest run --config vitest.workspace-db.config.ts   userInvitationEmailNormalizedCitusMigration.integration.test.ts)
export CO_MANAGED_TEST_DB_PORT="$DB_PORT"
(cd ee/temporal-workflows && CI=1 npx vitest run --config vitest.co-managed-shared-work.config.ts)
(cd ee/temporal-workflows && CI=1 npx vitest run --config vitest.co-managed.config.ts)

npm -w @alga-psa/users test -- userInvitationAuthorization.test.ts userActions.test.ts   roleActions.permission.test.ts UserService.roleGrantAuthorization.test.ts   UserInvitationService.test.ts internalUserLicenseGuard.test.ts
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

To replay the regression against baseline, use a disposable checkout at
`530d1961d80634bd2b2a05d42adf2fa5f2a84967` with workspace dependencies. Copy
`userInvitationEmailNormalizedMigration.integration.test.ts`,
`userInvitationEmailCompatibility.fixture.ts`, the follow-up migration and
its helper from `ef790258efc358419d7f1cfc186bbdff1d1a635f` into the same relative
paths. Keep the baseline application source and original normalization
migration. Point `DB_PORT` at a separate disposable PostgreSQL instance.

```bash
export TEST_DB_NAME=invitation_repair_baseline
(cd server && npx vitest run --config vitest.workspace-db.config.ts   userInvitationEmailNormalizedMigration.integration.test.ts   -t 'historical resend|keeps both historical writers')
```

## Fresh results

| Check | Result |
| --- | --- |
| PostgreSQL 16.15 | 16/16 passed. The three targeted tests on baseline failed as expected with 13 filtered out. Both starting schemas hit the required-column error on an old insert during mixed-version operation. An earlier two-case baseline probe also reproduced SQLSTATE `23502` after rollback and the legacy Admin acceptance (2 failures, 12 filtered out). |
| Citus 13.0.1 and 12.1.6 | 4/4 passed on each, zero skipped |
| Co-managed shared work and provisioning | 15/15 and 24/24 passed |
| Focused users, authorization, licensing and auth | 42/42, 5/5, 17/17 and 30/30 passed |
| Package builds and typechecks | Users, authorization and auth builds passed. Users, authorization, auth and licensing typechecks passed. Licensing uses a no-op Nx build. |
| Server dependency build | Passed 64 targets, 41 from cache |
| Server typecheck | Exit 1 at baseline and 2 on the repair. The same 26 diagnostics in nine files match by file, line, TypeScript code and text. They cover billing reports, document editors, mobile ticket editing, shared editor components and email HTML sanitization. |
| Older seat-wiring suite | Same 7 passes and 9 failures on both revisions. The role model stub lacks `getUserRolesWithPermissions`. |

The focused runs passed 157 tests with zero skips. The runs used disposable databases and controlled mail delivery. The application
server, browser and GreenMail were outside this run. Per-suite databases,
containers, network and the baseline checkout were removed. Shared development
schema and data were only queried for the migration ledger and column/index
metadata. The pre-existing `package-lock.json` content hash was preserved.
