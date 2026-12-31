# Action1 RMM Integration (Enterprise)

- **Date:** 2026-12-04 (revised 2026-12-05)
- **Status:** Phases 1–3 implemented and verified end to end against the
  Action1 emulator (`packages/emulators/action1`); nothing verified against a
  live Action1 tenant
- **Provider id:** `action1`
- **Depends on:** PR #4620 (`integration/Xcitium`). Interacts with PR #4409 (NinjaOne Remote connection-type registry).

## Summary

Add Action1 as an Enterprise RMM provider: connect with API credentials, map
Action1 organizations to Alga clients, sync endpoints as assets on a schedule,
pull software inventory, launch Action1 remote desktop from the asset page, and
open condition-derived alert tickets. The alerts are derived by polling,
because Action1 exposes no alerts API and no webhooks.

Because nothing in the environment can answer as Action1, the integration ships
with an emulator (`packages/emulators/action1`) that serves Action1's documented
v3 contract, and every scenario is proved against it end to end.

Most of the work is a re-skin of the Xcitium integration (PR #4620) on top of
the shared RMM plumbing. Action1 is the easier target of the two: it has a
public OpenAPI spec, documented auth, and a free 200-endpoint tenant for
development.

## Problem

MSPs using Action1 for patching and endpoint management have no way to see
those endpoints in Alga, keep asset data current, or start a remote session
from a ticket or asset. Action1 itself ships ticketing connectors only for Jira
and HaloPSA, plus a ServiceNow CMDB import; a ConnectWise PSA connector is in
progress. No PSA today launches Action1 remote sessions or device actions.

## Goals

- An MSP admin connects Action1 with a client ID, client secret and region.
- Action1 organizations are discovered and mapped to Alga clients explicitly.
- Endpoints of mapped organizations become assets and stay current through the
  shared scheduled device sync.
- Installed software is ingested into the shared software inventory without
  exhausting Action1's API budget.
- A technician can open an Action1 remote desktop session from the asset
  header, asset drawer and ticket sidebar.
- (Later phase) Offline, reboot-required, missing-update and vulnerability
  conditions open and auto-resolve tickets through the shared alert pipeline.

## Non-goals

- Reboot, run script, deploy software or deploy update from Alga. The API
  exists, but Endpoint Takeover Prevention (ETP) requires these commands to be
  signed with a human admin's key. Revisit in phase 4.
- Writing anything back to Action1 (stamping asset ids on endpoints, creating
  organizations, approving updates, changing uptime-alert settings).
- A vulnerability data model. Alga has none; CVE data can only surface as
  tickets in phase 3.
- Parsing Action1 alert emails.
- A Community Edition implementation. CE gets stubs only, as for Xcitium.
- Deploying or approving updates. "Patch management" in Alga means the
  missing-update and vulnerability counts on the asset plus the two patch
  alert signals; acting on them needs an ETP signing key Alga must not hold.
- Supporting more than one Action1 enterprise per Alga tenant.

## Users and primary flows

### MSP admin

1. Integrations → RMM → Action1.
2. Pick a region, enter the client ID and client secret, save.
3. Test connection. Success marks the integration active.
4. Discover organizations. Map each to an existing client, or use **Add new
   client** from the picker (pre-filled with the organization name).
5. Run a device sync, then enable the shared device-sync schedule.

### Technician

1. Open an asset synced from Action1 (or a ticket linked to it).
2. Remote Access → Remote Desktop. A new tab opens on the Action1 session.
3. Refresh the asset on demand to pull the latest inventory and software.

## What Action1 exposes

Sources: Action1's public OpenAPI spec (v3, 97 paths, embedded in
`https://app.action1.com/apidocs/`), the API documentation pages, the product
documentation, release notes, and Action1's own open-source connectors. Details
and source URLs are in `SCRATCHPAD.md`.

