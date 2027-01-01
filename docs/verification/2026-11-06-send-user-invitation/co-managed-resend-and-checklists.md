# Full co-managed allocation and checklist predicates

December 24, 2026, PR #4224. The baseline was `af02e6adf7bc236943f85810065f2d8bf12c0747`. The repair changes the three invitation email predicates in [co-managed seat accounting](../../../packages/licensing/src/lib/co-managed-admission.ts). PostgreSQL's default `trim` leaves tabs and nonbreaking spaces in legacy display addresses. The count, resend exclusion, and comparison to active technician addresses now use the invitation's persisted, tenant-scoped `email_normalized` key. Active technician email handling keeps its existing SQL normalization.

## Co-managed resend at capacity

The [PostgreSQL integration fixture](../../../server/migrations/__tests__/userInvitationEmailNormalizedMigration.integration.test.ts) creates an active relationship, a two-seat allocation, a live sponsor entitlement, and an active inviter with `user:invite`, `user:create`, `user:update`, and `ticket:read`. It seeds a pending Admin invitation with the address `\t\u00a0Customer.Tech@Example.test\u00a0\t` before applying the normalization migration. A separate tenant has both an active technician and a pending invitation for the same address.

| Check | Observed result on the repair |
| --- | --- |
| Migration and initial capacity | The display address survives and the key is `customer.tech@example.test`. The inviter and pending invitation fill both seats. The other tenant's technician does not cancel this reservation. |
| Authorized resend | The canonical address can be invited with Reader. The Admin invitation is revoked, its token is invalid, and exactly one active Reader replacement remains. One mail delivery is attempted. The count stays at two. |
| Acceptance | The replacement creates an active internal user who can authenticate and has exactly the Reader role UUID. There are zero pending reservations and two committed seats. |
| Tenant isolation and distinct address | The other tenant's invitation remains active. Sending to `distinct@example.test` returns `CO_MANAGED_SEAT_LIMIT` both before the resend and after acceptance. |
| Distinct count and active technician match | Two pending display variants for the same new recipient share one reservation. An invitation for the active inviter adds zero seats. The total is two. |

With the regression fixtures in place and the production code at the baseline, the canonical resend returned `CO_MANAGED_SEAT_LIMIT` after the migration and initial-capacity assertions passed. The separate counting case reported `expected 4 to be 2`. Both cases ran on PostgreSQL 16.15. The invitation suite uses real authorization queries, admission, supersession, account creation, and role writes. Test adapters supply the session identity, capability availability, rate limiter, and mail delivery.

## Checklist predicates on ticket creation and category change

The [checklist lifecycle fixture](../../../server/src/test/integration/ticketChecklists.integration.test.ts) saves enabled rules and active templates through production checklist actions. It creates the ticket with `TicketModel.createTicket` and changes its category with `updateTicketInTransaction`. Both paths invoke [the production predicate compiler and application functions](../../../shared/lib/ticketChecklists/applyTemplates.ts), which evaluate the rules on PostgreSQL and persist the copied items.

The ticket title is `Checklist review request`. The fixture generates UUIDs for board A and its **Review category**. The category starts as SQL `NULL`. The ticket stays on board A. Its client, open status, and priority come from the same fixture and are unrestricted by these rules.

| Template item | Enabled rule |
| --- | --- |
| Verify request | `board_id = A`, any category |
| Review category details | `board_id = A AND category_id = Review category` |
| Other board step | `board_id = B AND category_id = Review category`, with B a distinct UUID |

| Stage | Matching rules | Expected and observed persisted item names in order |
| --- | --- | --- |
| Creation on A with no category | Verify request | `Verify request` |
| Change to Review category | Verify request, Review category details | `Verify request`, `Review category details` |
| Clear category and return to Review category | Verify request, Review category details after return | `Verify request`, `Review category details`, one copy of each |

The board B rule never matches. The category rule also misses at creation. The exact persisted item comparisons detect both unexpected additions and duplicates. The two PostgreSQL checklist suites passed all 36 tests. The harness supplies authorization and stubs external event publication and cache invalidation. The tests use real rule writes, predicate execution, ticket writes, and item copies. Earlier checklist evidence at `5e51771657` used a reduced scratch schema and directly called the apply functions. The current fixture exercises creation and category change on the migrated application schema.

## Replay and cleanup

Run from the repository root with the workspace dependencies installed. The container is disposable and binds only to loopback. The test harness migrates scratch databases and can recreate the named workspace databases. Keep the suites serial on one PostgreSQL instance because they configure the same test database role.

```bash
(
  set -e
  pg_fixture="alga-4224-pg-$$"
  docker run --rm -d --name "$pg_fixture" -p 127.0.0.1::5432 \
    -e POSTGRES_HOST_AUTH_METHOD=trust "$(node scripts/lib/pinned-images.mjs pgvector)"
  trap 'docker stop "$pg_fixture" >/dev/null' EXIT
  until docker exec "$pg_fixture" pg_isready -h 127.0.0.1 -U postgres >/dev/null; do sleep 1; done
  export DB_HOST=127.0.0.1 DB_PORT="$(docker port "$pg_fixture" 5432 | cut -d: -f2)"
  export TEST_DB_NAME=invitation_repair_workspace
  (cd server && npx vitest run --config vitest.workspace-db.config.ts \
    userInvitationEmailNormalizedMigration.integration.test.ts)
  export TEST_DB_NAME=checklist_repair_workspace
  (cd server && npx vitest run --coverage.enabled=false \
    ticketChecklists.integration.test.ts checklistRulePredicates.integration.test.ts)
)
```

For the before/after comparison, add `-t 'full co-managed|distinct normalized co-managed'` to the invitation command. Run it with the same fixture file and baseline production code in a disposable checkout. The invitation suite drops its per-suite database. The container cleanup also removes the checklist workspace, schema templates, and remaining fixture data. If the shell is killed, stop the named fixture container to finish cleanup.

The application server was left untouched. Live browser behavior, real mail delivery, and deployment readiness belong to their separate verification runs.

## Verification results

| Check | Result |
| --- | --- |
| Filtered co-managed regression | Baseline 2 failed, 16 filtered. Repair 2 passed, 16 filtered. |
| Full invitation PostgreSQL suite | 18 passed across migration and legacy writer compatibility, authorization, acceptance, supersession, and failed delivery. |
| Citus 13.0.1 coordinator and worker | 4 passed, including the four-shard migration and recovery fixtures. Citus 12 was covered in the prior verification and was not rerun here. |
| Co-managed provisioning and shared work | 24 and 15 passed. These include the real provisioning worker and reserved initial administrator invitation. |
| Users, authorization, licensing, and auth | 42, 5, 17, and 30 passed in the focused suites. |
| Users, authorization, auth, and licensing packages | All four typechecks passed. Users, authorization, and auth builds passed. Licensing's Nx build target is a no-op. |
| `NX_DAEMON=false npx nx build-deps server` | Passed all 64 tasks, with 16 cached. |
| Server workspace typecheck | Baseline exit 1 and repair exit 2 with a 16 GiB heap limit. The 26 diagnostics in nine files match by location, code, and complete diagnostic text. |
| Legacy seat-wiring suite | Baseline and repair each returned seven passes and the same nine failures caused by the model stub missing `getUserRolesWithPermissions`. |

Use the [existing focused suite commands](acceptance-and-resend-repair.md#focused-suites-and-builds). For the two Temporal-workflows database suites, set `CI=1 DB_USER_ADMIN=postgres CO_MANAGED_TEST_DB_PORT="$DB_PORT"` along with the isolated database host and port. This preserves the selected port and gives the teardown connections an administrative user.
