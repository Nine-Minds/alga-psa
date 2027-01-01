# Client portal vanity sign-in and Quick Add Ticket smoke tests

Live status for every case below is **pending**. The routes, labels, and expected behavior come from source and existing tests at `ecd1fe7b1a`. Verify the running revision before collecting evidence. On Seattle, use `alga-workspace-source check` and the Tailscale address for the workspace's canonical app probe. Use the vanity HTTPS address for the portal cases.

## Fixtures

- Use a disposable EE deployment with an isolated database. Create synthetic tenants A and B with distinguishable names and one portal-visible ticket for their respective test clients. Use a tenant A MSP user who can configure the domain, invite contacts, and create tickets. Use an active ticket board with custom priorities, an available status, and a valid priority to that user.
- Create a tenant A contact with a synthetic mailbox and no portal user. Use the same email for an active tenant B contact login with a different password. Verify the B password on its own tenant-specific sign-in link in a separate browser context before P3. A separate synthetic SSO identity is fine if the configured provider requires it. Ensure it maps to an eligible tenant A contact under the tenant's current sign-in policy. Enable the configured provider under **Client portal sign-in options** in the login policy. Keep password sign-in enabled for the credentials case.
- Route account email to a local SMTP sink reachable from the app. Verify mail routing with a synthetic test message before sending the invitation. Account mail can fall back from tenant to system delivery, so route both to the sink or disable the fallback provider. Block external delivery and use only fixture recipients. Clear or timestamp the sink before the invite.
- Use fresh browser contexts for activation, credentials, and SSO. Use a separate context for the MSP tests, where preserving the session is part of the test. Use a new run suffix such as `20261227T203000Z` for every set of tickets.

The portal checks catch wrong-tenant data access, unusable invitations, and sign-in loops. The ticket checks catch hidden or duplicate saves, a form left open after success, and navigation that loses the new ticket.

## Portal cases

| Case | Steps | Expected result and evidence |
| --- | --- | --- |
| P1. Hosted domain | In the tenant A MSP session, open **Client Portal** settings at `/msp/settings/client-portal`. In the custom-domain section, create the CNAME to the canonical host shown by the app. Enter the test hostname under **Custom domain**, choose **Client portal** under **Serves**, and select **Save domain**. Use **Refresh** to follow provisioning. Open the vanity host over HTTPS in a fresh context. | Public DNS returns the expected CNAME. Settings shows **Active**, the certificate resource reports Ready, and the live browser trusts a valid certificate for that hostname. The portal sign-in entry resolves tenant A. Capture DNS output, the Active badge, cert readiness and browser certificate details. See the [hosted runbook](../../../ee/docs/guides/portal-domain-runbook.md). |
| P2. Invitation and activation | Open the synthetic contact from **Contacts** at `/msp/contacts`, choose **Portal**, and select **Send portal invitation**. In the local sink, open the newly arrived message and follow its setup link in a fresh context. Complete the password/account setup. | One message arrives for the intended recipient. The setup URL targets the configured portal at `/auth/portal/setup`. Verify the contact's portal account is active in the MSP Portal tab and the new invitation has a `used_at` timestamp in `portal_invitations` for tenant A and that contact ID. Capture sink recipient/count and portal account status with the message body and setup URL out of frame. |
| P3. Credentials and tenant scope | In a fresh context, begin at the tenant A vanity `/auth/client-portal/signin`, with no explicit tenant slug. First try the shared synthetic email with tenant B's password. Then sign in with tenant A's password. Open the portal tickets list to check the marker ticket. | The B password yields a sign-in rejection and grants no portal session. The A password lands on the tenant A vanity portal, which shows only tenant A's fixture marker. Canonical sign-in and a subsequent handoff are expected. Capture the rejected sign-in and the successful vanity landing with the tenant A marker. |
| P4. SSO and tenant scope | In another fresh context, start on the same vanity sign-in page and select the configured provider shown for tenant A. Complete the provider sign-in with the synthetic identity. Open portal tickets. | The provider returns to the tenant A vanity portal with the expected client identity and tenant A marker. Capture the provider name, sanitized origin/path sequence, and final landing. Keep provider forms and callback contents out of evidence. |
| P5. Existing MSP session | Sign in as the MSP user in a dedicated context. In that context, open the vanity `/auth/client-portal/signin`. Record whether the first request was recognized as MSP and the redirect destinations, using sanitized paths. | On a client-only domain, middleware that sees an internal session intentionally sends it to canonical `/msp/dashboard`. A session cookie scoped to the canonical host may only be seen after the redirect to canonical sign-in. That page can show **Portal switch required**. If a separate vanity-host MSP session is supported by a `both` fixture, an internal session recognized there goes to the same host's MSP dashboard. Capture the endpoint and screen you reached. Log an unexplained dashboard jump as a usability observation. Repeated redirects, an auth error, or unexpected portal access are failures. |
| P6. Session switch | If P5 reaches the dashboard, open canonical `/auth/client-portal/signin?portalDomain=<vanity-host>` in that same context. At **Portal switch required**, select **Sign out and switch to Client portal**. Sign in as the tenant A contact. If the landing uses the canonical host, open the vanity portal in that context and verify its signed-in tenant. | The prompt retains the tenant hint, clears the MSP session, and lets the contact sign in. Verify the contact sees tenant A's marker and can't access the MSP dashboard with that session. Capture the prompt, contact landing, and restricted MSP access. Record the final host and any extra navigation required. |