| Area | What exists | Caveats |
|---|---|---|
| Auth | `POST /oauth2/token` with `client_id` + `client_secret` returns a bearer token valid 3600 s | No OAuth scopes; access comes from the roles assigned to the API credential |
| Regions | `app.action1.com`, `app.na-2.action1.com`, `app.eu.action1.com`, `app.uk.action1.com`, `app.au.action1.com`, each under `/api/3.0` | v4 lives at `/api/4.0` on the same hosts; no public v4 spec |
| Tenancy | `GET /organizations` → `id`, `name`, `description` | No external-id field; Alga stores the mapping |
| Endpoints | `GET /endpoints/managed/{orgId}`, offset paging with `from` / `limit`, `next_page` link | No "changed since" filter. `orgId` may be `all` |
| Endpoint fields | `name`, `device_name`, `serial`, `manufacturer`, `OS`, `platform`, `architecture`, `address`, `MAC`, `user`, `last_seen`, `last_boot_time`, `status`, `reboot_required`, `agent_version`, `CPU_name`, `RAM`, `disk`, `missing_updates{critical,other}`, `vulnerabilities{critical,other}`, `custom[]` | No model field. `RAM` and `disk` are summary strings. Update and vulnerability counts need `fields=` and are documented as 10–20× slower |
| Software | `GET /installed-software/{orgId}/data/{endpointId}` → `Name`, `Vendor`, `Version`, `Install Date`, … | One call per endpoint |
| Remote desktop | `POST /endpoints/managed/{orgId}/{endpointId}/remote-sessions`, then poll `GET …/{sessionId}` until `connected = yes`; response carries a `remote_session` https URL | Windows only. Needs the `remote_connect` permission. Listed as ETP-protected |
| Alerts | None in the API | Email only, to Action1 users |
| Webhooks | None | Action1's own Jira and HaloPSA connectors poll on a schedule |
| Rate limit | Recommended under 30 requests per minute per enterprise, across all endpoints; HTTP 429 with `retry_after` | Shared with the customer's other integrations |
| Actions | `POST /automations/instances/{orgId}` (reboot, run script, deploy) | Must be signed under ETP |
| Dev tenant | First 200 endpoints free with no feature limits | New accounts will have ETP mandatory |

## Reuse map

| Piece | Reuse | New for Action1 |
|---|---|---|
| Settings tile and server actions | `XcitiumIntegrationSettings.tsx`, `xcitiumActions.ts` (auth, tier gate, permission gate, advisory-locked credential save) | Region select instead of a host field; two secrets instead of one |
| HTTP client hardening | `xcitiumApiClient.ts` (HTTPS only, redirects disabled, size and time limits, sanitized errors) | Fixed regional host allowlist, token fetch, request throttle, 429 handling |
| Token cache | Datto client's in-memory token + optional store, drop-only-the-failed-token invalidation | Re-request with the secret near expiry; do not persist the refresh token |
| Organization discovery and mapping | `discoverXcitiumCompanies`, `rmm_organization_mappings`, `RmmOrganizationClientChangeDialog`, `QuickAddClient.initialClientName` | Near copy, except that the settings routes mount no quick-add provider, so the panel renders `QuickAddClient` itself when the render seam returns nothing |
| Asset ingestion | `ingestNormalizedRmmDeviceSnapshot`, `applyRmmSignedInUserAssignment` | `mapAction1Endpoint` |
| Scheduled refresh | `rmm-device-sync` job, `RmmDeviceSyncSettings`, schedule reconciler | One `deviceSyncStrategy.ts`, two list entries |
| Software inventory | `shared/rmm/softwareInventory.ts` (`syncAssetSoftwareList`), extracted by #4620 | Budgeted rotation |
| Remote desktop | `RmmAssetDeviceActions.remoteControlTypes` / `remoteControlUrl`, `RemoteAccessButton`, `rmm:execute_command` gate | Start session, poll, validate URL |
| Alert tickets (phase 3) | `reconcileConditionObservations` and the `rmm-alert-reconciliation` job, as UniFi uses them | Observation builder for four signals; an opt-in re-offer of outages recorded with no ticket |
| Provider registration | The hand-maintained lists the Xcitium PR touches | Mechanical; listed under Requirements |

Not reusable: the Xcitium alert seam (`alertAdapter.ts`, `alertIngestion.ts`,
`securityAlerts.ts`) models provider-emitted alerts. Action1 emits none, so the
observation-derived path is the right one.

## Design

### Module layout

```
ee/server/src/lib/integrations/action1/
  action1ApiClient.ts      token, throttle, paging, typed calls
  contracts.ts             zod schemas, secret names, regions, Action1Error
  mappers.ts               endpoint → NormalizedRmmExternalDeviceSnapshot
  service.ts               buildAction1Client, discovery, device sync, software rotation
  deviceSyncStrategy.ts    shared rmm-device-sync entry point
  assetDeviceActions.ts    refresh, remoteControlTypes, remoteControlUrl
  alerts/reconciliationFetcher.ts   (phase 3)
ee/server/src/lib/actions/integrations/action1Actions.ts
ee/server/src/components/settings/integrations/Action1IntegrationSettings.tsx
packages/ee/src/...        CE stubs for the settings component, strategy, actions, fetcher
docs/integrations/action1.md
```

