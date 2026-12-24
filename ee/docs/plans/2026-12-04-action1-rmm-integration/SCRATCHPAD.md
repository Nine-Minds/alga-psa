# Scratchpad — Action1 RMM integration

## How this started

Request (2026-12-04): investigate building an Action1 integration, reusing the
existing RMM integrations and the upcoming Xcitium integration with remote
control (PR #4620, branch `integration/Xcitium`).

Nothing here has been run against a live Action1 tenant. "Confirmed" below
means read in a primary source, not exercised.

## How the Action1 facts were obtained

- **OpenAPI spec.** `https://app.action1.com/apidocs/` is a Swagger UI page with
  the spec embedded in its JS bundle; there is no standalone JSON or YAML URL.
  The embedded object was converted to JSON by text transformation. Result:
  OpenAPI 3.1.0, `info.version` 3.1.0, 97 path items, v3 only. Spot-checked
  afterwards: the two `remote-sessions` paths are present, no path contains
  "alert" or "hook", and the word "webhook" does not occur anywhere in it.
- **action1.com pages** sit behind a Cloudflare challenge and were read through
  a reader proxy. Quotes are from the primary URLs but fetched indirectly.
- **GitHub.** Public `Action1Corp` repos: `PSAction1`, `Integrations`,
  `Action1-Marketplace-Integrations`, `APIScripts`, `Action1Sign`.
- **Not reachable.** The roadmap is login-gated. Zapier's app page was blocked.
- The ETP and API v4 material is dated October–November 2026. It was read from
  Action1's docs only; no second source.

## Action1 API notes

### Auth

- `POST /oauth2/token` with `client_id` + `client_secret` → `access_token`
  (JWT), `refresh_token`, `expires_in` 3600, `token_type` Bearer.
- Both body encodings appear: the docs use form encoding, the spec declares
  JSON, and PSAction1 posts JSON. Pick one and test it.
- A refresh grant exists (`grant_type: refresh_token`), lifetime undocumented.
  Action1's own clients ignore it and re-request with the secret.
- Credentials are created under Users & API Credentials. The secret is shown
  once. An API credential is a user with `user_type: "API"`.
- No OAuth scopes. Roles hold scoped permissions (Enterprise, Organization,
  Group, …). Relevant permission ids: `view_endpoints`,
  `view_installed_software`, `view_vulnerabilities`, `remote_connect`,
  `view_automations`, `run_automations`, `use_scripts`, `view_reports`.
- Roles can also cap `run_automations` with `max_endpoint_count` and
  `endpoint_types`.
- Source: https://www.action1.com/api-documentation/authentication/,
  https://www.action1.com/api-documentation/api-credentials/

### Regions

| Region | Base URL |
|---|---|
| North America | `https://app.action1.com/api/3.0` |
| North America 2 | `https://app.na-2.action1.com/api/3.0` |
| Europe | `https://app.eu.action1.com/api/3.0` |
| United Kingdom | `https://app.uk.action1.com/api/3.0` |
| Australia | `https://app.au.action1.com/api/3.0` |

Same list in the spec's `servers` and in PSAction1's host configuration.

### Tenancy

- Enterprise = the MSP account. Organization = "a department within a large
  company or an MSP client", isolated from other organizations.
- `GET /organizations` → `id`, `type`, `self`, `name`, `description`. Nothing
  else. `?admin=Yes` narrows to organizations the caller administers.
- Most paths take `{orgId}`; many accept `all`. `POST /automations/instances`
  does not.
- Action1's HaloPSA and Jira connectors both use a manual
  organization → client table. That is the expected model.

### Endpoints

- `GET /endpoints/managed/{orgId}`; `GET|PATCH|DELETE …/{endpointId}`;
  `GET …/{endpointId}/missing-updates`; `GET /endpoints/status/{orgId}`;
  groups under `/endpoints/groups/{orgId}`.
- Fields: `id`, `name`, `device_name`, `organization_id`, `comment`, `address`,
  `MAC`, `OS`, `platform`, `architecture`, `manufacturer`, `serial`,
  `CPU_model`, `CPU_name`, `CPU_size`, `RAM`, `disk`, `video`, `NIC`, `WiFi`,
  `agent_version`, `agent_install_date`, `last_seen`, `last_boot_time`,
  `status` (Connected / Disconnected / Pending Uninstall), `online_status`
  (SUCCESS ≤ 7 days, WARNING 8–30, ERROR > 30), `subscription_status`, `user`,
  `AD_organization_unit`, `AD_security_groups[]`, `reboot_required` (Yes/No),
  `update_status`, `vulnerability_status`, `missing_updates{critical,other}`,
  `vulnerabilities{critical,other}`, `custom[] {name, value}`.
- Gaps: no `model`; hardware fields are summary strings such as `"954Gb SSD"`;
  group membership is not on the endpoint.
- `missing_updates` and `vulnerabilities` come back only with `fields=*` or the
  named fields, and the spec warns they "take a lot more time to calculate
  (sometimes 10-20x longer)". The docs page shows different field names
  (`missing_critical_updates`, `missing_other_updates`) than the spec. Test
  which one works.
- Paging: `?from=<n>&limit=<n>`. Envelope `items`, `total_items`, `limit`,
  `next_page`, `prev_page`. Some lists use an abridged envelope with no
  `next_page`. Maximum `limit` undocumented; PSAction1 caps at 200, Action1's
  Halo connector uses 100.
- Filters: `filter` (substring over all fields), `sortby`, `status`,
  `online_status`, `update_status`, `vulnerability_status`, `reboot_required`,
  `os`.
- No "modified since". The spec mentions ETag and Last-Modified "may be
  included" without documenting conditional requests.
- Timestamps: `YYYY-MM-DD_HH-mm-ss`. Timezone not stated.
- `PATCH` can set `comment`, `name` and custom attributes. Not used by this
  plan.

### Software, updates, vulnerabilities

- `GET /installed-software/{orgId}/data/{endpointId}` → rows with `Name`,
  `Vendor`, `Version`, `Install Type`, `Platform`, `Update Status`,
  `Install Location`, `Installed For`, `Install Date`. The organization rollup
  (`…/data`) gives endpoint counts, not per-endpoint rows.
- Inventory "is updated automatically every 15 minutes or less if any changes".
- `GET /updates/{orgId}`, `GET /updates/{orgId}/{packageId}/versions/{versionId}/endpoints`.
- `GET /vulnerabilities/{orgId}`, `GET …/{cveId}/endpoints`. Fields include
  `cve_id`, `cvss_score`, `cisa_kev`, `remediation_status`, `endpoints_count`.

### Remote sessions

- `POST /endpoints/managed/{orgId}/{endpointId}/remote-sessions`, body
  `{connection_type: "assistance", current_ip}`. `assistance` is the only value.
- "After requesting… use GET …/remote_sessions/{sessionId} again until
  'connected' = 'yes'."
- `RemoteSession`: `connected`, `current_ip`, `user_id`, `endpoint_name`,
  `connection_type`, `customer_email`, `enterprise_id`, `monitor_count`,
  `current_monitor`, `remote_session` (the URL; spec example
  `https://remote.action1.com/remote?id=<enterprise>~<endpoint>~<session>`).
- Needs `remote_connect`.
- Product docs: browser-based, Windows only ("Mac and Linux endpoints are
  currently not supported"). A logged-in user gets a 15-second accept/deny
  prompt, configurable.
- No documented per-endpoint console URL. Action1's own connectors link to a
  filtered list: `{origin}/console/endpoints?limit=20&from=0&org={orgId}&filter={endpointName}`.
- Source: https://www.action1.com/documentation/remote-desktop/

### Alerts and webhooks

- Two alert features, both email-only and addressed to Action1 users:
  report-based alerts (row created / deleted / modified) and uptime alerts per
  endpoint group. https://www.action1.com/documentation/alerts/,
  https://www.action1.com/documentation/uptime-alerts/
- The spec has no alert path, rule object or history object. The only related
  fields are `Report.alertable` and `EndpointGroup.uptime_alerts` (config).
- No webhooks: nothing in the spec, API docs or 2023–November 2026 release
  notes. Action1's HaloPSA and Marketplace ticketing connectors run scheduled
  syncs (every 3, 6, 12 or 24 hours); the Jira connector offers manual or
  scheduled sync.
- Those connectors derive five signals by polling: vulnerabilities, missing
  updates, failed automations, offline endpoints (default threshold 7 days),
  reboot required. Reference:
  `Integrations/action1-halo-connector/src/api/action1/action1Client.js`.
- `GET /audit/events?from_id=` is incremental but covers user and API actions
  only, not endpoint state.

### Rate limits

- "Action1 recommends keeping request rates below 30 requests per minute per
  Action1 Enterprise. Requests across all API endpoints… are counted."
- 429 body carries `details.retry_after` (30 in the example); the spec also
  declares a `Retry-After` header. Guidance: honour it, else back off 2, 4, 8 s.
- Source: https://www.action1.com/api-documentation/how-action1-api-works/

### Automations and ETP

- `POST /automations/instances/{orgId}` with `template_id` of `reboot`,
  `run_script`, `deploy_package`, `deploy_update`, `uninstall_program`,
  `update_ring`. Poll `GET …/{instanceId}` and `…/endpoint-results`.
- Endpoint Takeover Prevention, released November 2026, "rolling out in
  stages". "After the rollout, ETP becomes a required security configuration
  for new customers. Existing customers can postpone enabling ETP until the end
  of the transition period."
- Protected: data sources, scripts and script execution, automations, software
  repository versions, agent uninstall, moving endpoints between organizations,
  remote-session initiation. Read-only calls are unaffected.
- Signatures are Ed25519, made with the `action1sign` CLI from an admin's
  `.key` file and passphrase. Binaries only; no source in the repo. A new key
  must be approved by a second Enterprise Admin.
- v4 wraps automation, script, data-source and package-version bodies in
  `configuration` + `signatures`. The v4 notes do not mention remote sessions.
- Inference, not confirmed: keys are created per user in the console, so an API
  credential probably cannot hold one.
- Sources: https://www.action1.com/api-documentation/whats-new-in-v4/,
  https://www.action1.com/api-documentation/example-run-signed-automation/,
  https://www.action1.com/documentation/explore-etp/questions/

### Licensing

- "Free – Action1 is free forever for your first 200 endpoints, with no
  functionality limitations." No source restricts the API by tier, but none
  says "API on free tier" outright.
- Free accounts get community support only.
- A new dev tenant will likely have ETP mandatory, which exercises the hard
  path for remote sessions. Useful for testing.

### Existing integrations (market expectation)

| Integration | Built by | Does |
|---|---|---|
| Jira Cloud connector | Action1 | Tickets from the five signals; organization → Jira space; one ticket per endpoint per signal |
| HaloPSA connector v1.0 | Action1, open source, self-hosted | Same five signals; per-endpoint or grouped tickets; read-only against Action1 |
| ServiceNow connector | Action1 | CMDB import only |
| ConnectWise PSA | Action1 | In progress; ticket delivery not implemented |
| Zapier | Action1 | Triggers only |

Nobody ships remote-session launch or device actions from a PSA.

## Alga codebase notes

### Xcitium PR #4620 (the template)

70 files, +4462 / −226; roughly 1,900 lines outside locales and tests.

- `ee/server/src/lib/integrations/xcitium/`: `xcitiumApiClient.ts`,
  `service.ts`, `contracts.ts`, `deviceIdentity.ts`, `mappers.ts`,
  `deviceSyncStrategy.ts`, `assetDeviceActions.ts`, plus the alert research
  files (`alertAdapter.ts`, `alertIngestion.ts`, `securityAlerts.ts`).
- `ee/server/src/lib/actions/integrations/xcitiumActions.ts`: an `action()`
  wrapper that does `withAuth`, `assertTierAccess(ADVANCED_ASSETS)`, a
  `system_settings` permission check, and maps errors to
  `{ success, error }`. Credential saves take
  `pg_advisory_xact_lock(hashtext('<tenant>:xcitium:configuration'))`.
- Shared changes it brings: `shared/rmm/softwareInventory.ts` (extracted from
  Datto), `QuickAddClient` `initialClientName`, `xcitium` added to
  `canExecuteCommands`.
- No migration.
- Its `buildXcitiumClient` reads `updated_at::text` as a configuration version
  to keep microsecond precision for optimistic concurrency.

### Shared contracts

- `shared/rmm/contracts.ts`: `NormalizedRmmExternalDeviceSnapshot` and its
  extension block. Ingestion clears absent serial and location, so callers
  preserve existing values (see the Xcitium service).
- `packages/integrations/src/lib/rmm/assetDeviceActions.ts`:
  `RmmAssetDeviceActions` — `refresh`, `reboot` (required), optional
  `runScript`, `remoteControlTypes`, `remoteControlUrl`.
- `packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts`:
  `RmmDeviceSyncStrategy.syncDevicesIncremental({ tenantId, integrationId, since })`.
  The job advances the cursor on any resolved promise, so a failed sync must
  throw. Device-sync interval is clamped by `deviceSyncBounds`.
- `shared/rmm/alerts/reconciliation.ts`: `RmmActiveAlertFetcher`. Alert polling
  interval is clamped to 5–60 minutes, default 15.
- `shared/rmm/alerts/conditionLifecycle.ts`: `ConditionObservation`
  `{ scopeKey, subjectKey, conditionKey, evidence: failing | healthy | uncertain, observedAt, failingSince?, event }`
  and `reconcileConditionObservations`. UniFi's
  `alerts/reconciliationFetcher.ts` is the worked example.

### Remote access UI

- `RemoteAccessButton.tsx` reserves a popup in the click handler, then sets its
  location to whatever `getAssetRemoteControlUrl` returns. A 30 s server-side
  poll therefore shows as a spinner on a blank tab.
- Datto's adapter only passes on `https:` URLs. Xcitium's validates `crc://` /
  `crcc://`. Action1 needs the Datto rule plus a host check.
- `providerTypes` in that file is a closed map per provider. PR #4409 replaces
  it with a registry in `packages/types/src/lib/connectionTypes.ts`.

### How other providers treat missing devices

Datto: "Never deletes: a device missing from the listing is left alone." Same
rule adopted here.

## Decisions

- **D1.** Sync all endpoints of mapped organizations rather than porting the
  Xcitium select-to-import browser. Open for product review.
- **D2.** Region is a fixed enum; no free-form host.
- **D3.** Re-request tokens with the secret; do not store refresh tokens.
- **D4.** Software inventory is on-demand plus a bounded rotation.
- **D5.** Alerts use the condition lifecycle, not the Xcitium alert seam.
- **D6.** Reboot and run script are out of scope until ETP signing has a
  workable answer.
- **D7.** Enterprise only.

## Phase 0 checklist (needs a free Action1 tenant)

1. Create an API credential with view endpoints, view installed software,
   remote connect. Confirm the token call and which body encoding works.
2. `GET /endpoints/managed/all?limit=200` — are all organizations returned with
   `organization_id`? What is the largest accepted `limit`?
3. Time the listing with and without `fields=missing_updates,vulnerabilities`.
4. Start a remote session against a Windows endpoint. Open `remote_session` in
   a browser with no Action1 login. Repeat on an ETP-enabled tenant.
5. Find out what `current_ip` means and whether it can be omitted.
6. Push request rate until 429 and note the threshold and `retry_after`.
7. Compare `last_seen` with wall-clock UTC.

Record answers here as "Qn answered" sections.

## Gotchas

- Many yes/no values in the API are the strings `Yes` / `No` or `yes` / `no`,
  not booleans. Casing varies between objects.
- `self` links are relative and prefixed `/API/…`.
- Legacy path aliases still work (`/policies/instances` for
  `/automations/instances`, `/apps/{org}/data` for installed software). Use the
  current names.
- The software row keys are display names with spaces (`Install Date`).
- The rate limit is per enterprise, not per credential.