For P1 and P3, independently check the mapping in the isolated database. In `psql`, set `vanity_host` to the test hostname with `\set`.

```sql
SELECT tenant, domain, canonical_host, status, surface
FROM portal_domains
WHERE lower(domain) = lower(:'vanity_host');
```

Expect one row for tenant A with `active` status and `client_portal` surface. In an isolated fixture with a fresh browser and an already-routed inactive test hostname, open the same sign-in path without a tenant slug. It should show tenant discovery instead of a tenant A credential form. Use a separate hostname or allow up to five minutes for the sign-in lookup cache to refresh after a status change. Verify that onboarding shows the domain substep as complete for an active mapping. The first-contact substep tracks the creation of an invitation, so verify delivery and consumption independently in P2.

### Hosted prerequisites and simulated coverage

Genuine P1 needs a controlled public test DNS zone, the hosted EE Temporal registration worker, test ingress and certificate issuer, and browser reachability to the test hostname. Use staging infrastructure authorized for the test zone. Check the DNS target with `dig +short CNAME "$VANITY_HOST"`. Check that the certificate is actually served by the ingress using normal TLS verification in the browser. Capture the leaf certificate hostname, issuer, and validity dates. An Active badge on a seeded row or a local proxy certificate alone cannot establish hosted provisioning.

Genuine P4 needs a test IdP application with the deployment's actual callback URIs registered, the portal sign-in provider enabled for tenant A, and a mapped test identity. Record the provider and callback origin/path used. For local testing, a dedicated proxy forwarding the vanity Host and HTTPS protocol with a fixture mapping exercises app routing. A test IdP emulator can exercise the callback and handoff. Mark either run **simulated** and leave the corresponding hosted check or real provider check pending. If mail cannot reach the sink, record P2 as blocked even if a fixture setup token allows account activation to be tested separately.

## Quick Add Ticket cases

In the MSP context, choose a fixture client, active board, valid status, and valid priority. Use the same fixture selections for all cases. Start each case independently and check that its exact title has zero matches in tenant A before submitting.

| Case | Entry and action | Synthetic title | Destination |
| --- | --- | --- | --- |
| Q1 | Open `/msp/tickets` and click **Add ticket** (`#add-ticket-button`). Use the modal over the tickets list and click **Create**. | `QA <run> soft create` | Tickets list at `/msp/tickets` |
| Q2 | Open `/msp/tickets` and click **Add ticket**. Use the modal over the tickets list and click **Create + View ticket**. | `QA <run> soft view` | New ticket at `/msp/tickets/<ticket_id>` |
| Q3 | In a new tab in the MSP context, enter the full URL ending in `/msp/create-ticket` in the address bar. Click **Create**. | `QA <run> hard create` | Tickets list at `/msp/tickets` |
| Q4 | In another new tab, enter the full URL ending in `/msp/create-ticket` in the address bar. Click **Create + View ticket**. | `QA <run> hard view` | New ticket at `/msp/tickets/<ticket_id>` |