### Connection and credentials

- Region is one of five fixed values. `rmm_integrations.instance_url` stores the
  regional origin; there is no free-form host, so credentials can only be sent
  to an Action1 host.
- **`ACTION1_API_BASE_URL`** is a deployment-level override of that origin,
  following the convention `LEVELIO_API_BASE_URL` and `HUNTRESS_API_BASE_URL`
  already set. When the server environment sets it, the token call, every API
  call and the remote-session URL check go to that origin, plain http included.
  It is read from the environment only: never tenant input, never stored in
  `rmm_integrations`, never shown or editable in the settings UI, and the
  region select is unchanged. With it unset — every production deployment —
  behaviour is exactly the five fixed https origins, redirects off, https-only
  session URL. It exists so the emulator can answer as Action1.
- `action1_client_id` and `action1_client_secret` are tenant secrets. Settings
  return only whether each is present.
- Saving makes no request and leaves the integration inactive. A successful
  connection test (`GET /organizations?limit=1`) marks it active. This matches
  Xcitium's runtime boundary.
- The region cannot change once organizations are mapped.
- The client fetches a token on demand, caches it until shortly before expiry,
  and on 401 drops only the failed token and retries once.

### Rate limiting

The API client owns a throttle: default 20 requests per minute, configurable in
`settings.action1.requestsPerMinute`, clamped to 5–30. On 429 it waits for
`retry_after` (falling back to exponential backoff) and retries a bounded number
of times. Interactive calls (connection test, remote session, single-asset
refresh) bypass the queue behind background sync but still count.

The client — and with it the throttle and the cached bearer token — is held per
tenant for the life of the process, keyed on the region, the saved
configuration and the credentials, so a device sync, an alert poll and a
technician's refresh share one budget rather than each counting from zero.
Rotating a secret or changing the region builds a new client on the next call.
The job worker and the web server are separate processes and hold one each,
which is why the default sits below the recommended ceiling.

A manual sync is a request someone waits on, so its inline cost is bounded: the
listing and the ingest run inline (about ten listing calls for 1,000
endpoints), and the software rotation is capped at
`ACTION1_INLINE_SOFTWARE_LIMIT` endpoints rather than `softwarePerRun`, whose
50 calls would be at least 150 seconds at the default rate. The remainder
arrives from the scheduled rotation, from a repeated manual sync (oldest
first), or at once from a single asset's refresh.

### Organization mapping

`GET /organizations` is paged into `rmm_organization_mappings` with
`external_organization_id = organization id`. Discovery never creates clients
and never enables sync. Rediscovery updates names and preserves mappings.
Changing a mapping's client goes through the existing
`moveRmmOrganizationAssets` confirmation dialog.

### Device sync

**Decision D1: sync every endpoint of every mapped organization.** Xcitium
imports only operator-selected devices because its API scoping was unverified.
Action1's organization boundary is documented and maps one-to-one to an MSP
customer, so the Datto/Level model fits. The Xcitium device browser is not
ported in phase 1. See Open questions.

- One listing walk per run. Prefer `GET /endpoints/managed/all` and group by
  `organization_id`; fall back to one walk per mapped organization if `all`
  misbehaves. Endpoints of unmapped organizations are discarded before any
  write.
- Validate the walk before writing: stable `total_items`, no duplicate ids,
  every page parsed. A partial walk writes nothing. The maximum `limit` is
  undocumented, so the walk advances `from` by the number of items it actually
  received and ends on an empty page, a missing `next_page` or `total_items`
  reached — a server that serves smaller pages than asked for is still read in
  full.
- "Incremental" means the same walk with ingest skipped for endpoints whose
  `last_seen` predates `since` and whose stored sync hash is unchanged. Action1
  has no server-side delta. Same trade-off Level.io documents.
- A device missing from a listing is left alone. Absence is never treated as
  deletion in phase 1.
- Each organization ingests in its own transaction, re-checking under lock that
  the mapping's client has not changed.

Endpoint mapping:

| Alga field | Action1 source | Notes |
|---|---|---|
| `externalDeviceId` | `id` | |
| `externalScopeId` | `organization_id` | |
| `displayName` | `name`, falling back to `device_name` | |
| `serialNumber` | `serial` | Preserve the existing value when absent |
| `assetType` | `OS` / `platform` | "Server" in OS → server; Windows or Mac → workstation; Linux → unknown, preserving any existing type |
| `agentStatus` / `lifecycleState` | `status` | Connected → online / active; Disconnected → offline / offline; Pending Uninstall → offline |
| `lastSeenAt` | `last_seen` | Format `YYYY-MM-DD_HH-mm-ss`; timezone to verify |
| `extension.manufacturer` | `manufacturer` | |
| `extension.model` | — | Not provided |
| `extension.osType` / `osVersion` | `OS`, `platform` | |
| `extension.lanIp` | `address` | |
| `extension.currentUser` | `user` | Drives contact auto-assignment when the mapping's mode is `auto` |
| `extension.lastRebootAt` | `last_boot_time` | |
| `extension.agentVersion` | `agent_version` | |
| `extension.cpuModel` | `CPU_name` | |
| `extension.ramGb` | `RAM` | Parse the summary string; leave unset when unparseable |
| `extension.pendingPatches` | `missing_updates.critical + other` | Only when counts were requested |
| `extension.systemInfo` | `MAC`, `architecture`, `disk`, `reboot_required`, `vulnerabilities`, `custom` | Selected fields only, never the raw payload |

Whether the scheduled walk requests update and vulnerability counts is a
setting (`settings.action1.includePatchCounts`, default on), because Action1
documents those fields as much slower.

### Software inventory

One call per endpoint cannot run for every device on every sync: 1,000
endpoints is more than 30 minutes of the whole budget. Instead:

- **On demand:** refreshing a single asset always pulls its software.
- **Rotation:** each scheduled run pulls software for at most N endpoints
  (`settings.action1.softwarePerRun`, default 50), oldest
  `softwareSyncedAt` first. The timestamp lives in the asset's
  `tenant_external_entity_mappings.metadata`.
- **First sync:** new assets enter the rotation with no timestamp, so they are
  picked first.

A software call that fails is counted and retried on a later run; it never
fails the device sync.

### Remote desktop

`action1AssetDeviceActions`:

- `remoteControlTypes` returns `['splashtop']` (the shared Remote Desktop slot)
  only when the asset is a Windows endpoint and the integration is usable. It
  reads local state only.
- `remoteControlUrl` resolves the asset's organization from the stored mapping,
  checks the asset's client still matches, calls
  `POST …/remote-sessions` with `connection_type: "assistance"`, polls the
  session until `connected = yes` or a 30 s timeout, and returns
  `remote_session`.
- The URL is returned only if it is `https:` on an `action1.com` host. It is
  never stored.
- Launch requires asset update plus `rmm:execute_command`, the same gate as
  Datto and Xcitium.
- `reboot` throws "not supported", as Xcitium's does.

**Fallback** whenever the session does not come up — a refusal (HTTP 401/403,
which is what a missing permission and an ETP signature requirement both look
like), an agent that never connects within the 30 s poll budget, or a tenant
where the session URL needs a console login (see Risks): return a console deep
link instead, `{regionOrigin}/console/endpoints?org={orgId}&filter={endpointName}`.
That is the link format Action1's own connectors generate. The technician lands
on the endpoint and starts the session there. A session URL that is present but
not a trusted Action1 URL is refused outright rather than swapped for the link.

### Alert tickets (phase 3)

An `action1AlertFetcher` registered with the shared reconciliation job. It lists
endpoints, builds one `ConditionObservation` per endpoint per enabled signal,
and hands them to `reconcileConditionObservations`, which owns trigger and
recovery transitions durably. No outbound reset adapter is registered; these
conditions clear themselves, so the shared rule editor lists `action1` in
`PROVIDERS_WITHOUT_ALERT_RESET` and hides its reset-alert-when-ticket-closes
switch — the treatment UniFi, the other derived-condition provider, gets.

| Condition key | Failing when | Default |
|---|---|---|
| `ENDPOINT_OFFLINE` | `status = Disconnected` for longer than the grace period | Off; grace 24 h |
| `REBOOT_REQUIRED` | `reboot_required = Yes` for longer than the grace period | Off; grace 72 h |
| `MISSING_CRITICAL_UPDATES` | `missing_updates.critical > 0` | Off |
| `CRITICAL_VULNERABILITIES` | `vulnerabilities.critical > 0` | Off |

