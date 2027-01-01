# Emulator suite (algasim)

Emulators for the external services Alga integrates with. Use them to run
integration and E2E tests without vendor accounts, and to smoke-test
integration flows by hand. Design decisions and history live in
[docs/plans/2026-07-26-emulator-suite-design.md](../../docs/plans/2026-07-26-emulator-suite-design.md).

The [protocol coverage inventory](PROTOCOL_PARITY.md) separates documented vendor
contracts, deliberate emulator choices, native consumer evidence and remaining
browser/worker/sandbox gaps. Emulator success does not establish full parity.

## Run everything

```bash
cd packages/emulators/suite && npm run build && npm start
```

This starts every emulator on its default port and the console at
<http://localhost:9500>:

| Emulator | Package | Port | Emulates |
| --- | --- | --- | --- |
| `msgraph` | `@alga-psa/emulator-msgraph` | 4010 | Microsoft login (OAuth2) + Graph v1.0 mail, subscriptions, change notifications, Teams; Bot Framework connector + its OpenID/JWKS |
| `qbo` | `@alga-psa/emulator-qbo` | 4020 | Intuit OAuth + QBO v3 company API (query, CDC, void/delete, SyncTokens, credits) |
| `webhook-sink` | `@alga-psa/emulator-webhook-sink` | 4030 | Any webhook receiver; records requests, echoes Graph validation tokens |
| `smtp-sink` | `@alga-psa/emulator-smtp-sink` | 4040 | SMTP capture (MailHog stand-in) |
| `stripe` | `@alga-psa/emulator-stripe` | 4050 | Stripe /v1 API (customers, Checkout sessions, SetupIntents and payment methods, charges, refunds, disputes, application fees, balance transactions, Connect accounts, AccountLinks, capabilities, webhook endpoints) + simulated hosted Checkout, setup authentication & Connect onboarding with signed webhooks |
| `xero` | `@alga-psa/emulator-xero` | 4060 | Xero identity OAuth + connections list + api.xro/2.0 accounting API (invoices, contacts, settings) |
| `levelio` | `@alga-psa/emulator-levelio` | 4080 | Level v2 REST API (groups, devices, alerts, updates) with API-key auth and cursor pagination; sends Level's native webhooks (signed envelopes, retries, re-run) and monitor-automation HTTP Request actions rendered with Level's system variables |
| `huntress` | `@alga-psa/emulator-huntress` | 4090 | Huntress v1 API (account, organizations, agents, incident reports, escalations + escalation resolution) with HTTP Basic auth, `page_token` pagination and the documented `sort_field`/`sort_direction` ordering |
| `action1` | `@alga-psa/emulator-action1` | 4110 | Action1 v3 API (`/api/3.0`): client-credentials token grant, organizations, managed endpoints with `from`/`limit` paging and the `fields=` gate on update and vulnerability counts, installed software, remote sessions, and the ETP-protected automation endpoint. Comes up with a seeded MSP fleet |
| `threecx` | `@alga-psa/emulator-threecx` | 4070 | 3CX both ways: the CRM engine client that dials the AlgaPSA 3CX routes (lookup, search, report-call, contacts, report-chat) with the bearer key, and the PBX that AlgaPSA dials back — `/connect/token`, XAPI (users, contacts, call history, recordings), call control with its WebSocket event feed |
| `yeastar` | `@alga-psa/emulator-yeastar` | 4120 | Yeastar P-Series both ways: the Open API AlgaPSA dials (`get_token`/`refresh_token` with the 8-token cap, `extension/list`, `recording/download`, `call/dial`) and Webhook Event Push back to AlgaPSA — signed test, Call Status Changed (30011) and Call End Details (30012) |
| `algapay` | `@alga-psa/emulator-algapay` | 4130 | AlgaPay v1 sandbox API (`/v1`): outbound onboarding & writer-generation fencing, customers, payment requests (`If-Match`, `Idempotency-Key`, 24h collection authority), deliveries, automatic confirmations, ordered events, frozen paginated snapshots, payments, payouts, refunds, and fault injection (`lost-response`, `operation-fault`, `event-anomaly`) |
| `salesbuildr` | `@alga-psa/emulator-salesbuildr` | 4150 | Salesbuildr public API (`/public-api`): companies, contacts, products (single and batch), inventory, categories, opportunities, approved quotes and sync state with `api-key` auth, rate-limit headers, a switchable 429 and lost responses. Sends webhooks with configured headers and retries. Comes up with a small account from a previous PSA |
| `avalara` | `@alga-psa/emulator-avalara` | 4160 | Avalara AvaTax REST v2 (`/api/v2`): ping, companies, tax codes, entity use codes, address validation, and transactions with commit, uncommit, void, adjust and refund. HTTP Basic account ID and license key, locked (filed) documents, `$include`, faults and lost responses. **Rates are made up** |

The control API and console share port 9500. Override ports with
`ALGASIM_CONTROL_PORT` and `ALGASIM_PORT_<ID>` (e.g. `ALGASIM_PORT_SMTP_SINK`).

`algapay` and `avalara` are opt-in: nothing in the running product calls them yet,
so the suite serves them only when `ALGASIM_OPT_IN=algapay,avalara` (either or both)
is set. `packages/emulators/compose.yml` sets it; the e2e stack does not, and the e2e workflow pins the catalog without
them. A slice that moves an emulator into the default set must update that pin.

To run a subset, or your own set of emulator modules:

```bash
node packages/emulators/host/dist/cli.js serve \
  -m @alga-psa/emulator-qbo -m @alga-psa/emulator-msgraph \
  --scenarios packages/emulators/suite/scenarios
```

### As a container

```bash
packages/emulators/build-image.sh          # builds algasim:dev
docker compose -f packages/emulators/compose.yml up
```

The image contains only the built packages and their public npm
dependencies; it never needs the monorepo at runtime.

## Use from another repository

The Stripe emulator and its host are published to npm, so another repository can
start them in-process without this checkout or Docker.

- [`@alga-psa/emulator-stripe`](stripe/README.md): the guide to installing,
  configuring and using the Stripe emulator.
- [`@alga-psa/emulator-host`](host/README.md): the host and the `algasim`
  command.

Maintainers release both with [RELEASING.md](RELEASING.md). The other emulators
are not published.

## Point Alga at the emulators

Emulators implement the vendor protocol subsets listed in this guide and the
[coverage inventory](PROTOCOL_PARITY.md). Redirect Alga with env overrides:

| Vendor | Env vars |
| --- | --- |
| Microsoft | `MICROSOFT_LOGIN_BASE_URL=http://localhost:4010`, `MICROSOFT_GRAPH_BASE_URL=http://localhost:4010/v1.0` |
| Microsoft sign-in (SSO) | `MICROSOFT_SSO_EMULATOR_MODE=true`, the two Microsoft vars above, plus `MICROSOFT_OAUTH_CLIENT_ID` / `MICROSOFT_OAUTH_CLIENT_SECRET` seeded into the simulator with `seed/client` |
| Teams / Bot Framework | `TEAMS_EMULATOR_MODE=true`, the two Microsoft vars above, plus `TEAMS_BOT_OPENID_CONFIG_URL=http://localhost:4010/v1/.well-known/openidconfiguration` and `TEAMS_BOT_SERVICE_URL_ALLOWLIST=http://localhost:4010` |
| QBO | `QBO_OAUTH_AUTHORIZE_URL=http://localhost:4020/connect/oauth2`, `QBO_OAUTH_TOKEN_URL=http://localhost:4020/oauth2/v1/tokens/bearer`, `QBO_OAUTH_REVOKE_URL=http://localhost:4020/v2/oauth2/tokens/revoke`, `QBO_API_BASE_URL=http://localhost:4020/v3/company` |
| Stripe | `STRIPE_API_BASE_URL=http://localhost:4050`, `STRIPE_SECRET_KEY=sk_test_algasim`, `STRIPE_PAYMENT_WEBHOOK_SECRET=whsec_algasim`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_algasim` |
| Xero | `XERO_OAUTH_AUTHORIZE_URL=http://localhost:4060/identity/connect/authorize`, `XERO_OAUTH_TOKEN_URL=http://localhost:4060/connect/token`, `XERO_OAUTH_REVOKE_URL=http://localhost:4060/connect/revocation`, `XERO_REVOCATION_URL=http://localhost:4060/connect/revocation`, `XERO_CONNECTIONS_URL=http://localhost:4060/connections`, `XERO_API_BASE_URL=http://localhost:4060/api.xro/2.0` |
| Google Calendar | `GOOGLE_CALENDAR_API_ROOT_URL=http://localhost:4100/`, `GOOGLE_OAUTH_TOKEN_URL=http://localhost:4100/token`, then connect a Google calendar provider whose refresh token is `emulated-refresh-token` (or seed your own with `seed/oauth-client`) |
| Webhooks | Point the integration's webhook/notification URL at `http://localhost:4030/<any path>` |
| SMTP | Configure the SMTP provider with host `localhost`, port `4040`, no TLS |
| 3CX | `THREECX_EMULATOR_MODE=true`, then enter `http://localhost:4070` as the PBX base URL on the 3CX integration card |
| Yeastar | `YEASTAR_EMULATOR_MODE=true`, then enter `http://localhost:4120` as the PBX base URL on the Yeastar integration card. Webhook Event Push goes outbound: name your app's base URL, tenant slug and the card's signing secret with `action yeastar configure` (see [Yeastar P-Series](#yeastar-p-series)) |
| Level | `LEVELIO_API_BASE_URL=http://localhost:4080`, then save `algasim-level-key` as the Level API key. Webhooks and automations go outbound: register their target URL in the emulator (see [Level](#level)) |
| Action1 | `ACTION1_API_BASE_URL=http://localhost:4110`, then connect with client id `algasim-action1-client` and secret `algasim-action1-secret` on any region. The variable is server-environment only; with it unset Alga reaches nothing but the five fixed https action1.com origins (see [Action1](#action1)) |
| Huntress | `HUNTRESS_API_BASE_URL=http://localhost:4090` on the web app and on any process that runs Huntress polls or workflow actions, then connect with API key `algasim-huntress-key` and secret `algasim-huntress-secret`. Alga honors the variable only in development and test (`NODE_ENV` of `development` or `test`, or `APP_ENV=development`); with it unset Alga reaches only `https://api.huntress.io`. A tenant connected before the variable changed must disconnect and reconnect (see [Huntress](#huntress)) |
| AlgaPay | Sandbox `AlgaPayClient` pointed at `http://localhost:4130/v1` (with `environment: 'sandbox'`); see `packages/emulators/algapay/README.md` for onboarding/seeders, actions, and `lost-response`/`operation-fault`/`event-anomaly` controls |
| Salesbuildr | `SALESBUILDR_API_BASE_URL=http://localhost:4150` on the web app **and** the Temporal worker, then connect with any `https://<name>.salesbuildr.com` address and the key `algasim-salesbuildr-key` (see [salesbuildr/README.md](salesbuildr/README.md)) |
| Avalara AvaTax | `AVATAX_API_BASE_URL=http://localhost:4160`, account `2000000001`, license key `algasim-avalara-key`. Only the client in `ee/packages/avalara` reads it so far (see [avalara/README.md](avalara/README.md)) |

`TEAMS_EMULATOR_MODE` is the single gate for every Teams override, and it is
deny-by-default: unless it is explicitly `true` (or `1`), the Teams surface
behaves exactly as it does in production. Any other value — unset, empty,
`staging`, a typo — fails closed, so a worker or staging host that never sets
`NODE_ENV` cannot redirect anything by accident, and `NODE_ENV=production` is a
second lock the flag cannot unlock. The vars it gates are
`TEAMS_BOT_OPENID_CONFIG_URL` and `TEAMS_BOT_SERVICE_URL_ALLOWLIST`, plus — for
the Teams integration specifically — `MICROSOFT_LOGIN_BASE_URL` and
`MICROSOFT_GRAPH_BASE_URL`, which is where the bot secret, the setup-probe
credentials, the Graph client secret, and activity-notification tokens are
sent. (The email module honors those two Microsoft vars unconditionally; that
is pre-existing behavior, unchanged here.)

`MICROSOFT_SSO_EMULATOR_MODE` is the separate, equally deny-by-default gate for
Microsoft **sign-in** (the `azure-ad` NextAuth provider behind the "Sign in with
Microsoft" button and the Profile → Single Sign-On link flow). It decides where
the browser is sent to authenticate and whose profile may become a session, so
it is never implied by the two base-URL vars alone, and `NODE_ENV=production`
locks it out. With it on, the provider runs as plain OAuth2 against the
simulator — authorize, token, then Graph `/me` for the profile — because the
simulator mints no signed id_token. Seed the client id/secret the app is
configured with (`seed/client`) or `/authorize` answers `invalid_client`, and
seed the account the browser should come back as:

```bash
curl -sX POST localhost:9500/control/msgraph/seed/signed-in-user \
  -H 'content-type: application/json' \
  -d '{"mail":"nd@computerbutlereurope.onmicrosoft.com",
       "userPrincipalName":"nd@computerbutlereurope.onmicrosoft.com"}'
```

`mail` and `userPrincipalName` are seeded separately on purpose: an Entra
account whose mail is on the tenant's `.onmicrosoft.com` domain while the
AlgaPSA login uses a vanity domain is what produces the "no AlgaPSA account
matches" surface, and that is the mismatch to stage when exercising it.

`TEAMS_BOT_OPENID_CONFIG_URL` moves *discovery only*: the emulator generates
an RSA keypair, publishes a JWKS, and RS256-signs the activities it injects,
so the app's signature, issuer, and audience checks all still run.
`TEAMS_BOT_SERVICE_URL_ALLOWLIST` takes exact origins (comma-separated, no
wildcards) and is what lets the bot send back to the emulator. Entries must
include the scheme: `localhost:4010` is not an origin, and is rejected with a
warning rather than quietly widening the trust list.

Restarting the emulator mints a fresh keypair. While the override is set the
app re-discovers the JWKS every 30s (instead of the 12h production cache), so
a restart heals on its own — no need to restart the app.

### Teams round trip

The whole walkthrough below was run end to end against a real EE dev server;
every step is reproducible from a clean worktree.

**1. A server to point at.** Teams is EE, so the app has to run enterprise.
Give the worktree its own database rather than sharing the dev one:

```bash
PW=$(cat secrets/postgres_password)
docker exec -e PGPASSWORD=$PW alga_psa_postgres psql -U postgres \
  -c 'CREATE DATABASE server_mine'
# Clone an existing dev database (pg_dump, because CREATE DATABASE ... TEMPLATE
# refuses to run while the source has open connections), or migrate from empty.
docker exec -e PGPASSWORD=$PW alga_psa_postgres bash -lc \
  'pg_dump -U postgres -d server --no-owner --no-acl -Fc -f /tmp/s.dump &&
   pg_restore -U postgres -d server_mine --no-owner --no-acl -j4 /tmp/s.dump'

# CE and EE migrations share one knex_migrations table, so `knex migrate:latest`
# on ./migrations alone reports the EE rows as a "corrupt migration directory".
# Always use the merged runner:
cd server && DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER_ADMIN=postgres \
  DB_NAME_SERVER=server_mine node scripts/run-ee-migrations.js latest

cd .. && npx nx build-deps server
cd server && npx next dev -p 3210
```

`server/.env.local` needs `NEXT_PUBLIC_EDITION=enterprise`, `NEXTAUTH_URL`
matching the port, `DB_NAME`/`DB_NAME_SERVER` pointing at the new database, and
the emulator vars:

```
TEAMS_EMULATOR_MODE=true
MICROSOFT_LOGIN_BASE_URL=http://127.0.0.1:4010
MICROSOFT_GRAPH_BASE_URL=http://127.0.0.1:4010/v1.0
TEAMS_BOT_OPENID_CONFIG_URL=http://127.0.0.1:4010/v1/.well-known/openidconfiguration
TEAMS_BOT_SERVICE_URL_ALLOWLIST=http://127.0.0.1:4010
TEAMS_BOT_APP_ID=11111111-2222-4333-8444-999999999999
TEAMS_BOT_APP_PASSWORD=algasim-bot-secret
TEAMS_BOT_APP_TENANT_ID=11111111-2222-4333-8444-555555555555
```

Use one host spelling everywhere: the allowlist matches origins exactly, so a
`serviceUrl` of `http://localhost:4010` is *not* covered by an allowlist entry
of `http://127.0.0.1:4010`.

**2. Seed the Microsoft side.** The Graph client is the one you will enter as a
Microsoft profile; `appRoles` are the admin-consented application permissions
its app-only tokens carry, which is what the setup wizard's permission probe
reads:

```bash
algasim seed msgraph client -p '{
  "clientId": "alga-teams-graph-client",
  "clientSecret": "alga-teams-graph-secret",
  "appRoles": ["Calendars.ReadWrite","OnlineMeetings.ReadWrite.All",
               "OnlineMeetingRecording.Read.All","OnlineMeetingTranscript.Read.All",
               "TeamsActivity.Send","User.Read.All"]
}'
# The bot's own credentials, so its client_credentials token grant succeeds.
algasim seed msgraph client -p '{"clientId":"11111111-2222-4333-8444-999999999999","clientSecret":"algasim-bot-secret"}'
```

**3. Set the tenant up through the product.** Open **Settings → Integrations**:

- *Providers → Microsoft → Add profile*: client id, tenant id
  (`11111111-2222-4333-8444-555555555555`) and secret from step 2.
- *Communication → Teams*: pick that profile, save the draft, then run the
  wizard's three checks — validate the Microsoft profile, probe Graph
  permissions, validate the Bot Framework connector — and Activate. All three
  hit the emulator.

**4. Drive a conversation.**

```bash
# Point the emulator at your app, and match TEAMS_BOT_APP_ID.
algasim action msgraph configure -p '{
  "botTargetUrl": "http://localhost:3210/api/teams/bot/messages",
  "botServiceUrl": "http://127.0.0.1:4010",
  "botAppId": "11111111-2222-4333-8444-999999999999"
}'

# An external/guest client identity, then an inbound message from them.
algasim seed msgraph teams-user -p '{"id":"guest-1","displayName":"Wanda","userType":"Guest"}'
algasim seed msgraph bot-activity -p '{
  "text": "My printer is on fire",
  "fromAadObjectId": "guest-1",
  "conversationId": "a:conversation-1",
  "conversationType": "personal"
}'

# Read back what the bot sent, adaptive cards and all.
algasim state msgraph bot-activities
algasim state msgraph activity-notifications
```

`seed bot-activity` returns the app's HTTP status and body, so a rejected
activity shows up immediately (`401` with `{"error":"unauthorized"}` when the
audience or signature does not check out).

The inbound JWT is stamped with wall time, not the virtual clock, so
`clock advance` and activity injection compose: advancing the clock to expire
Graph tokens never invalidates the activities injected afterwards. To test the
app rejecting an expired inbound token, backdate that token on its own with
`tokenAgeSeconds` (past the 1h TTL):

```bash
algasim seed msgraph bot-activity -p '{"text":"stale","tokenAgeSeconds":7200}'
```

**5. Upload the app package.** Generate and download it under *Communication →
Teams → Teams package*, then upload it the way an admin does in Teams:

```bash
# The zip goes in as base64, so send it from a file and not as an argument.
printf '{"zipBase64":"%s"}' "$(base64 < alga-psa-teams-<tenant>.zip | tr -d '\n')" |
  curl -s -H 'content-type: application/json' --data-binary @- \
    http://127.0.0.1:9500/control/msgraph/actions/install-teams-app

# The name, icons, color and version Teams would show.
algasim state msgraph teams-apps
```

The upload is refused (`422`, every problem listed) when a name or description
is over Microsoft's limit, an icon has the wrong size, or the version is not
higher than the one already installed for the same app id. `tenantId` uploads to
another Microsoft tenant. `outline.whiteOnTransparent` is only reported: the
AlgaPSA package's own small icon is not white, and Teams accepts it.

The bot answers an unlinked Teams identity with the "Teams sign-in required"
card. Linking a Teams user to a PSA user happens through Microsoft SSO sign-in,
which the emulator does not serve yet (no OIDC discovery document on the login
surface), so richer command replies still need a tenant whose users are already
linked. For local testing, plant the link directly — one row in
`user_auth_accounts` (`provider='microsoft'`, `provider_account_id=<the
teams-user id>`, `user_id=<PSA user>`); the bot then runs commands as that user.

### Unsupported Graph operations

Calendar wire-contract validation lives in `msgraph/tests/contracts/calendar.ts`
and runs against the actual HTTP responses in `calendar.test.ts`. Its independent
references are Microsoft's [create-event response](https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0)
and [Graph error format](https://learn.microsoft.com/en-us/graph/errors), reviewed
2026-09-08. It checks the create status and consumed event fields, plus the error
envelope. Deliberately changing the start field to a string, changing the create
status, or removing the error envelope fails validation. This exposed missing
error messages in the emulator, now supplied for Graph error objects. OAuth
errors retain their separate format. This is partial contract coverage: callback,
Full OAuth, bot and other provider contracts still require independent parity
checks; the bounded checks below and in the [inventory](PROTOCOL_PARITY.md) do
not cover every operation.
No live Microsoft sandbox drift verification has been performed.

The following Microsoft contract boundaries are independently checked. These
checks run in the normal msgraph Vitest suite against local HTTP listeners.

| Surface | Contract evidence | Remaining limitation |
| --- | --- | --- |
| Recurring series expansion | `calendar.test.ts` expands weekly/relative-monthly/counted/until series through `calendarView/delta`, asserts type/seriesMasterId/originalStart, `$select` projection, occurrence GET/DELETE, cancellation as `@removed` and an overridden instance as `type: 'exception'` | UTC-only expansion, synthetic occurrence ids, no Outlook-side series-split (`_R`) behaviour |
| Calendar create/error responses | `tests/contracts/calendar.ts` and real HTTP checks in `calendar.test.ts`; malformed event/error bodies and wrong create status fail | Consumed fields only; no full event schema or live sandbox comparison |
| OAuth token responses | `tests/contracts/oauth.ts` applied to code, refresh and client-credential responses in `smoke.test.ts`; wrong expiry type and bearer type fail | Opaque token envelope only; does not establish Entra signatures, consent, PKCE, SSO, or complete scope-dependent token issuance parity |
| Subscription validation | `calendar.test.ts` verifies request method/content type, accepts only 200/plain-text matching token responses, and verifies rejected callbacks leave no subscription | HTTP loopback transport; real HTTPS trust and tenant registration require application/sandbox coverage |
| Basic change notifications | `tests/contracts/notifications.ts` validates real mail, calendar, meeting-artifact and call-record callbacks; deleting required fields or corrupting GUIDs, expiry and change type fails. Mail checks compare tenant to the OAuth claim and ID/expiry to the created subscription | Single emulated Entra tenant; resource-specific encrypted payloads, lifecycle notifications and live sandbox drift remain unverified |

OAuth response reference: [Microsoft authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).
Subscription reference: [Graph webhook validation](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks#notificationurl-validation).
Both were reviewed 2026-09-08. Validation requests have a ten-second deadline,
including reading the response body, and do not follow redirects. Basic callback
metadata follows the [changeNotification resource contract](https://learn.microsoft.com/en-us/graph/api/resources/changenotification?view=graph-rest-1.0),
reviewed 2026-09-08: GUID subscription/tenant IDs, subscription expiration,
change type and resource. Subscription GUIDs are derived from the seeded ID
stream, preserving deterministic replay. Resource-specific rich notification
payloads, lifecycle events and remaining provider auth/error surfaces still need
independent checks; a green emulator suite does not establish those contracts.

Explicit delegated OAuth scope requests now receive a refresh token only when
they include `offline_access` as a complete scope. App-only grants never create
or return a refresh token. HTTP contract cases cover a valid offline scope,
its omission, and a similarly named scope that must not match. This prevents a
test application from getting persistent access merely because the emulator
was more permissive than Entra. Legacy requests that omit the scope entirely
still use the emulator's default mail/offline scope set; PKCE, consent and full
scope validation remain outside this check.

Unimplemented `/v1.0` Graph routes return HTTP 501 with
`error.code: EmulatorUnsupportedOperation`. This is an emulator capability
error, not a claim that Microsoft Graph returns the same response. Implemented
routes still return 404 when the requested item does not exist. Keeping these
cases distinct prevents clients from treating a misspelled or unimplemented
DELETE route as successful idempotent deletion. Named-calendar operations and
other unsupported paths must not be counted as covered by a passing request.

### Primary calendar synchronization

Shared and enterprise calendar adapters use `MICROSOFT_GRAPH_BASE_URL` and
`MICROSOFT_LOGIN_BASE_URL`, including token refresh and the enterprise OAuth
callback. The emulator serves primary-calendar metadata and event CRUD at
`/me/calendar/events`, plus `/me/calendarView/delta` for incremental sync.
Delta rounds preserve the initial date window, return opaque next/delta links,
freeze paginated results, and report event updates, deletions and window exits.
`Prefer: odata.maxpagesize=N` controls page size (default 100). Resetting or
restoring the emulator invalidates prior sync tokens with `410 SyncStateNotFound`.

For mailbox replay, `deliver-message` takes an existing `messageId`, sends its
created notification again, and returns `{ message, deliveries }`. Each delivery
includes the subscription ID, HTTP status and success flag; connection failures
also include an error. It preserves the message identity and does not add another
mailbox message. Only unexpired mail subscriptions requesting `created` receive
it. Delivery has a ten-second timeout and does not follow redirects. The existing
`message` seeder still creates a message and sends its initial notification.

A series master (an event with a Graph `recurrence` object) is expanded by
`calendarView/delta` into the occurrences overlapping the requested window,
each carrying `type: 'occurrence'`, its `seriesMasterId`, the `originalStart`
slot and `recurrence: null`; the master itself is never returned from
calendarView, and is served with its recurrence intact by
`GET /me/events/{id}` and `GET /me/calendar/events/{id}`. Daily, weekly,
absolute/relative monthly and absolute/relative yearly patterns are modelled
with `noEnd`, `endDate` and `numbered` ranges; anything else answers
`400 Request_UnsupportedQuery` rather than silently expanding wrongly. Use the
`calendar-occurrence` control action (`action: 'cancel' | 'override'`) to
cancel one instance — reported as an `@removed` item for that occurrence id —
or to move/rename one, which is then expanded as `type: 'exception'`.

An occurrence or exception also resolves through `GET /me/events/{id}` and
`GET /me/calendar/events/{id}` even though nothing is stored for it, and a
`DELETE` on that id cancels just that slot; once cancelled the id answers 404,
which is the pair of behaviours a client needs to tell "this occurrence moved"
from "this occurrence is gone". `$select` is honoured on `calendarView/delta`
(projected fields plus `id`, `@removed` items untouched) and carried into the
next/delta link, which is how a client asks for `type`/`seriesMasterId`/
`originalStart`.

Use the `calendar-change` control action to create/update/delete vendor events;
it returns the event and each matching webhook delivery's HTTP status. Supply
`changeType`, an `event` object for creation/update, and `eventId` for update/delete.
The default organizer is `emulated-user`, the single delegated mailbox.
Primary-calendar HTTP mutations also deliver notifications. Subscription resource,
change type and expiry determine delivery; mail and calendar notifications are
separate. Failed callbacks remain visible in control results and redirects are
not followed. The emulator does not automatically retry failed deliveries.

This delta model handles single-instance UTC and IANA-zone events. Explicit
ISO offsets identify instants; offset-free event dates use the supplied zone,
including its winter/summer offset. Delta responses normalize dates to UTC
without mutating vendor state. Windows timezone names, ambiguous/nonexistent
local times and unsupported query options remain explicit model limitations;
refusal does not claim Graph rejects those cases. Series expansion is UTC-only
and occurrence ids are `<masterId>_<compact ISO slot>`, where real Graph uses
opaque ids — resolve instances through `seriesMasterId`, never by parsing an id. The separate
legacy event-list filter still models UTC values only.
It reports deletions for previously tracked events; it does not reproduce Graph's
optional tombstones for unrelated changes outside the window. Tokens are bound
to the OAuth client, but the single-mailbox model does not establish Entra user
or permission parity. Named calendars are not implemented. Alga's calendar
subscription code still requires HTTPS: provide a trusted test callback endpoint
instead of disabling that check. Browser configuration, callback persistence and
worker synchronization require their own full application journey.

Protocol references: [Graph dateTimeTimeZone](https://learn.microsoft.com/en-us/graph/api/resources/datetimetimezone?view=graph-rest-1.0) and [Microsoft calendar-view delta](https://learn.microsoft.com/en-us/graph/api/event-delta?view=graph-rest-1.0).

### Google Calendar synchronization

The Google adapter honours `GOOGLE_CALENDAR_API_ROOT_URL` (and
`GOOGLE_OAUTH_TOKEN_URL`), so no adapter change is needed to point it here. The
emulator serves `calendar/v3` as the googleapis client calls it: calendar
metadata and `calendarList`, `events.list`, `events.get/insert/patch/put/delete`,
`events.instances`, `events.watch` and `channels.stop`, plus the OAuth token
refresh on `/token` (JSON or form-encoded).

`events.list` models the parts incremental sync depends on: `singleEvents`
true/false, `timeMin`/`timeMax`, `showDeleted`, `maxResults` with
`pageToken`/`nextPageToken`, and `nextSyncToken` — an incremental round returns
only the events whose version changed plus cancelled tombstones, and an expired
token answers `410 fullSyncRequired` (arm it with the `expire-sync-tokens`
action). With `singleEvents=true` a series master is expanded into instances
with ids `<masterId>_<YYYYMMDDTHHMMSSZ>` (`<masterId>_<YYYYMMDD>` for an all-day
series), each carrying `recurringEventId` and `originalStartTime` and no
`recurrence`; the master itself only appears with `singleEvents=false`. Series
are expanded in the master's own `start.timeZone`, so a 10:15 America/New_York
series alternates 14:15Z and 15:15Z across DST, exactly as production did.

An unbounded series is capped by instance count — default 730, Google's observed
answer for the production case — and `seed/expansion-cap` changes it. Deleting
or `seed/cancel-occurrence`-ing one instance cancels that occurrence (it then
lists only with `showDeleted=true`, as a tombstone); patching one materializes it
as a stored exception that keeps its original slot; `EXDATE` lines in the
master's `recurrence[]` are honoured; and a `<base>_R<timestamp>` split master is
an ordinary separate master whose instances point at it.

Contract checks live in `google-calendar/tests/contracts/events.ts` and run
against the real HTTP responses in `google-calendar/tests/calendar.test.ts`.
Limits: one primary calendar, no push-notification delivery (channels are
recorded, not called back), no attendee/ACL semantics, and no reminders.

### Teams meetings and recordings

The msgraph emulator also serves the meetings surface the Teams integration uses:
calendar events (`POST/PATCH/DELETE /users/{upn}/events`, an `isOnlineMeeting`
event auto-creates an online meeting with a join URL), `onlineMeetings`
(creation probe, join-URL `$filter` resolution), recordings/transcripts lists
and `/content` endpoints, and `getAllRecordings`/`getAllTranscripts`
subscriptions with Graph-style change notifications.

The app reaches it through the same `TEAMS_EMULATOR_MODE` gate (the meetings
module resolves Graph URLs via `getMicrosoftGraphBaseUrl()`), plus one extra
var so the artifact webhook is reachable from inside the container — plain
http is accepted only while the emulator gate is on:

```
TEAMS_RECORDINGS_WEBHOOK_URL=http://host.docker.internal:3000/api/teams/webhooks/recordings
```

The subscription + artifact loop, end to end:

```bash
# The app's own renewal job creates both artifact subscriptions against the
# emulator (validation handshake included). Locally on pg-boss, enqueue it:
#   INSERT INTO pgboss.job (name, data) VALUES
#     ('renew-teams-meeting-artifact-subscriptions', '{"tenantId":"<tenant>"}');
# (`teams_integrations` must be active with default_meeting_organizer_upn set.)

# A meeting the app knows about, then a recording landing on it:
algasim seed msgraph meeting -p '{"organizerUserId":"organizer@example.test","subject":"Standup"}'
algasim seed msgraph meeting-recording -p '{"meetingId":"<id from above>"}'
algasim seed msgraph meeting-transcript -p '{"meetingId":"<id>"}'

algasim state msgraph online-meetings       # meetings + artifact inventory
algasim state msgraph subscriptions         # who is listening
```

`meeting-recording`/`meeting-transcript` return the webhook delivery status
inline. For the app to fetch-and-persist, its `online_meetings` row must match
the emulator meeting id (`provider_meeting_id`) and have a `created_by` —
meetings created through the app get both automatically; a hand-planted row
needs them set. On success the meeting advances to `recording_ready`, with
recordings stored as files and transcripts as documents.

Microsoft has two tenant-wide transcript settings, and a real tenant starts with
both off. The emulator starts with both on; `teams-meeting-configuration` changes
them, with the names `Set-CsTeamsMeetingConfiguration` uses. `reset` turns them
on again:

```bash
# Microsoft refuses every transcript; recordings still arrive:
algasim action msgraph teams-meeting-configuration -p '{"enableGraphTranscriptAccess":false}'
# Run the sweep (locally on pg-boss):
#   INSERT INTO pgboss.job (name, data) VALUES
#     ('sweep-teams-online-meetings', '{"tenantId":"<tenant>"}');
# The recording is saved, the meeting stays `recording_pending` with
# error_code `transcript_access_disabled`, and Teams diagnostics names the setting.

# Turn it on and sweep again after the backoff, or press "Refresh recordings":
algasim action msgraph teams-meeting-configuration -p '{"enableGraphTranscriptAccess":true}'

# Transcripts without speaker names:
algasim action msgraph teams-meeting-configuration -p '{"enableAttributedTranscripts":false}'

algasim state msgraph teams-meeting-configuration
```

With access off, the transcript list, item and content requests answer 403
`GraphAccessToTranscriptsDisabled`, for meetings and for Teams Phone calls. With
speaker names off, only `text/vtt` content answers 403
`SpeakerAttributionNotAllowed`, and `Accept:
application/vnd.microsoft.graph.transcript+text` returns the text without names.
Asking for that type through `$format` answers 400; Microsoft documents only that
`$format` does not select it, so the status is an assumption.

### Teams Phone call records

The same msgraph emulator serves the telephony surface: a
`communications/callRecords` subscription, a `call-record` seeder that pushes a
Graph-style change notification, and
`GET /v1.0/communications/callRecords/{id}?$expand=sessions` returning the CDR
the adapter maps. The PSTN leg lives on the session endpoints
(`identity.phone.id`), which is what decides direction; `answered: false` seeds
a missed call (zero-length session with `failureInfo`).

Point the webhook at the app the same way the recordings one is pointed —
plain http is accepted only while the emulator gate is on:

```
TELEPHONY_CALLS_WEBHOOK_URL=http://host.docker.internal:3000/api/telephony/webhooks/teams-calls
```

The whole loop, end to end:

```bash
# The renewal job creates the callRecords subscription against the emulator.
# Locally on pg-boss, enqueue it:
#   INSERT INTO pgboss.job (name, data) VALUES
#     ('renew-telephony-call-subscriptions', '{"tenantId":"<tenant>"}');
# (`telephony_providers` must have an active teams-phone row.)

algasim seed msgraph call-record -p '{"direction":"inbound","callerNumber":"+15551234567","durationSeconds":180}'
algasim seed msgraph call-record -p '{"direction":"inbound","callerNumber":"+15557654321","answered":false}'

algasim state msgraph call-records    # seeded CDRs + notification delivery
```

A seeded call whose number matches a contact lands as a `Call` interaction on
that contact's timeline within one processing cycle. An unmatched or ambiguous
number stays in the ledger and shows up under Settings → Integrations →
Communication → Telephony, waiting to be resolved.

### Teams Phone call recordings and transcripts

Call artifacts do not live on an online meeting: Graph serves them from the ad
hoc call — enumerated ONLY via `getAllRecordings`/`getAllTranscripts` function
calls (`/v1.0/users/{id}/adhocCalls/getAllRecordings(userId=...,startDateTime=...,endDateTime=...)`,
items carry `callId`) and fetched by artifact id
(`.../adhocCalls/{callId}/{recordings,transcripts}/{artifactId}/content`).
There is no per-call artifact list in real Graph, and the emulator deliberately
refuses one — serving fictitious routes is how the Entra-sync class of bug got
validated locally. There is no change notification for call artifacts at all. The app therefore polls, and
the emulator has no deliveries to report — seed an artifact and it simply sits
there until the poll finds it:

```bash
algasim seed msgraph call-transcript -p '{"callId":"<callRecordId>"}'
algasim seed msgraph call-recording  -p '{"callId":"<callRecordId>"}'

algasim state msgraph call-records    # CDRs now carry their artifacts
```

The transcript is filed as a document on the matched client/contact and, when
the call is linked to a ticket and the AI Assistant add-on is active, summarized
onto that ticket. Recording bytes are only stored when the tenant turned on
recording downloads in the Teams settings.

### 3CX PBX and CRM engine

The `threecx` emulator plays both sides of the integration on port 4070.

**CRM engine (client).** The actions `crm-configure`, `crm-inbound-call`,
`crm-outbound-call`, `crm-search`, `crm-create-contact` and `crm-report-chat`
dial the AlgaPSA 3CX routes exactly as the PBX's CRM engine does — bearer key,
route paths from the shared constants, request bodies matching the template's
`[Variable]` posts — and record every request/response pair in the
`exchanges` state view.

**PBX (server).** AlgaPSA's own PBX client talks back to the same port:

| Route | Behaviour |
| --- | --- |
| `POST /connect/token` | Form body `client_id` / `client_secret` / `grant_type`; answers `{ access_token, expires_in: 3600, token_type }` for a seeded `pbx-app`, 401 otherwise. Tokens expire on the virtual clock |
| everything else | Requires `Authorization: Bearer <issued token>` (401 otherwise); `/xapi/*` needs the app's `xapi` capability and `/callcontrol*` its `callControl` one (403 otherwise) |
| `GET /xapi/v1/Defs` | The capability probe; `{ value: [{ Id: 1 }] }` |
| `GET /xapi/v1/Users` | Seeded extensions as `{ Id, Number, FirstName, LastName, EmailAddress, Enabled }` with `$select`, `$top`, `$skip` |
| `GET\|POST /xapi/v1/Contacts`, `GET\|PATCH\|DELETE /xapi/v1/Contacts(<id>)`, `POST /xapi/v1/Contacts/Pbx.DeleteContactsById` | The phonebook; `POST` answers 201 with the entity's `Id`, unknown ids answer 404 |
| `GET /xapi/v1/CallHistoryView` | Seeded `cdr-segment` rows with `$filter` (`SegmentStartTime ge … and SegmentStartTime le …`), `$orderby=SegmentStartTime asc\|desc`, `$top`, `$skip` |
| `GET /xapi/v1/Recordings` | Seeded recordings with `$filter` on `StartTime`, `$top`, `$skip` |
| `GET /xapi/v1/Recordings/Pbx.DownloadRecording(recId=<n>)` | Streams the seeded bytes (a short WAV header by default) as `audio/wav` |
| `POST /xapi/v1/Users/Pbx.MakeCall { dn, destination }`, `POST /callcontrol/<dn>/makecall { destination }` | Record the request in `makecalls`, create a `Dialing` participant and answer `{ finalstatus: 'Success', result: <participant> }` |
| `GET /callcontrol` | The extensions the app may observe (`[{ dn, type }]`) |
| `GET /callcontrol/<dn>/participants/<id>` | A live participant, or 404 |
| `ws://…/callcontrol/ws` | The call-control event feed. The handshake needs the same bearer header; each push is `{ sequence, event: { event_type, entity, attached_data } }` with `event_type` 0 for Upsert and 1 for Remove and `entity` the participant path above |

Seeds: `pbx-app { clientId, clientSecret, callControl?, xapi? }`,
`pbx-user { dn, email, firstName, lastName, enabled? }`,
`pbx-contact { FirstName, LastName, CompanyName, Email, PhoneNumber, Business, Business2, Mobile2, Home, Other, Tag, ContactType }`,
`cdr-segment { SegmentId?, SegmentStartTime, SegmentEndTime, CallTime, CallAnswered, SrcDn, SrcCallerNumber, SrcDisplayName, SrcExternal, DstDn, DstCallerNumber, DstDisplayName, DstExternal }`
and `recording { Id?, StartTime, EndTime, FromCallerNumber, ToCallerNumber, FromDn, ToDn, IsTranscribed, Transcription, Summary, RecordingUrl, bytesBase64? }`.

Call-control actions: `pbx-ring { dn, callerNumber, callerName?, did? }`
creates a `Ringing` participant and pushes an Upsert; `pbx-answer
{ participantId }` moves it to `Connected` with another Upsert; `pbx-hangup
{ participantId }` removes it and pushes a Remove.

State views: `exchanges`, `pbx-users`, `pbx-contacts`, `cdr-segments`,
`recordings`, `makecalls`, `participants`, `tokens` (masked).

Faults: `token-invalid` makes `/connect/token` answer 401 while armed (tokens
already issued keep working, so you can test refresh separately from use);
`ws-drop` closes every open WebSocket once at arm time — the next connect
succeeds, so it exercises the consumer's reconnect path.

Alga's PBX client only accepts an `https://` base URL unless
`THREECX_EMULATOR_MODE=true` is set on the server and Temporal worker (never in
production, where the flag is ignored). With it set, the walkthrough is:

```bash
algasim seed threecx pbx-app  -p '{"clientId":"alga","clientSecret":"alga-secret"}'
algasim seed threecx pbx-user -p '{"dn":"100","email":"<an Alga user email>","firstName":"Ada","lastName":"Lovelace"}'
# On the 3CX integration card: PBX base URL http://localhost:4070, client id/secret as seeded,
# then Test connection (both capabilities granted) and Sync extensions (100 maps to that user).
algasim action threecx pbx-ring -p '{"dn":"100","callerNumber":"+15550001111","callerName":"Caller"}'
algasim state  threecx participants
algasim action threecx pbx-hangup -p '{"participantId":1}'
```

Click-to-call from a ticket lands in `algasim state threecx makecalls`; call
history import reads whatever `cdr-segment` rows you seeded; phonebook push
shows up in `pbx-contacts`.

### Yeastar P-Series

The `yeastar` emulator plays both sides of the integration on port 4120.

**Open API (server).** AlgaPSA's PBX client dials these. Every route needs a
`User-Agent` header — the real PBX answers 403 without one — and everything
past the token endpoints needs `?access_token=<issued token>` on the query
string, never a header:

| Route | Behaviour |
| --- | --- |
| `POST /openapi/v1.0/get_token` | JSON body `username` / `password` (the API application's client id and secret); answers `{ errcode: 0, access_token, access_token_expire_time: 1800, refresh_token, refresh_token_expire_time: 86400 }` for a seeded `pbx-app`, `errcode 10003` otherwise. Tokens expire on the virtual clock, and a ninth valid token silently invalidates the oldest — the real cap, which is what breaks a worker that does not share the cache |
| `POST /openapi/v1.0/refresh_token` | Swaps a live `refresh_token` for a new pair; `errcode 10003` once it is expired or unknown, which is what sends the client back to `get_token` |
| `GET /openapi/v1.0/extension/list` | Seeded extensions as `{ number, email_addr, caller_id_name, status }` with `page` / `page_size` and `total_number` |
| `GET /openapi/v1.0/recording/download?file=<name>` | Answers `{ errcode: 0, file, download_resource_url }`; the URL is relative, exactly as the PBX returns it, and the caller appends its own token |
| `GET /openapi/v1.0/resource/fetch?file=<name>` | Streams the seeded bytes (a short WAV header by default) as `audio/wav`; `errcode 10006` for an unknown file |
| `POST /openapi/v1.0/call/dial` | Body `{ caller, callee }`; records the dial, answers `{ errcode: 0, call_id }`, `errcode 10006` when the calling extension is not seeded |

Yeastar's failure shape is HTTP 200 with a non-zero `errcode`, and that is what
the emulator returns — a client that only checks the status code sees success.

**Webhook Event Push (client).** The emulator posts to the app's Yeastar events
route with an `X-Signature` it computes over the exact bytes it sends, so the
app's signature check runs for real. Name the target first:

```bash
algasim action yeastar configure -p '{"baseUrl":"http://localhost:3000",
  "tenantSlug":"<the slug in the card s webhook URL>",
  "signingSecret":"<the secret you pasted into the card>"}'
```

Then `send-test-event` (the PBX Test button's `{"event":"test"}`, which flips
the card to **Verified**), `send-call-state { extension, memberStatus,
callId?, callerNumber?, callerName? }` (a 30011 Call Status Changed, with
`ALERT`/`RING` raising the incoming-call card, `ANSWER` connecting it and `BYE`
clearing it) and `send-call-end { callFrom, callTo, type?, status?,
callDuration?, talkDuration?, timeStart?, recording? }` (a 30012 Call End
Details, which journals the call and queues its recording). Every delivery,
its signature and the app's response status land in the `exchanges` state view.

Seeds: `pbx-app { clientId, clientSecret }`, `extension { number, email?,
callerIdName?, status? }` and `recording { file, callId?, timeStart?,
bytesBase64? }`.

State views: `config` (the push target, secret masked), `exchanges`,
`extensions`, `recordings`, `tokens` (masked, with the valid count the PBX caps
at eight) and `dials`.

Faults: `token-invalid` makes both token endpoints answer `errcode 10003` while
armed, while tokens already issued keep working — so a refusal during refresh
can be exercised separately from a refusal during use.

AlgaPSA's Yeastar client only accepts an `https://` base URL unless
`YEASTAR_EMULATOR_MODE=true` is set on the server and Temporal worker (never in
production, where the flag is ignored). With it set:

```bash
algasim seed yeastar pbx-app   -p '{"clientId":"algasim-yeastar","clientSecret":"algasim-yeastar-secret"}'
algasim seed yeastar extension -p '{"number":"1000","email":"<an Alga user email>","callerIdName":"Ada Byron"}'
# On the Yeastar card: PBX base URL http://localhost:4120, client id/secret as seeded,
# then Test connection — the extension map fills and 1000 maps to that user.
algasim action yeastar configure -p '{"baseUrl":"http://localhost:3000","tenantSlug":"…","signingSecret":"…"}'
algasim action yeastar send-call-state -p '{"extension":"1000","memberStatus":"ALERT","callerNumber":"+15550001111"}'
algasim action yeastar send-call-end   -p '{"callFrom":"+15550001111","callTo":"1000","type":"inbound","status":"ANSWERED","callDuration":60,"talkDuration":42}'
algasim state  yeastar exchanges
```

The whole walk, including the recording and the click-to-call leg, is the
`yeastar-call-journey` scenario; its `configure` step ships placeholders on
purpose, so nothing is ever posted at a host you did not name.

Click-to-call from a ticket lands in `algasim state yeastar dials`.

### Level

The `levelio` emulator on port 4080 covers both directions of the Level
integration.

**REST API (inbound).** Alga's `LevelIoApiClient` talks to it unmodified once
`LEVELIO_API_BASE_URL` points here. The key goes in the `Authorization` header
with no scheme prefix, as Level documents. A missing, unknown or
`Bearer`-prefixed key answers `401 {"error":"Access denied"}`.

| Route | Behaviour |
| --- | --- |
| `GET /v2/groups`, `GET /v2/groups/:id` | Groups with `parent_id`, `child_ids`, `device_count`, `descendent_device_count`. `parent_id=null` lists roots |
| `GET /v2/devices`, `GET /v2/devices/:id` | Filters `group_id` (`null` = ungrouped), `ancestor_group_id` (the group and everything below it), `tag_id`, `hostname`, `serial_number`. Detail sections (`operating_system`, `cpus`, `memory`, `disks`, `network_interfaces`, `motherboard`, `security`) appear only when their `include_*` flag is `true` |
| `GET /v2/alerts`, `GET /v2/alerts/:id` | Filters `device_id` and `status` (`active` / `resolved`) |
| `POST /v2/alerts/:id/resolve` | Resolves the alert and emits `alert_resolved` |
| `GET /v2/updates`, `GET /v2/updates/:id` | Filters `device_id`, `status` (`available` / `installed`), `category` |
| any other `/v2` route | `501` with `code: EmulatorUnsupportedOperation` |

Every list is cursor-paginated: `limit` 1–100 (default 20), `starting_after`
or `ending_before` an item id, `{ data, has_more }` back. Ids use Level's form,
unpadded base64 of `gid://level/<Type>/<n>`. An online device reports
`last_seen_at` as the current (virtual) time, as Level does. Use
`device-offline` to freeze it, which is what Alga's incremental device sync
filters on.

**Native webhooks (outbound).** `seed webhook` registers what a Level admin
sets up under Settings → Webhooks: a URL, an optional secret and the selected
event types (`alert_active`, `alert_resolved`, `device_created/updated/deleted`,
`group_created/updated/deleted`; all of them by default). Each delivery is a
JSON POST of `{ event_type, event_id, occurred_at, data }`. With a secret it
carries `X-Level-Signature: sha256=<hex HMAC-SHA256 of the raw body>`; without
one there is no signature header. There is no way to add other headers. A
non-2xx answer, a redirect, a network error or a 10-second timeout is a failed
delivery. Level then retries up to 3 times with exponential backoff and
jitter, starting at 2 minutes, and the `event_id` and bytes stay the same.
Retries run on the virtual clock: `clock advance 10m` and the background pump
(or `action levelio deliver-due-retries`) sends whatever is due.
`rerun-delivery { deliveryId }` is the request log's "Re-run request".

The lifecycle controls emit the matching events: the `group` and `device`
seeders, `update-group`, `delete-group`, `update-device`, `delete-device`,
`fire-alert` and `resolve-alert`. `device-checkin` and `device-offline` change
`last_seen_at` without a webhook.

**Automation HTTP Request action (outbound).** `seed automation` creates a
monitor automation: a URL, method, content type, header rows and a body, plus
optional automation `variables`, `alertNames` and `groupIds` filters and a
`retries` count. When `fire-alert` raises a matching alert, the action runs
for that device. URL, header keys and values, and body render
`{{level_device_id}}`, `{{level_group_name}}` and the rest of Level's
[system variables](https://docs.level.io/en/articles/11321970-system-variables).
A `{{token}}` that names no variable is sent as literal text. That is what
Level does in production: Alga's old `{{alert_id}}` template reached the route
unrendered. `run-automation` runs an action by hand.

```bash
algasim seed levelio group -p '{"name":"Acme Corp"}'
algasim seed levelio device -p '{"hostname":"WS-01","groupId":"<group id>"}'
algasim seed levelio webhook -p '{"url":"http://localhost:3000/api/webhooks/levelio?tenant=<tenant>","secret":"s3cret","eventTypes":["alert_active","alert_resolved"]}'
algasim action levelio fire-alert -p '{"deviceId":"<device id>","name":"CPU","severity":"critical"}'
algasim state levelio webhook-deliveries     # status, attempt, signature, response excerpt
algasim state levelio automation-runs        # rendered request + unresolved {{tokens}}
```

Faults: `rate-limit { remaining, retryAfterSeconds }` answers 429 with
`Retry-After`; `operation-fault { operation, status, remaining }` fails one
route (`"GET /v2/devices"`, `"*"` for all). The transport faults apply too.

State views: `config`, `groups`, `devices`, `alerts`, `updates`, `webhooks`
(secrets masked), `events`, `webhook-deliveries`, `pending-retries`,
`automations`, `automation-runs`, `operation-faults`.

Two scenarios reproduce the alert-ingestion failures seen in production on
2026-10-15. Both send to `http://localhost:4030/api/webhooks/levelio?tenant=algasim-tenant`
(webhook-sink) by default:

- `levelio-native-webhook-signed`: a native webhook with a secret. The route of
  that date accepts only `X-Alga-Webhook-Secret`, so every delivery is a 401.
- `levelio-automation-alga-template`: an automation posting the template Alga's
  settings screen handed out. Three different alerts arrive byte-identical, so
  the route records one alert and creates no ticket.

`retargetScenario` (exported by the package) rewrites those URLs.
[levelioEmulatorRoute.integration.test.ts](../../ee/server/src/__tests__/integration/levelioEmulatorRoute.integration.test.ts)
uses it to run both scenarios against the real route and database. The
failure assertions in that test describe the route as of 2026-10-15 and are
meant to flip to ticket-creation assertions once the route is fixed.

### Huntress

The `huntress` emulator on port 4090 serves the Huntress v1 API Alga's
`HuntressClient` polls. Auth is HTTP Basic:
`Authorization: Basic base64(algasim-huntress-key:algasim-huntress-secret)`.
A missing, malformed or unknown credential answers
`403 {"error":"There was an issue with your API credential or permissions."}` —
the status every documented operation declares.

| Route | Behaviour |
| --- | --- |
| `GET /v1/account` | `{ account: { id, name, subdomain, status, support_type, neighborhood_watch, billing_address, shipping_address } }` — note the documented wrapper |
| `GET /v1/organizations`, `GET /v1/organizations/:id` | Filters `name`, `key`; sort `id`/`created_at`/`updated_at`/`name`/`key`. The detail response is `OrganizationWithActualProductUsages`, so `actual_usages` (when seeded) appears there only |
| `GET /v1/agents`, `GET /v1/agents/:id` | Filters `organization_id`, `platform`, `hostname`, `os`, `version`; sort `id`/`created_at`/`updated_at`. `ipv4_address` is the primary entry of `ipv4_addresses` |
| `GET /v1/incident_reports`, `GET /v1/incident_reports/:id` | Filters `indicator_type`, `status`, `severity`, `platform`, `organization_id`, `agent_id`, `psa_ticket_eid`; sort `id`/`created_at`/`updated_at`. `remediations` carries the first 10 items plus `total_count`/`has_more`. A `draft` report is served by the by-id route only, as documented |
| `GET /v1/escalations`, `GET /v1/escalations/:id` | Filters `status`, `severity`, `subtype`, `organization_id`, `psa_ticket_eid`; sort `id`/`severity`/`due_at`/`created_at`/`updated_at`. The list serves `Escalation`; only the by-id route adds `entities` |
| `POST /v1/escalations/:id/resolution` | 201 `{ escalation, resolution_method: rule\|dismiss\|direct }`; 400 invalid parameters, 403 read-only credential, 409 already resolved, 422 not API-resolvable |
| any other `/v1` route | `501` with `code: EmulatorUnsupportedOperation` |

Every list is cursor-paginated: `limit` 1–500 (clamped, default 10), an opaque
`page_token`, and a `pagination` object whose `next_page_token` is `null` on the
last page (`next_page_url` only appears while another page exists). Ties on the
sort field break on `id`, so a `updated_at desc` walk never repeats or skips a
row — which is what Alga's `cursorWalk` depends on. Every mutation moves
`updated_at` on the virtual clock, so `clock advance` plus `touch-incident` is
the "updated but unchanged" path.

Seeders: `account`, `credential { key, secret, escalationsWrite }`,
`organization` (`count` seeds that many numbered organizations for multi-page
walks), `agent`, `incident` (with `remediations`), `escalation` (zero, one or
many `organization_ids`, `Agent`/`Identity` `entities`, `type`/`type_code`/
`subtype`, `due_at`, `api_resolvable`).

Actions: `configure` (credential pairs, account name/subdomain/status),
`update-incident` (status change: stamps `status_updated_at`, sets `closed_at`
for `closed`), `touch-incident` (bump `updated_at` only), `update-agent`,
`update-escalation` (status, add/remove/replace organizations, replace
entities), `resolve-escalation`, `delete-agent`, `delete-organization` (the
"host/org dropped off" paths that make a by-id call answer 404).

```bash
algasim seed huntress organization -p '{"name":"Acme Inc.","key":"acme"}'
algasim seed huntress agent -p '{"hostname":"laptop01","organization_id":1,"ipv4_address":"10.0.0.5"}'
algasim seed huntress incident -p '{"organization_id":1,"agent_id":1,"severity":"high","subject":"HIGH - Incident on laptop01"}'
algasim clock advance 1h
algasim action huntress update-incident -p '{"incidentId":1,"status":"closed"}'
algasim state huntress incidents            # including drafts the list endpoint hides
algasim state huntress auth-failures        # every 403, with method, path and reason
```

Faults: `rate-limit { remaining, retryAfterSeconds }` answers 429 with
`Retry-After` (Huntress limits every account to 60 requests/minute on a sliding
window); `operation-fault { operation, status, message, retryAfterSeconds,
remaining }` fails one operation (`"GET /v1/incident_reports"`, a trailing-`*`
prefix, or `"*"`). The transport faults apply too.

State views: `config` (secrets masked), `organizations`, `agents`, `incidents`,
`escalations`, `auth-failures`, `operation-faults`.

Two bundled scenarios: `huntress-incident-lifecycle` (the poll-twice
ticket-then-close walk: seed org/agent/incident, advance the clock, close the
incident) and `huntress-escalation-multi-org` (one escalation across two
organizations with `Agent` and `Identity` entities, moved to `overdue` and then
resolved). Wire-contract coverage lives in
[huntress/tests/](huntress/tests/); Alga's own client and poller run against
this emulator in
[huntressEmulatorApiClient.integration.test.ts](../../ee/server/src/__tests__/integration/huntressEmulatorApiClient.integration.test.ts)
and
[huntressEmulatorPoller.integration.test.ts](../../ee/server/src/__tests__/integration/huntressEmulatorPoller.integration.test.ts).

### Action1

The `action1` emulator on port 4110 serves the Action1 v3 API Alga's
`Action1ApiClient` calls, under `/api/3.0`. Auth is the documented
client-credentials grant: `POST /api/3.0/oauth2/token` with `client_id` and
`client_secret` (JSON or form encoded) returns a bearer valid 3600 s. A
missing, unknown, revoked or expired token answers `401`.

It is the only emulator that boots with a dataset: four organizations — one
left unmapped on purpose, for the **New client** path — and 25 endpoints
across Windows, Windows Server, macOS and Linux, some `Disconnected` with a
five-day-old `last_seen`, some `reboot_required`, some with critical missing
updates and vulnerabilities, each with installed software. A tester can connect
and map without a single control call. Ids are deterministic, so a restart does
not orphan the assets Alga already synced.

| Route | Behaviour |
| --- | --- |
| `GET /organizations`, `GET /organizations/:orgId` | `id`, `type`, `self`, `name`, `description` |
| `GET /endpoints/managed/:orgId` | `:orgId` may be `all`. Every field the mapper reads, `Yes`/`No` string booleans, `YYYY-MM-DD_HH-mm-ss` dates, `online_status` derived from `last_seen`. `missing_updates` and `vulnerabilities` appear **only** with `fields=*` or the named field |
| `GET /endpoints/managed/:orgId/:endpointId` | One endpoint; 404 when it is not in that organization |
| `GET /installed-software/:orgId/data/:endpointId` | Rows keyed by display name (`Name`, `Vendor`, `Version`, `Install Location`, …) |
| `POST …/remote-sessions`, `GET …/remote-sessions/:sessionId` | Windows only (Mac and Linux answer 400); `connected` flips to `yes` after two polls and the response then carries `remote_session` |
| `POST /automations/instances/:orgId` | Answers an unsigned body the way an ETP tenant does: 403 `ETP_SIGNATURE_REQUIRED`. Modeled for the signed-action phase; Alga never calls it |
| any other `/api/3.0` route | `501` with `code: EmulatorUnsupportedOperation` |

Every list is offset-paged — `from`/`limit` (1–200, default 100) in,
`{ items, total_items, limit, next_page?, prev_page? }` out — and an
out-of-range value answers 400 rather than being clamped.

```bash
algasim state  action1 organizations
algasim seed   action1 endpoint -p '{"organization_id":"<org id>","name":"WS-900","platform":"Windows"}'
algasim action action1 endpoint-offline -p '{"endpointId":"<id>","minutesAgo":2880}'
algasim action action1 set-patch-state -p '{"endpointId":"<id>","missing_updates":{"critical":3,"other":0}}'
algasim action action1 configure -p '{"requestsPerMinute":20,"tokenTtlSeconds":61}'
algasim state  action1 endpoints
```

Controls: `configure` (credentials, enterprise id, the requests-per-minute
ceiling with its `retry_after`, and the bearer lifetime), `revoke-tokens`, the
`organization` and `endpoint` seeders, `rename-organization`,
`remove-organization`, `endpoint-offline`/`endpoint-online`,
`set-reboot-required`, `set-patch-state`, `update-endpoint`,
`remove-endpoint`, and the `software` seeder.

Faults: `rate-limit` (429 with `details.retry_after` and `Retry-After`),
`operation-fault` (any operation, a trailing-`*` prefix or `*`),
`slow-listing`, `total-items-drift`, `duplicate-ids`, `malformed-page`,
`remote-session-stuck` and `remote-session-refused`. The transport faults apply
too.

State views: `config` (secret masked), `organizations`, `endpoints` (always
with their counts), `software`, `remote-sessions`, `automations`, `tokens`
(masked), `operation-faults`, `listing-faults`.

One bundled scenario, `action1-endpoint-lifecycle`, walks a single organization
from two healthy endpoints through an offline, reboot-required, unpatched and
vulnerable workstation and back to healthy. Wire-contract coverage lives in
[action1/tests/](action1/tests/); Alga's own client, service, device sync,
remote desktop and condition-alert fetcher run against this emulator in
[action1EmulatorApiClient.integration.test.ts](../../ee/server/src/__tests__/integration/action1EmulatorApiClient.integration.test.ts)
and
[action1EmulatorDeviceSync.integration.test.ts](../../ee/server/src/__tests__/integration/action1EmulatorDeviceSync.integration.test.ts).
Package detail, including the slot setup, is in
[action1/README.md](action1/README.md).

### Living with the emulator

Six ergonomics fixes that came out of using it in anger:

- **State survives restarts.** `--state-file <path>` (or `ALGASIM_STATE_FILE`)
  snapshots seeded state after every mutating control call and on shutdown, and
  restores it on boot. Compose sets it by default onto a named volume, so
  `docker compose restart algasim` no longer costs you the seed. The Bot
  Framework signing key is deliberately *not* part of the snapshot — the app
  caches the discovered JWKS, so restoring must not rotate it.
- **A default actor.** `algasim action msgraph configure -p '{"defaultActor":
  {"fromAadObjectId":"...","conversationId":"..."}}'` fills in the identity
  every `bot-activity` seed used to repeat. Explicit values still win.
- **Seed presets.** Every seeder in the console carries a preset row: fill the
  form, name it, hit **save form**, and **load** puts it straight back into the
  fields later (**load & seed** does both in one click). They are stored by
  `save-seed-preset` / `delete-seed-preset` and visible in the `seed-presets`
  state view, so the CLI and scenarios can reach the same payloads — no more
  copying a fiddly seed out of a state view by hand.
- **Adaptive Card preview.** The console renders card attachments found in any
  state view with a small vendored renderer — no CDN, so it works under the
  console's CSP.
- **Prefix faults.** `operation-fault` accepts a trailing `*`, e.g.
  `"POST /v3/conversations/x/activities/*"`, so reply paths with a
  server-generated activity id are targetable at all.
- **Scenario recording.** Start with `--record-scenario` (or
  `ALGASIM_RECORD_SCENARIO=true`) and `algasim recording` prints everything you
  did as a scenario document you can save and replay.

## Drive them

Every emulator exposes two surfaces: the **vendor surface** above, and a
uniform **control surface**. The CLI, the console, and test helpers are all
clients of the control surface, so anything one can do, all can.

```bash
alias algasim='node packages/emulators/host/dist/cli.js'

algasim catalog                                        # everything available
algasim seed qbo customer -p '{"name":"Acme Rockets"}'
algasim action msgraph expire-access-tokens
algasim arm qbo transport:error -p '{"status":503,"rate":0.5}'
algasim disarm qbo transport:error
algasim state webhook-sink requests
algasim clock advance 32d                              # virtual time: token expiry, billing periods
algasim reset msgraph                                  # state + all faults
algasim scenario run my-setup.yaml
```

The same operations over HTTP:

```
GET  /control/catalog
POST /control/:emulator/actions/:name        body = params
POST /control/:emulator/faults/:name/arm     body = params
POST /control/:emulator/faults/:name/disarm
GET  /control/:emulator/state/:view
GET  /control/:emulator/requests
POST /control/:emulator/seed/:name           body = params
POST /control/:emulator/reset
POST /control/clock/advance                  {"duration":"32d"}
POST /control/scenario                       body = scenario JSON
POST /control/scenarios/:name/run
```

### Request evidence

`GET /control/:emulator/requests` returns `{ ok: true, result: ... }` with
completed HTTP vendor requests, including injected transport failures. Records
contain a sequence number assigned on arrival, method, path, start time,
elapsed milliseconds, HTTP status, and whether the connection aborted. Query
strings, headers, and bodies are excluded. Use provider state views to verify
business effects such as created invoices or captured email.

For SMTP, `GET /control/smtp-sink/state/emails` returns received messages in
`result`, including `messageId`, `inReplyTo`, `references` and `attachments`.
Each attachment includes `filename`, `contentType`, `contentDisposition`,
`contentId`, byte `size` and `contentBase64`. Decode the base64 to compare exact
received bytes; match attachments by identity rather than MIME part order.
These values come from parsing the received SMTP message. Reset clears the
captured messages. The sink does not provide inbox/IMAP behavior.

History is in memory, in completion order, and retains the latest 1,000
completed requests by default (`EmulatorHost.requestHistoryLimit`, 1–10,000).
`dropped` reports evicted records; `inFlight` reports unfinished requests in
the current generation. `complete` is false while requests are in flight,
after truncation, or for non-HTTP protocols such as SMTP (`supported: false`).
A complete snapshot describes only traffic observed so far: tests must also
await the expected application outcome and assert the expected requests.

Reset clears history and increments `generation`, alongside resetting provider
state and faults. Responses from requests started before reset are excluded
from the new history. Reset does not cancel application jobs or outstanding
vendor operations; stop or drain those before reusing a provider for another
scenario. Request history is not restored from persisted provider snapshots.

Saved payment methods and corrections (refunds, disputes, late ACH returns,
application-fee refunds) are driven by seeders and actions; the
[Stripe README](stripe/README.md#controls-for-saved-methods-and-corrections)
lists them with the webhooks each one sends.

To exercise duplicate Stripe callback handling, use
`algasim action stripe redeliver-event -p '{"eventId":"evt_..."}'` with an ID
from the `events` state view. It sends the stored event again without creating
another payment intent or event. Each delivery receives a fresh signature
timestamp, independent of the event's creation time and virtual clock, and its
per-event/per-target attempt number appears in `webhook-deliveries`.

### Faults

Three tiers, so most failure modes cost nothing to support:

- **Transport** (`transport:latency`, `transport:error`, `transport:connection-reset`)
  come free with every HTTP emulator via host middleware.
- **Protocol** — token expiry and revocation actions on `msgraph` and `qbo`.
- **Domain** — emulator-specific, e.g. `msgraph` `operation-fault` (fail
  `"GET /me"` or `"POST /v3/conversations/{id}/activities"` N times, for
  Graph throttling and bot-connector failures; a trailing `*` matches by
  prefix), QBO stale SyncTokens produced by out-of-band
  `receive-payment`/`apply-credit` actions. QBO `rename-invoice` models a
  bookkeeper changing `DocNumber`; pass `realmId`, `invoiceId`, and `docNumber`
  to create invoice drift without changing the invoice identity or amount.
  Wire QBO timestamps follow the shared host clock so current-time CDC polls
  discover these edits. Pure in-process simulator tests retain their default
  deterministic logical clock.

### Scenarios

Xero's `select-organisation` action takes `xeroTenantId` for an already seeded
organisation and places it first in `/connections`, matching Alga's supported
default-connection selection. It retains the other organisations and their
records; selecting an unknown organisation fails without changing the order.
This control models the connection response, not a provider consent screen.

Declarative YAML that seeds, acts, arms, and advances the clock by registry
name — identical behavior from CI setup code, the CLI, and the console's run
button. See [suite/scenarios/](suite/scenarios/) for examples:

```yaml
name: delinquent-customer
steps:
  - seed: qbo/customer
    params: { name: Slowpay Inc }
  - seed: qbo/invoice
    params: { customerId: customer-1, amountCents: 90000 }
  - advance: 45d
  - arm: qbo/transport:latency
    params: { ms: 2000 }
```

### Virtual clock

All emulator time flows through one host clock. `algasim clock advance 2h`
expires OAuth tokens; `32d` crosses billing periods and subscription
expirations. Runs are reproducible: the host PRNG is seeded (`--seed`).

One deliberate exception: the JWT `seed msgraph bot-activity` signs is stamped
with wall time, because the app verifies it with jose against the real clock
(as real Microsoft does). Emulator state stays on the virtual clock, so the two
compose; `tokenAgeSeconds` is the knob for an intentionally expired one.

## Write an emulator

A package under `packages/emulators/<vendor>` exports an `EmulatorPackage`:

```ts
const myEmulator: EmulatorPackage<MyCore> = {
  id: 'vendor',
  displayName: 'Vendor',
  defaultPort: 40xx,
  createCore: (env) => new MyCore(env),   // pure state machine; time via env.clock
  wire(router, core) { /* the vendor's real HTTP routes */ },
  register(reg, core) { /* actions, faults, state views, seeders */ },
};
```

Rules that keep the suite coherent:

- **Core is pure.** No I/O, no wall time (`env.clock`), no `Math.random()`
  (`env.rng`). Unit tests inject the core directly at the service seam —
  billing's QBO tests are the model.
- **Controls are declarations.** One `reg.action(...)` with a zod schema and
  the CLI command, console form, and HTTP endpoint all exist. Never build
  client-side support for an emulator.
- **Wire is faithful.** Real routes, real auth handshakes, real error
  envelopes. If Alga needs an env override to reach the emulator, add it at
  the client (see `microsoftGraphEndpoints.ts` and `qboClientService.ts`).
- **Non-HTTP protocols** implement `serve()` instead of `wire()` (see
  `smtp-sink`).

Add the package to `SUITE_EMULATORS` in [suite/src/index.ts](suite/src/index.ts)
and to the `PACKAGES` list in [build-image.sh](build-image.sh).

### Xero OAuth application fixtures

After each emulator reset, seed `application` before starting OAuth. Confidential
applications require `type: "confidential"`, `clientId`, `clientSecret`, and an
array of exact `redirectUris`. Public applications use `type: "pkce"`, `clientId`
and `redirectUris`; authorization requires an S256 challenge and token exchange
requires its matching verifier. Token requests support form credentials or HTTP
Basic authentication. Invalid secrets, client/code identity and callback mismatches
are rejected without consuming a valid grant. Reset removes registrations and tokens.

The application seeder returns only client ID and type. It does not register a real
Xero application. After seeding organisations, call `set-connections` with
`{ clientId, xeroTenantIds }` to set the exact consent list for that application.
Seeded organisations are invisible to the vendor API until granted; the control
`organisations` view still lists all seeded organisations. An empty consent list
revokes access immediately, including for existing tokens. Invalid changes leave
existing consent intact. Reset clears consent. Live-provider drift checks remain
outside this emulator's current coverage.

### Stripe callback signature parity

The Stripe smoke suite verifies actual HTTP callback payloads and headers with
`stripe.webhooks.constructEvent`, using the same declared SDK range as the
application (`^19.1.0`, currently locked to 19.3.1). The SDK is an explicit
emulator test dependency. It replaces the test's local HMAC verifier and
checks delivery-time tolerance as well as signature bytes. The suite also
rejects payload whitespace changes, a wrong endpoint secret, and a correctly
signed but hour-old delivery. Historical event creation time remains distinct
from the fresh signature time when an event is redelivered.

Callback redirects are recorded as delivery failures without following their
Location. Actual HTTP tests cover 302 and 307 responses, verify that the redirect
destination receives no request, and confirm that another configured callback
still receives a correctly signed event. This follows
[Stripe's webhook HTTP status contract](https://docs.stripe.com/webhooks#fix-http-status-codes).

Reference: [Stripe webhook signature verification](https://docs.stripe.com/webhooks/signature),
reviewed 2026-09-08. This is callback authentication parity, not live sandbox
verification or validation of every Stripe event payload/API field.

### Stripe Connect accounts and onboarding

The Stripe emulator models Connect accounts (`/v1/accounts`, `/v1/account`,
`/v1/accounts/:id`, `/v1/accounts/:id/reject`, `/v1/accounts/:id/login_links`,
`/v1/accounts/:id/capabilities`), AccountLinks (`/v1/account_links` with
5-minute expiry, single-use URL consumption, `refresh_url` redirect on expiry or
reuse, and `account_update` restrictions when `controller.requirement_collection`
is `stripe`), and hosted Connect onboarding (`/connect/setup/c/:account/:token`)
with `account.updated` (including `event.account` and `data.previous_attributes`)
and `capability.updated` webhook delivery. Connect webhook endpoints respect
`connect: true` vs `connect: false` scoping. Control-plane helpers include
`seed/account`, `actions/update-account`, `actions/complete-account-link`,
`state/accounts`, and `state/account-links`.

### QBO token error contracts

The token endpoint `/oauth2/v1/tokens/bearer` returns OAuth `error` and
`error_description` fields for invalid client credentials, invalid grants,
and unsupported grant types. Accounting endpoints retain the distinct
`Fault.Error` envelope. Native HTTP cases verify both contracts so a local
export test cannot accidentally exercise accounting-error parsing for token
refresh failures.

Independent reference: [Intuit OAuth Ruby client documentation](https://developers.intuit.com/app/developer/qbo/docs/develop/sdks-and-samples-collections/ruby/oauth-ruby-client),
which demonstrates HTTP 400 with an `invalid_grant` OAuth error, and the
[Intuit OAuth JavaScript client](https://github.com/intuit/oauth-jsclient/blob/master/README.md),
reviewed 2026-09-08. Authorization-page behavior and live Intuit sandbox drift
remain outside these token-error checks.

### Xero accounting validation errors

Invoice and contact validation failures use the accounting error structure
from [Xero's published OpenAPI specification](https://github.com/XeroAPI/Xero-OpenAPI/blob/master/xero_accounting.yaml):
`ErrorNumber`, `Type`, `Message`, and per-element `ValidationErrors`. The wire
response does not substitute problem-detail fields for that accounting
contract. Tests exercise invalid item codes, archived accounts and a missing
contact name through HTTP. OAuth error objects keep their separate shape.
This checks representative rejection payloads; it does not claim live sandbox
verification, full batch-error semantics or complete Xero API coverage.

### Xero-assigned invoice numbers

An invoice created without `InvoiceNumber` takes the next number from the
organisation's sequence (`INV-0001` by default). `set-invoice-number-sequence
{ next, prefix?, padding? }` continues that sequence elsewhere, as a Xero user
would under Invoice settings, and `rename-invoice { invoiceId, invoiceNumber }`
changes a number the way a person editing the invoice in Xero would.
`clear-invoices { xeroTenantId? }` empties stored invoices without touching
applications, consent or tokens, so a demo can restart without reconnecting
Alga. An update
by `InvoiceID` without a number keeps the stored one.

`GET /Invoices?where=...` and `GET /Contacts?where=...` share one filter
parser (`xero/src/whereClause.ts`): `Field=="value"` and `Field!="value"`
(dotted paths allowed), combined with `AND`, `OR` and parentheses, with `\"`
escapes. That covers the `Type=="ACCREC" AND (Reference=="..." OR ...)` lookup
Alga makes before an unnumbered create. Anything outside the subset is
answered with 400 `QueryParseException` rather than matching everything. The
`invoice` seeder accepts `reference` and `status`, so an earlier attempt whose
response was lost can be staged.

`--state-file` persists Xero state (applications, consent, tokens,
organisations, invoices, contacts and the sequence), so a restarted simulator
keeps a connected Alga working.

### Xero refresh-token recovery and expiry

The token endpoint retains a rotated refresh token for a fixed 30-minute retry
window, allowing recovery when the first refresh response is lost. Repeated
use does not extend that deadline. Unused refresh tokens expire after 60 days;
newly issued tokens retain their own lifetime and client/scope binding.
`xero/tests/tokenLifecycle.test.ts` verifies recovery and expiry over HTTP with
an isolated emulator clock. These rules follow the
[Xero OAuth FAQ](https://developer.xero.com/faq/oauth2), reviewed 2026-09-08.
Refresh tokens are issued only when the granted scope includes `offline_access`;
code exchange no longer inserts implicit default scopes. This follows the
[Xero authorization flow](https://developer.xero.com/documentation/guides/oauth2/auth-flow/).
This covers token lifetime and offline-consent behavior, not live sandbox drift,
JWT signatures, or complete authorization-scope validation.

## Zoom Phone

Set `ZOOM_PHONE_EMULATOR_URL=http://127.0.0.1:4140` on the local EE app and job runner. In the Zoom Phone settings card use account ID `algasim-zoom`, client ID `algasim-client`, client secret `algasim-secret` and webhook token `algasim-webhook`. Seed extensions before connecting with `algasim seed zoom-phone user -p '{"extension":123,"email":"agent@example.org"}'`.

Use the card's event URL for the `validate` and `send` actions. The latter takes the Zoom event name and its payload object. For media, use the emulator origin visible to the worker. The following commands assume `EVENT_URL` is set to the copied URL.

```sh
algasim action zoom-phone validate -p "{\"url\":\"$EVENT_URL\"}"
algasim action zoom-phone send -p "{\"url\":\"$EVENT_URL\",\"event\":\"phone.voicemail_received\",\"object\":{\"id\":\"vm1\",\"call_id\":\"call1\",\"caller_number\":\"+12025550100\",\"download_url\":\"http://127.0.0.1:4140/audio/vm1\"}}"
```

The Playwright test uses `BASE_URL`, `ZOOM_PHONE_EMULATOR_URL` and `ALGASIM_CONTROL_URL` (the suite control origin). Run it against a dedicated EE test stack with a job worker.