For each case:

1. Confirm **Quick add ticket** opens. In the soft cases, confirm the tickets list is behind the dialog and the browser path changes to `/msp/create-ticket` through the click. In the hard cases, confirm the browser made a document request for the route.
2. Fill **Ticket title**, select the fixture values, and submit once. Button IDs are `#ticket-quick-add-submit-btn` and `#ticket-quick-add-create-open-btn`.
3. Capture the settled route and visible destination. The dialog, title field, and unsaved-changes prompt should be absent. The form should stay closed through route refresh and a manual reload. A cleared form still on screen is a failure. For **Create**, search for the exact title on the resulting list after clearing filters. For **Create + View ticket**, verify the title and number on the detail page match the stored row.
4. In the isolated database, set `test_tenant` and `test_title` with `\set` and run this query before and after the case. Record zero rows before and exactly one row after, with the expected client and board. Match the ticket ID to the detail route for the view cases.

   ```sql
   SELECT ticket_id, ticket_number, client_id, board_id
   FROM tickets
   WHERE tenant = :'test_tenant'::uuid AND title = :'test_title';
   ```

**Failed-validation control.** Open a fresh Quick Add from the tickets list. Enter `QA <run> invalid`, leave the client unselected, and click **Create**. The required-fields message should ask you to select a client. The form and entered title should remain on `/msp/create-ticket`. Run the same lookup for the control title and expect zero rows. Capture the message and close the unsaved form through **Cancel** and the discard confirmation.

## Collect and review evidence

- Record the running revision, test environment, run suffix, fixture tenant labels, and result for P1–P6, Q1–Q4, and the validation control. Record blocked or simulated cases with the missing prerequisites.
- Attach the Active and certificate evidence, the invitation receipt and activation evidence, both successful portal landings, and the MSP redirect and switch screens. For each successful ticket submission, attach the post-submit screenshot, route, and row count with the synthetic ticket number.
- Use synthetic-only screenshots. Omit query strings from auth and invitation routes and exclude passwords, cookies, tokens, raw email bodies, and customer data. Avoid general-purpose network exports that persist auth payloads. For a reproduced defect, record the exact revision and reproduction with sanitized before-and-after screenshots and row counts if a correction is made.

## Source baseline

- The portal onboarding card derives its domain state from provisioning status and counts invitations independently. It does not implement sign-in or validate email delivery. [Onboarding actions](../../../packages/onboarding/src/actions/onboarding-progress.ts)
- The vanity sign-in path resolves a slug from the active mapping when no slug was supplied. The form carries the slug and host to credentials auth, which scopes the user lookup to the resolved tenant. The unscoped duplicate-email case requires tenant selection when valid credentials span tenants. The page's switch prompt runs only if middleware lets its request reach the page. [Sign-in page](../../../server/src/app/auth/client-portal/signin/page.tsx), [domain resolver](../../../packages/auth/src/lib/portalDomainTenant.ts), [credentials resolver](../../../packages/auth/src/lib/authenticateUserForAuth.ts), [middleware](../../../server/src/middleware.ts)
- **Add ticket** opens an intercepted route. The dedicated hard-load route uses the same form with a different close mode. On **Create**, the host handles completion and ignores the second close signal. On **Create + View ticket**, it replaces the route with the new detail and bypasses the ordinary close callback. The form also guards against repeated submission. [Ticket list entry](../../../packages/tickets/src/components/TicketingDashboard.tsx), [route host](../../../server/src/app/msp/_components/CreateTicketRouteClient.tsx), [creation form](../../../packages/tickets/src/components/QuickAddTicket.tsx)
- The baseline contains `ca4a152fa1` and `d146d65ad9` from #3591, and `06e3d8a16a` from #3557.

## Draft verification at ecd1fe7b1a

The checkout started clean. The existing Seattle prod backend was left running and unused. No application server was launched for these checks. The focused offline suites passed all 200 tests across 20 files. They exercise mocked collaborators, source contracts, and component behavior. Live navigation, delivery, and ticket persistence remain pending.

Run each command from the directory in the first column.