Rules: `scopeKey` is the organization id and `subjectKey` the endpoint id. Only
mapped organizations produce observations. A failed or partial listing yields
`uncertain` evidence, never `healthy`. Signals are opt-in per integration
because workstation-offline tickets are noise for most MSPs.

The signals are also the only switch. Action1 gets no separate "alert polling"
card: `updateAction1AlertSettings` derives `settings.alertPolling.enabled` from
whether any signal is on and asks `reconcileRmmPollingSchedules` to converge,
so enabling a signal is all an admin does and clearing the last one retires the
schedule instead of leaving an empty poll behind. Both the schedule reconciler
and `rmmAlertReconciliationHandler` gate on that flag, so seeding it `false` at
connect (the Xcitium shape, correct there because Xcitium has no fetcher) would
otherwise make every signal permanently inert.

Failed automations and per-CVE tickets need extra fan-out calls and are left
out of the first cut.

### Device actions (phase 4, gated)

Not planned in detail. Preconditions: confirm whether unsigned v3
`POST /automations/instances` still runs on non-ETP tenants, and whether an API
credential can hold a signing key at all. If actions need a human admin's key
and passphrase, Alga should not hold them.

## Requirements

### Functional

- FR1. Connect, test and disconnect Action1 with region, client ID and secret.
- FR2. Discover organizations and map them to clients, including Add new client.
- FR3. Sync endpoints of mapped organizations into assets, manually and on the
  shared schedule.
- FR4. Ingest installed software on demand and by rotation.
- FR5. Launch remote desktop for Windows endpoints, permission-gated.
- FR6. Refresh a single asset from the asset page.
- FR7. (Phase 3) Derive condition alerts and route them through alert rules.

### Provider registration checklist

Each of these is edited by hand for a new provider (the Xcitium diff is the
reference):

- `RmmProvider` union in `packages/types/src/interfaces/asset.interfaces.ts`,
  `server/src/interfaces/asset.interfaces.tsx`,
  `ee/server/src/interfaces/rmm.interfaces.ts`, plus the typecheck test
- `packages/integrations/src/lib/rmm/providerRegistry.ts` (metadata, icon union)
- `RmmIntegrationsSetup.tsx` (icon style, dynamic import, component map)
- `packages/integrations/src/lib/rmm/assetDeviceActions.ts` (resolver case)
- `assetRmmActions.ts` (`canExecuteCommands`)
- `RemoteAccessButton.tsx` (`providerTypes`)
- `rmmProviderDisplay.ts`, `inboundActions.ts` (`KNOWN_RMM_PROVIDERS`),
  `reservedIntegrationTypes.ts`, `ticketCreator.ts` (`PROVIDER_LABELS`)
- `rmmAlertPollingHandlers.ts` (`RMM_DEVICE_SYNC_PROVIDERS`, strategy
  registration; phase 3 adds `RMM_ALERT_POLLING_PROVIDERS` and the fetcher)
- `RmmDeviceSyncSettings.tsx` (`DEVICE_SYNC_SUPPORTED_PROVIDERS`)
- CE stubs under `packages/ee/src`
- `msp/integrations` locale keys for `en`, eight translated locales and the two
  pseudo-locales; glossary entries

No database migration is expected. Xcitium needed none.

### Non-functional

- All queries carry the tenant in WHERE and JOIN clauses.
- Secrets, tokens and session URLs never reach logs, error messages or asset
  metadata.
- A sync of 1,000 endpoints across 50 organizations completes its listing in
  under 15 API calls when `all` works.
- No test requires a live Action1 tenant. The mocked unit suites need no
  database; the two emulator suites drive the real code over HTTP, and the
  device-sync one additionally uses the standard disposable migrated database.

## Security and permissions

- Settings actions: authenticated, `ADVANCED_ASSETS` tier, `system_settings`
  read or update.
- Remote desktop: asset update plus `rmm:execute_command`.
- Recommended Action1 role for the API credential: view endpoints, view
  installed software, remote connect; add view vulnerabilities for phase 3.
  Document this in `docs/integrations/action1.md`. Do not ask for Enterprise
  Admin.
- Action1 logs every API call and remote connect in its audit trail under the
  API credential, not the technician. Alga should record who launched a session.

