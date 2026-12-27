# Action1 integration (Enterprise)

Action1 connects with an API credential (client ID and client secret) and a
fixed region. Its organizations are mapped to Alga clients by hand, and the
endpoints of a mapped organization become assets on the shared RMM device-sync
schedule, together with their installed software. A technician can open an
Action1 remote desktop session for a Windows endpoint from the asset header,
the asset drawer or the ticket sidebar.

**Nothing in this integration has been exercised against a live Action1
tenant.** Everything below is implemented from Action1's public OpenAPI
specification (v3) and its API documentation, and exercised end to end against
the [Action1 emulator](../../packages/emulators/action1/README.md), which
serves that same documented contract. Emulator-verified is not
vendor-verified: the section "Verified versus assumed" lists what a first live
tenant still has to confirm. No customer credential, token, hostname or
endpoint data belongs in this repository or its fixtures.

## Implemented

- An Enterprise-only Action1 settings tile with a Community Edition stub.
- Region, client ID and client secret. The region is one of five fixed values,
  so credentials can only be sent to an Action1 origin; there is no free-form
  host. Both credentials are tenant secrets stored through the shared secret
  provider, and settings return only whether each is present.
- Organization discovery with explicit client mapping. Discovery never creates
  a client and never enables sync, and rediscovery refreshes names while
  keeping existing mappings. The shared client picker offers **Add new client**
  for an unmapped organization, pre-filled with the organization's name. The
  settings routes mount no quick-add provider, so the panel falls back to the
  client dialog itself rather than the composition seam's no-op.
  Re-pointing a mapped organization goes through the shared confirmation
  dialog that moves its assets.
- Device sync for every endpoint of every mapped organization, manually and on
  the shared device-sync schedule. One listing walk per run, grouped by
  organization; endpoints of unmapped organizations are discarded before any
  write; each organization ingests in its own transaction that re-checks its
  client under an advisory lock.
- Installed software: always for a single asset refresh, and by bounded
  rotation on a scheduled run (oldest first, never-synced endpoints first). A
  manual **Sync endpoints now** rotates a handful only, so the action answers
  inside the request budget (see below).
- Remote desktop for Windows endpoints, gated on asset update plus the shared
  `rmm:execute_command` permission. The session URL is validated as `https` on
  an `action1.com` host and is never stored or logged.
- Reboot, run script, deploy software and deploy update are **not**
  implemented. The v3 automation call exists, but Endpoint Takeover Prevention
  requires those commands to be signed with a human administrator's key, which
  Alga does not hold.
- Condition alert tickets. Action1 exposes no alerts API and no webhooks, so
  the four signals its own Jira and HaloPSA connectors derive are polled out of
  the endpoint listing instead: endpoint offline, reboot required, missing
  critical updates, critical vulnerabilities. Every signal is off by default
  and carries its own grace period (see below).
- Patch management in Alga means the missing-update and vulnerability counts on
  the asset (`pendingPatches` and `systemInfo.vulnerabilities`) plus the two
  patch signals. Both are read by the asset's **Security** tile, which shows
  pending patches and a vulnerabilities row ("3 critical +12 other"); the row
  stays empty for providers that report no counts. Deploying or approving
  updates is not offered, for the same ETP reason as reboot and run script.

## Setup

1. In Action1, open **Users & API Credentials** and create an API credential.
   The secret is shown once.
2. Give the credential a role with the least privilege this integration needs
   (below). Do **not** use Enterprise Admin.
3. In Alga: **Settings → Integrations → RMM → Action1**. Pick the region that
   matches your Action1 console URL, paste the client ID and secret, and save.
   Saving sends no request and leaves the integration inactive.
4. **Test connection.** A successful test (`GET /organizations?limit=1`) marks
   the integration active.
5. **Sync Organizations**, then map each organization to an Alga client.
6. **Sync endpoints now** for a first pass, then enable the device-sync
   schedule in the shared Device Sync panel. A manual sync imports every
   endpoint but refreshes installed software for only a few of them; the rest
   arrives from the schedule, from repeating the manual sync (it takes the
   oldest first, so repeats make progress), or at once from an asset's own
   **Refresh**.