| Directory | Command | Result |
| --- | --- | --- |
| `packages/auth` | `../../node_modules/.bin/vitest run src/actions/auth.tenantScoping.test.ts src/lib/portalDomainTenant.test.ts src/lib/portalDomainTenantScoped.contract.test.ts src/components/clientPortalVanityTenantScoping.contract.test.ts src/components/clientPortalCredentialsRegression.contract.test.ts src/lib/sso/clientPortalSsoResolution.test.ts src/lib/nextAuthOptions.clientPortalSso.contract.test.ts --maxWorkers=2` | 77 passed |
| `server` | `SKIP_DB_TESTS=1 EDITION=enterprise ../node_modules/.bin/vitest run src/test/unit/app/auth/client-portal/signin/page.test.ts src/test/unit/middleware.vanityClientPortalRedirect.test.ts src/test/unit/middleware.customDomainBoundary.test.ts src/test/unit/portal-domains/ssoRedirectUris.test.ts --coverage.enabled=false --maxWorkers=2` | 40 passed |
| `server` | `SKIP_DB_TESTS=1 EDITION=enterprise ../node_modules/.bin/vitest run --config vitest.server-colocated.config.ts src/app/api/client-portal/domain-session/route.test.ts --coverage.enabled=false --maxWorkers=1` | 9 passed |
| `packages/onboarding` | `../../node_modules/.bin/vitest run src/actions/onboardingProgressTenantScoped.contract.test.ts --maxWorkers=1` | 1 passed |
| `packages/email` | `../../node_modules/.bin/vitest run src/__tests__/sendPortalInvitationEmail.test.ts --maxWorkers=1` | 28 passed |
| `ee/server` | `../../node_modules/.bin/vitest run --config vitest.unit.config.ts src/__tests__/unit/portalInvitationActions.completeSetup.test.ts --maxWorkers=1` | 11 passed |
| `ee/temporal-workflows` | `../../node_modules/.bin/vitest run --config vitest.no-docker.config.ts src/activities/__tests__/portal-domain-activities.test.ts src/activities/__tests__/portal-domain-redirect-uri-gate.test.ts --maxWorkers=2` | 12 passed |
| `packages/tickets` | `../../node_modules/.bin/vitest run src/components/__tests__/QuickAddTicket.dismissGuard.test.tsx src/lib/__tests__/createTicketRoute.test.ts src/lib/createTicketRoute.template.test.ts --maxWorkers=2` | 22 passed |

Server typecheck passed with `NODE_OPTIONS=--max-old-space-size=16384 npm --workspace server run typecheck`. The default command and a retry with `--max-old-space-size=10240` each exhausted the Node heap before reporting diagnostics.

The server integration selection passed all 7 tests across 3 files. It used a disposable loopback-only pgvector Postgres container and a temporary migration directory beneath `server/` with EE files overlaid on CE files. The container was removed after the run. The hosted registration tests used a mocked workflow enqueue. The SSO tests persisted tenant sign-in policy and audit rows without a provider login.

From `server/`, set the test DB connection variables to the disposable instance, set `TEST_DB_NAME`, `DB_NAME`, and `DB_NAME_SERVER` to `alga_portal_smoke_3848_test`, and set `TEST_MIGRATIONS_DIR` to the overlay directory. The command used the environment-only secret provider and ran files serially against that instance.

```sh
CI=1 APP_ENV=test EDITION=enterprise REQUIRE_DB=1 SKIP_DB_TESTS=0 \
  SECRET_READ_CHAIN=env SECRET_WRITE_PROVIDER=env \
  ../node_modules/.bin/vitest run \
  src/test/integration/actions/portalDomainHostedActions.integration.test.ts \
  src/test/integration/loginPolicyClientPortalSso.integration.test.ts \
  src/test/integration/onboardingProgressSubsteps.integration.test.ts \
  --coverage.enabled=false --maxWorkers=1 --no-file-parallelism
```

The repo's EE build passed from the root with a 16 GiB heap and synthetic values for `NEXTAUTH_SECRET` and `AUTH_SECRET`. The first run of the same build with the script's default 8 GiB heap exhausted memory during webpack compilation.

```sh
NODE_OPTIONS=--max-old-space-size=16384 NEXT_TELEMETRY_DISABLED=1 \
  NEXT_BUILD_CPUS=2 NEXT_DIST_DIR=.next-draft-3848 npm run build:ee
```