## Risks

1. **Remote session URL may not be usable as-is.** Unknown whether it opens for
   a technician who is not logged in to the Action1 console, and whether a
   session created by an API credential can be driven from a person's browser.
   Mitigation: phase 0 test; console deep-link fallback.
2. **ETP may require a signature to start a remote session.** The docs list
   remote-session initiation as protected, but the v4 notes show no signed form
   for that call. ETP becomes mandatory for new Action1 customers. Mitigation:
   same fallback.
3. **Rate limit is shared and low.** A customer already running Action1's Jira
   connector or scripts shares the same 30 per minute. Mitigation: conservative
   default, 429 handling, software rotation, single `all` walk.
4. **API v4 transition.** No v3 sunset date is published. Read-only calls are
   unaffected by ETP, so phases 1 and 3 are low risk; phase 2 and 4 are exposed.
5. **Sparse hardware data.** No model, summary-string disk and RAM. Assets will
   be thinner than NinjaOne or Datto assets.
6. **Merge order.** This plan needs #4620's shared software module and
   `QuickAddClient` prefill. #4409 rewrites the connection-type lists in
   `RemoteAccessButton.tsx` and `assetDeviceActions.ts`; whichever lands second
   rebases.

## Phasing

| Phase | Scope | Exit |
|---|---|---|
| 0 | Free Action1 tenant, API credential, one Windows endpoint. Answer the open questions marked "live test" | Findings recorded in `SCRATCHPAD.md`; remote design confirmed or switched to the fallback |
| 1 | Connect, organization mapping, device sync, scheduled refresh, software inventory, single-asset refresh, docs, locales | **Shipped.** An MSP can keep Action1 assets current in Alga |
| 2 | Remote desktop | **Shipped.** A technician can start a session from an asset or ticket |
| 3 | Condition-derived alert tickets | **Shipped.** Registry flag `events: true` |
| 4 | Device actions | Not started; only if signing has a workable answer. The emulator already models the ETP refusal so it can be tested when it is |

Phases 1–3 ship together, with the emulator and its integration suites.
Phase 0 remains an operator action: the "assumed" list in
`docs/integrations/action1.md` is what a live tenant still has to confirm, and
that document names which behaviour is emulator-verified only.

## Open questions

Live test (phase 0):

1. Does the `remote_session` URL open without an Action1 console login?
2. Does starting a remote session require an ETP signature? What does the API
   return on an ETP tenant?
3. What is `current_ip` in the remote-session request, and is it required?
4. Does `GET /endpoints/managed/all` return every organization's endpoints with
   `organization_id` populated?
5. What is the real maximum `limit`, and where does 429 actually start?
6. Is `last_seen` UTC?
7. How much slower is the listing with update and vulnerability counts?
8. Do API credentials work on a free account?

Product:

9. D1: sync all endpoints of mapped organizations (recommended), or port the
   Xcitium device browser and import only selected devices?
10. Should phase 3 ship per-endpoint tickets only, or also grouped per-issue
    tickets as Action1's HaloPSA connector offers?
11. Is the console deep link acceptable as the shipped remote experience if the
    session URL does not work?

## Acceptance criteria

Phase 1:

- Saving credentials sends no request; a passing connection test activates the
  integration; settings never return the secret.
- Discovery lists organizations; mapping one to a client and syncing creates
  assets under that client with the fields in the mapping table.
- Endpoints of unmapped organizations are never written.
- A second sync creates no duplicates and updates changed fields.
- Enabling the device-sync schedule refreshes assets without manual action.
- Software appears on a refreshed asset; a scheduled run pulls software for no
  more than the configured number of endpoints.
- A 429 response is retried after `retry_after` and does not fail the sync.
- The tile is absent in Community Edition.

Phase 2:

- Remote Desktop appears only for Windows Action1 assets and only for users
  with `rmm:execute_command`.
- Clicking it opens an Action1 session (or the console deep link, if the
  fallback ships), and nothing about the session is persisted.

Phase 3:

- Each enabled signal opens one ticket per endpoint through alert rules, and
  the ticket auto-resolves on recovery when the rule allows it.
- A failed listing neither opens nor resolves anything.
- A condition that no rule matches is recorded without a ticket, says so in
  the on-demand check's result, and is re-offered by the next on-demand check
  so a rule written afterwards still opens the ticket.