7. Optionally turn on the condition signals under **Condition Alerts** and set
   their grace periods — saving them is what puts Action1 on the shared alert
   reconciliation schedule — then configure what they do in the alert
   automation panel below them.

### Recommended Action1 role

| Permission | Why |
|---|---|
| `view_endpoints` | Organization and endpoint listings, single-endpoint refresh |
| `view_installed_software` | Software inventory |
| `remote_connect` | Starting a remote desktop session |
| `view_vulnerabilities` | Only needed for the missing-update and vulnerability counts, and for the later alert phase |

Nothing is written back to Action1: no endpoint is renamed, no organization is
created, no update is approved. The integration makes no call that requires an
ETP signature.

Action1 logs every API call and remote connect in its own audit trail under the
API credential, not under the technician. Alga therefore records who requested
a remote session (tenant, user, asset and endpoint) in its server log; the
session URL itself is deliberately not recorded.

### Region to origin

| Region | Origin |
|---|---|
| North America | `https://app.action1.com` |
| North America 2 | `https://app.na-2.action1.com` |
| Europe | `https://app.eu.action1.com` |
| United Kingdom | `https://app.uk.action1.com` |
| Australia | `https://app.au.action1.com` |

All requests go to `/api/3.0` on that origin. The region cannot change once any
organization has been discovered and mapped — use a separate environment
instead.

## Runtime boundary

Opening the settings page only reads Alga's local configuration. Saving
credentials makes no request and leaves the integration inactive. A successful
connection test activates it but enables no schedule. The shared scheduler runs
only when the integration is active and `rmm_integrations.settings.deviceSync`
is enabled. A failed run throws, so the delta cursor does not advance over the
window it missed.

A device missing from a listing is left alone: absence is never treated as
deletion. A listing walk that cannot be proved complete (a moving
`total_items`, a repeated id, a page that fails to parse) writes nothing. The
walk asks for 100 items a page and advances its offset by however many actually
arrive, so a deployment whose Action1 serves smaller pages is still read in
full — the maximum `limit` Action1 honours is undocumented.

Tunables live in `rmm_integrations.settings.action1`:

| Setting | Default | Effect |
|---|---|---|
| `requestsPerMinute` | 20, clamped to 5–30 | Client-side request ceiling |
| `softwarePerRun` | 50 | Endpoints whose software a scheduled run pulls |
| `includePatchCounts` | `true` | Whether listings request missing-update and vulnerability counts |
| `consoleDeepLinkFallback` | `false` | Return the console deep link instead of starting a session |
| `alerts.<SIGNAL>.enabled` | `false` | Whether a condition signal is polled at all (edited from the settings card) |
| `alerts.<SIGNAL>.graceMinutes` | 1440 / 4320 / 0 / 0 | How long a condition must hold before a ticket opens (edited from the settings card) |

The `alerts` block is edited from the settings card; the four above it have no
screen yet and are edited in the `rmm_integrations.settings` JSON column.
`includePatchCounts` is the one to know about, because it is the switch that
sends the still-unverified `fields=*` query on listings; turn it off for a
tenant whose Action1 rejects it — and note that doing so also silences the
missing-update and vulnerability signals, which have no counts to read without
it.

A per-organization listing that fails is reported and the remaining
organizations still sync, but the run is recorded as failed so the scheduler
does not advance its cursor past the organization it missed. A run where no
listing at all succeeds writes nothing. The one exception is an organization
that no longer exists in Action1: its mapping is kept (its assets are still the
client's) and its permanent `404` contributes no endpoints without failing the
run, which would otherwise wedge every scheduled sync.

## Rate limiting

Action1 recommends staying under **30 requests per minute per enterprise**,
counted across all API endpoints and shared with everything else the customer
runs against the API (Action1's own Jira or HaloPSA connector, scripts). The
client therefore:

- throttles itself to `requestsPerMinute` (default 20), dispatching one request
  per slot. One client is held per tenant for the life of the process, keyed on
  the region, the saved configuration and the credentials, so a device sync, an
  alert poll and a technician's refresh share one bearer token and one request
  budget instead of each counting from zero. The web server and the job worker
  are separate processes and hold one each, which is why the default sits below
  the ceiling rather than on it. Rotating the secret or changing the region
  builds a new client on the next call;
- schedules interactive work (a connection test, a remote session, a single
  asset refresh) ahead of queued background sync requests, while still counting
  it against the ceiling;
- on HTTP 429 waits for `details.retry_after` or the `Retry-After` header,
  capped at 60 s, falling back to Action1's documented 2/4/8 s backoff, and
  retries a bounded number of times. A rate-limited sync is retried, not
  failed;
- prefers one `/endpoints/managed/all` walk per run over one walk per
  organization, so 1,000 endpoints across 50 organizations cost about ten
  listing calls rather than fifty;
- never pulls software for every endpoint on every run. One call per endpoint
  would spend more than half an hour of the whole budget for 1,000 endpoints.

A manual **Sync endpoints now** is a request an admin waits on, so its cost is
bounded on purpose: the listing and the ingest run inline — ten listing calls,
about thirty seconds, for 1,000 endpoints at the default rate — and the
software rotation is capped at three endpoints instead of `softwarePerRun`,
which at 50 would have been at least 150 seconds of software calls on its own
and a proxy timeout for the admin. A scheduled run has no such deadline and
rotates the full `softwarePerRun`.

Hardening, as for the other RMM clients: HTTPS only, a fixed host allowlist
from the region enum, redirects disabled, bounded response size and request
time, and sanitized errors. No credential, token, response body or redirect
target reaches a thrown error, a log line or an asset's metadata.

## Condition alert tickets

Action1 has no alerts API, so Alga derives four conditions by polling the
endpoint listing on the shared alert-reconciliation schedule and hands them to
the same durable condition lifecycle UniFi uses. Each observation is one
endpoint, one signal; `reconcileConditionObservations` owns the trigger and
recovery transitions, and the resulting events go through the normal alert
rules, so boards, priorities, maintenance windows and auto-resolve behave
exactly as they do for a webhook-fed provider.

| Signal | Fails when | Default grace |
|---|---|---|
| `ENDPOINT_OFFLINE` | `status` is `Disconnected` or `Pending Uninstall` | 24 h, measured from `last_seen` |
| `REBOOT_REQUIRED` | `reboot_required` is `Yes` | 72 h, measured from Alga's first observation |
| `MISSING_CRITICAL_UPDATES` | `missing_updates.critical > 0` | none |
| `CRITICAL_VULNERABILITIES` | `vulnerabilities.critical > 0` | none |

Rules that hold for all four:

- Every signal is **off by default**: workstation-offline tickets are noise for
  most MSPs.
- The signals are the only control: there is no separate "alert polling"
  switch for Action1. Saving the signals with at least one enabled puts the
  integration on the shared `rmm-alert-reconciliation` schedule (15 minutes
  unless `settings.alertPolling.intervalMinutes` says otherwise), and turning
  the last one off retires that schedule again rather than leaving an empty
  poll running.
- **Check conditions now** runs one cycle immediately — the same cycle the
  schedule runs — so you can see what a signal finds without waiting a quarter
  of an hour. It reports how many tickets it opened and resolved, and, apart
  from those, how many conditions it recorded with no ticket.
- A condition that no alert rule matches is recorded as an alert without a
  ticket, exactly as it is for every other provider. Because a derived
  condition does not fire again until it recovers and breaks anew, **Check
  conditions now** is also the retry: it re-offers every outage whose alert
  has no ticket, so writing the rule afterwards and running the check once
  opens the tickets. The schedule deliberately does not re-offer — it would
  re-walk the same unticketed conditions every 15 minutes forever.
- Only mapped organizations are a scope. An endpoint in an unmapped
  organization never produces an observation, so it can never open or close
  anything.
- A listing that failed — the whole walk or one organization in the
  per-organization fallback — contributes no evidence for that scope. Nothing
  opens and nothing resolves on a failed or partial poll.
- Recovery is the next listing reporting the endpoint healthy; there is no
  outbound reset call, because there is nothing at Action1 to reset. The alert
  rule editor therefore hides its "Reset alert when ticket is closed" switch
  for Action1, as it does for UniFi, rather than offer a control that would do
  nothing.
- Only `ENDPOINT_OFFLINE` has a provider-side start time (`last_seen`). The
  other three measure their grace from Alga's first observation, so lowering a
  grace period takes effect on the next poll while raising one does not
  retroactively close an open ticket.
- The two patch signals need the counts, which only arrive when
  `includePatchCounts` is on.

Failed automations — the fifth signal Action1's HaloPSA connector offers — and
per-CVE tickets need extra fan-out calls and are not derived.

## Endpoint field mapping

| Alga field | Action1 source |
|---|---|
| `externalDeviceId` | `id` |
| `externalScopeId` | `organization_id` |
| `displayName` | `name`, falling back to `device_name` |
| `serialNumber` | `serial` (an existing value is preserved when absent) |
| `assetType` | `server` when the OS or platform mentions "Server"; `workstation` for other Windows and Mac endpoints; otherwise unknown, preserving any existing type |
| `agentStatus` / `lifecycleState` | `Connected` → online/active; `Disconnected` and `Pending Uninstall` → offline |
| `lastSeenAt` | `last_seen` |
| `extension.manufacturer` | `manufacturer` |
| `extension.osType` / `osVersion` | `platform` (the family) and `OS` (the build string); either one stands in for the other when it is missing |
| `extension.lanIp` | `address` |
| `extension.currentUser` | `user` (drives contact assignment when the mapping's mode is auto) |
| `extension.lastRebootAt` | `last_boot_time` |
| `extension.agentVersion` | `agent_version` |
| `extension.cpuModel` | `CPU_name` |
| `extension.ramGb` | parsed from the `RAM` summary string; unset when unparseable |
| `extension.pendingPatches` | `missing_updates.critical + other`, only when counts were requested |
| `extension.systemInfo` | selected fields only: `MAC`, `architecture`, `disk`, `reboot_required`, `vulnerabilities`, `custom` |

Action1 has no model field, and reports RAM and disk as human summary strings
("16Gb", "954Gb SSD"), so Action1 assets are thinner than NinjaOne or Datto
assets. The disk summary is kept verbatim in `systemInfo` rather than guessed
into typed storage rows.

"Incremental" is the same listing walk with ingest skipped for endpoints last
seen before the cursor whose stored sync hash is unchanged. Action1 has no
server-side delta and no "changed since" filter.

## Remote desktop

`POST /endpoints/managed/{orgId}/{endpointId}/remote-sessions` with
`connection_type: "assistance"`, then the session is polled until
`connected = yes` or a 30-second timeout, and its `remote_session` URL is
returned. The URL is passed to the browser only when it is `https` on an
`action1.com` host, and it is never persisted.

Remote desktop is offered only for Windows endpoints — Action1 states Mac and
Linux endpoints are not supported — and the decision is made from what the last
sync stored, so opening the Remote Access menu costs no API call.

If the session does not come up, Alga returns a console deep link instead:
`{regionOrigin}/console/endpoints?limit=20&from=0&org={orgId}&filter={endpointName}`.
That covers both ways it can fail to come up — Action1 refusing to start it
(HTTP 401/403, which is what both a missing `remote_connect` permission and an
ETP signature requirement look like) and an agent that never answers within
the 30-second poll budget, which is what an endpoint asleep or offline since
the last sync looks like. A session URL that is present but untrusted is a
different matter and is refused outright rather than swapped for the link.
The filter is the name Action1 reported at the last sync, stored on the asset's
external mapping, so renaming the asset in Alga does not break the link; the
Alga asset name is used only when no synced name is on file yet.
That is the link format Action1's own connectors generate; the technician lands
on the endpoint and starts the session from the console. Setting
`settings.action1.consoleDeepLinkFallback` to `true` makes the deep link the
only behaviour, for a tenant where the session URL turns out to be unusable.

## Verified versus assumed

### Verified against the emulator only, not against live Action1

Every behaviour in this document is exercised end to end against
[`packages/emulators/action1`](../../packages/emulators/action1/README.md),
which implements Action1's documented v3 contract and nothing more. That proves
Alga's side of the contract — connect, discovery, mapping, device sync and its
fallbacks, the schedule, software rotation, patch counts, remote desktop and
both of its fallbacks, the four condition signals, rate limiting and error
sanitization — against a server that answers the way the specification says
Action1 does. It does **not** prove that Action1 answers that way. Treat every
row in the "assumed" list below as unconfirmed until a live tenant says
otherwise, and treat a green emulator suite as evidence about Alga, not about
Action1.

The suites are
`ee/server/src/__tests__/integration/action1EmulatorApiClient.integration.test.ts`,
`ee/server/src/__tests__/integration/action1EmulatorDeviceSync.integration.test.ts`
and `packages/emulators/action1/tests/rest.test.ts`.

### Verified against primary sources

Action1's OpenAPI v3 specification, API documentation, product documentation
and its own open-source connectors:

- the five regional origins and the `/api/3.0` prefix;
- `POST /oauth2/token` with `client_id` and `client_secret`, a bearer token and
  `expires_in` of 3600;
- `GET /organizations` returning `id`, `name` and `description` only;
- `GET /endpoints/managed/{orgId}` with `from`/`limit` paging, the
  `items`/`total_items`/`next_page` envelope, and the endpoint fields in the
  table above;
- `GET /installed-software/{orgId}/data/{endpointId}` returning rows keyed by
  display name (`Name`, `Vendor`, `Version`, …);
- the remote-session create/poll pair and the `remote_session` URL field;
- the absence of any alert resource and of webhooks anywhere in the
  specification, the API documentation or the 2023–2026 release notes;
- the 30-requests-per-minute recommendation and the 429 `retry_after` shape;
- that many booleans are the strings `Yes`/`No`, in either casing.

Assumed, and to be confirmed on the first live tenant:

- **Token body encoding.** The authentication page shows form encoding and the
  specification declares JSON. The client posts a form body and retries once as
  JSON if the token endpoint rejects it with 400, 415 or 422.
- **`last_seen` timezone.** The format is `YYYY-MM-DD_HH-mm-ss` with no stated
  timezone; it is parsed as UTC.
- **`GET /endpoints/managed/all`.** Assumed to return every organization's
  endpoints with `organization_id` populated. When the response carries no
  organization ids, the sync falls back to one walk per mapped organization.
- **Maximum `limit`.** The walk asks for 100, the value Action1's own Halo
  connector uses; PSAction1 caps at 200. The real maximum is undocumented, so
  the walk never assumes it got the page size it asked for: it advances its
  offset by the number of items that arrived and stops on an empty page, a
  missing `next_page` or `total_items` reached. The emulator's `maxPageSize`
  control serves short pages so that path is exercised.
- **Cost of the count fields.** The specification warns that
  `missing_updates` and `vulnerabilities` "take a lot more time to calculate
  (sometimes 10-20x longer)", hence the `includePatchCounts` switch. The real
  cost is unmeasured. The documentation and the specification also disagree on
  the field names.
- **The remote session URL.** Whether it opens for a technician who is not
  logged in to the Action1 console, and whether a session created by an API
  credential can be driven from a person's browser, is unknown — hence the
  console deep-link fallback.
- **ETP and remote sessions.** The documentation lists remote-session
  initiation as ETP-protected, but the v4 notes show no signed form for that
  call.
- **`current_ip`** in the remote-session request. The field is documented but
  its meaning is not; Alga does not send it.
- **API access on the free tier.** Nothing says the first 200 free endpoints
  exclude API access, and nothing says they include it.

## Pointing Alga at the emulator

`ACTION1_API_BASE_URL` is a deployment-level override, read from the server
environment only. When it is set, the token call, every API call and the
remote-session URL check go to that origin, plain http included. It is never
tenant input, never stored in `rmm_integrations` and never editable in the
settings UI, and the region select keeps working exactly as it does in
production; with the variable unset the only reachable hosts are the five fixed
https origins above. Use it for the emulator and for nothing else — see the
[emulator README](../../packages/emulators/action1/README.md) for the port, the
seeded credentials and the control surface.
