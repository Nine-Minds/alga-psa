# Xcitium integration (Enterprise)

The integration uses a configured Endpoint Manager host and staff API token.
A live read-only company request confirmed that v1 auth type 2 accepts the
supplied staff API token.
Company-scoped device inventory, pagination, and the selected device identity
have also been verified with read-only calls. Remote link generation has been verified
against the authorized management device without opening a session. Alert tickets are not part of this release (see the alert sections below). No customer credentials, enrollment tokens,
hostnames, or device data belong in the repository or its fixtures.

## Implemented

- An Enterprise-only Xcitium settings tile and a Community stub.
- Tenant-scoped API token storage through the existing secret provider. Settings
  return only token presence. Saving does not make a request or activate sync.
- An inventory client using the public v1 company and device APIs.
  It restricts credential destinations to known Endpoint Manager host families,
  requires HTTPS, disables redirects, limits response size/time, and sanitizes
  errors. Inventory reads and explicit remote-link generation are exposed.
- Company discovery with explicit client mapping. Discovery does not create
  clients or enable device/alert automation. Rediscovery preserves the mapping.
  The shared client picker offers Add new client for unmapped companies, opening
  the standard client form with an editable company-name suggestion. The new
  client is then mapped back to that company with a stale-mapping check.
- A searchable, paginated company device list with online/OS/owner information,
  import status and links to existing assets. Browsing does not import devices.
  Users can select devices individually or select filtered results, up to 200 per
  batch. The server re-reads inventory once per batch and checks every selected
  device ID/UUID and the displayed client mapping before writing. IDs and UUIDs
  are carried internally; users no longer need to find or type them.
  Each selected batch imports atomically through shared asset ingestion.
  Partial inventories, duplicate devices, and unexpected company IDs are rejected.
  Missing devices are never interpreted as deleted devices.
- Optional assignment from the enrollment owner's email through the existing
  tenant/client-scoped matching and assignment guards. Manual assignments and
  shared workspaces are protected. This identity is not stored as a signed-in
  user; owner matching is off by default. Devices can also be assigned manually
  through the normal asset UI.
- Scheduled refresh through the shared RMM job and device-sync schedule controls.
  It is off by default and governed by `rmm_integrations.settings.deviceSync`.
  Each run refreshes previously imported device ID/UUID pairs for every company
  mapped to an Alga client. It never imports other company devices.
- Asset refresh and Remote Desktop through the existing provider dispatch and
  remote-access UI. Links are generated on demand, validated as `crc://` or
  `crcc://`, and never stored. Remote launch requires asset update plus the shared
  `rmm:execute_command` permission. Reboots/scripts are not implemented.
- An internal alert normalization/ingestion seam covering RMM, AV, EDR and ITDR.
  Explicit resolved/closed observations become shared `reset` events. IDs are
  scoped by product and company. ITDR alerts need not have a device ID.

The alert observation shape is an **internal contract**, not an asserted Xcitium
API payload. No webhook, poller, or server action exposes it. The security-list reader
below is research code for an endpoint that support has since confirmed is internal.
It must not be enabled as a production poller. Alert automation requires a supported
source, such as a vendor-confirmed webhook with an appropriate payload.

## Runtime boundary

Saving a valid host and API token permits connection tests, discovery, imports,
asset refresh, remote-link generation, and the registered device-sync strategy.
Opening settings only reads Alga's local configuration. Saving credentials
leaves the integration inactive. A successful connection test marks it active but
does not enable a schedule. The shared scheduler runs only when the integration
is active and its device-sync setting is enabled. Each run refreshes imported
devices for all mapped companies and skips unmapped companies.
No alert fetcher or outbound reset adapter is registered.

Use account permissions appropriate to the intended test scope.
Company discovery reads all companies the API account can see. Device import
still reads the selected company's inventory, then imports only the device whose
ID and UUID both match the supplied selection. Neither local client mapping nor
the device selection restricts the API token's upstream access. Local manual testing
has been enabled. A read-only company request succeeded using auth type 2;
no company or device data was imported by that check.

## Verified authentication and remaining API assumptions

Sources checked for this implementation:

- [Get Companies](https://developer.xcitium.com/frontend/web/topic/get-companies):
  `GET /api/rest/v1/company`, `page`, `page-size` (maximum 200),
  `x-auth-type: 4`, and `x-auth-token`.
- [Device list](https://developer.xcitium.com/frontend/web/topic/device-list):
  `POST /api/rest/v1/device/load`, company filters, inventory fields, and response
  pagination metadata.

During authorized read-only testing on 2026-11-25, the company endpoint returned:

- Auth type 4: HTTP 403 with a JWT decoding error for the UUID staff token.
- Auth type 3: HTTP 400.
- Auth type 2: HTTP 200 with a valid company list for the supplied staff token.
- Auth type 2 with a synthetic invalid token: HTTP 401.

The successful response was checked for the expected company schema using a page
size of one. Customer records were not printed or persisted. Testing stopped
after type 2 succeeded; type 1 was not tried. The adapter now uses type 2 with
`x-auth-token` on the configured Endpoint Manager host. Subsequent device tests
verified the same authentication method; alert access remains unverified.

[Xcitium's staff-token guidance](https://forum.xcitium.com/t/about-api-usage/19544)
points to the v2 ITSM specification. The v1 device-list page also lists auth types
1, 2, and 3 without explaining their token requirements. A v2 migration is not
required for the verified company call. The adapter does not
automatically try multiple header formats, shared gateways, or undocumented endpoints.

### Verified device request

The portal's device-list payload supplied the filter and pagination structure.
The [v2 specification](https://api-gw.cmdm.comodo.com/api/v2/itsm/spec/swagger.public.yml),
accessible through the vendor-published documentation viewer credentials, identifies
`X-Requested-With: XMLHttpRequest` as required for pagination. Live tests confirmed
that the v1 endpoint also needs this header to apply search and pagination. Without
it the endpoint silently returned an unfiltered default page. The scope guard
prevented asset writes from those responses.

The adapter now sends `POST /api/rest/v1/device/load` with auth type 2,
`x-auth-token`, `Content-Type: application/json`, and the AJAX header. Its body is:

```json
{
  "search": {
    "sort": { "id": "desc" },
    "attributes": {
      "company_id": { "value": 1, "type": "eq:int", "alias": "company.id" }
    },
    "pagination": { "pageSize": 200, "currentPage": 0 }
  }
}
```

The company ID above is synthetic; the adapter uses the selected mapping's ID.
Page numbers are zero-based. The adapter reads at most 100 pages, requires stable
pagination totals and page sizes, checks offsets and page lengths, rejects
foreign-company or duplicate device IDs across pages, and returns inventory only
after all pages validate. Null hardware models are treated as unavailable.
The selected device's ID and UUID are still checked before any asset writes.

Read-only verification on 2026-11-25 confirmed:

- Every returned device matched the selected company.
- The selected test device matched both supplied identifiers.
- A forced two-page read returned the same IDs as a single-page read.
- A no-match company filter returned no devices.

These diagnostics did not import assets or persist raw customer responses.
The browser-only `/device/device/load` route requires a browser session and is
not used by the integration.

Numeric OS/form-factor enums are not guessed. Unknown types remain unknown unless
the asset already has a type. Enrollment tokens and HTML are discarded from returned inventory. The remote-link
method retains enrollment tokens only transiently inside the API client. Public inventory fields do not establish AV/EDR health.

### Synced device fields

The device-list response fills these asset fields; everything else is dropped at
the schema boundary. A malformed value in an optional field is dropped on its
own and never fails the device or the inventory read.

| Xcitium field | Asset data |
| --- | --- |
| `name`, `hardware.serial_number`, `hardware.system_model` or `model`, `hardware.system_manufacturer`, `hardware.processor` | name, serial, model, manufacturer, CPU model |
| `ram.total`, `ram.usage_percent`, `ram.usage_mb` | RAM GB, memory usage percent, memory used GB |
| `disks[]`, `net.internal_ip_addresses[0]`, `net.external_ip_addresses[0]` | disk usage, LAN IP, WAN IP |
| `logged_in_user`, `os_name`/`os_version`, `agent_version`, `is_online`, `was_active_at` or `last_logged_at` | signed-in user, OS name/version, agent version, agent status, last seen |
| `patches_available_count` | pending OS patches |
| `third_party_upgradable_count` | pending software patches |
| `is_ces_installed` | antivirus product name only, `Xcitium Client Security` |

The two patch counts are also summed into the headline pending-patch count,
because asset signals and the asset layout read `(OS + third party) || total`.
The sum is therefore never counted twice.

#### Numeric codes are retained, never interpreted

No numeric code meaning could be established from public documentation:

- The [device-list topic](https://developer.xcitium.com/frontend/web/topic/device-list)
  lists `patches_status`, `formfactor`, `online_status`, `os_type`, `added_at`,
  `is_ces_installed`, `ccs_version` and `predefined_components` as response fields
  with no value tables. `third_party_patch_status`, `third_party_upgradable_count`,
  `securityClientStatus` and `active_components` are not documented there at all;
  they were only observed in a live read-only response on 2026-12-07.
- [How to understand connection and security status of devices](https://wiki.itarian.com/frontend/web/topic/how-to-understand-connection-and-security-status-of-devices-from-endpoint-manager-device-list)
  documents shield and connection icon colours in the portal only, with no
  integer mapping.

So `patches_status`, `third_party_patch_status`, `securityClientStatus`,
`formfactor`, `active_components`, `ccs_version`, `cpu.frequency`, `added_at`
and the EDR booleans are kept only in the extension's non-displayed
`system_info`, as `patchesStatusRaw`, `thirdPartyPatchStatusRaw`,
`securityClientStatusRaw`, `activeComponentsRaw`, `ccsVersion`,
`cpuFrequencyMhz`, `formFactorRaw`, `enrolledAt`, `edrInstalled` and
`edrAvailable`. No AV, EDR, firewall, containment or patch health status is
derived from them, and `formfactor` never sets an asset type. `is_ces_installed`
and `ccs_version` are documented fields, so they justify naming the installed
security client and nothing more: `antivirus_status` stays unset, and the asset
layout shows the product name without a health claim. (`SecurityPatchingPanel`
pairs that name with a running/inactive badge, but no current screen mounts it;
wiring it would need a verified status first.)

Xcitium supplied its v2 API specification on 2026-12-08, which has value tables
for the v2 security and patch status fields — including the security-status
listing `POST /devices/load-with-ccs-details` (antivirus, firewall, containment
and malware status codes, virus database state, last scan). Mapping health from
those documented codes is a follow-up; the v1 device-list codes above are still
not interpreted here.

Left out deliberately, because no existing asset field fits and no signal needs
them: `notes`, `is_managed`, `network_activity_status`, `online_status_at`,
`predefined_components` and `is_ccsl_installed`. `cpu.total` is CPU usage
percent, not a core count — the live Windows Server device reported `0` while
the v2 device summary gave `totalUsage` 0 with `maxClockSpeed` 2600 — and the
snapshot contract has no CPU usage field, so it is not mapped at all.

Last reboot, uptime, a requires-reboot flag, BIOS and warranty are not part of
the device-list response and are never invented from it. Last reboot, uptime and
a requires-reboot flag are available from the v2 device summary
(`GET /devices/{id}/summary`); a follow-up card will sync them.

Follow-ups that need a new column or vendor confirmation, not done here:
`cpu.frequency` (MHz) and `added_at` (enrolment date) as first-class asset
fields; EDR, firewall and containment component health once Xcitium publishes
code tables or verified samples; whether `online_status_at` is a sound third
last-seen fallback, which needs one real-value check against a known device.

## Alert closure requirement

The requested direction is **Xcitium → AlgaPSA**: when an RMM, AV, EDR, or ITDR alert
is resolved automatically or closed by an operator in Xcitium, its linked Alga
ticket should close according to its rule. This does not authorize writing alert
closures back to Xcitium.

The internal adapter passes explicit resolutions through the shared pipeline.
The rule must enable `autoResolveTicket`. Existing safeguards only auto-close
untouched tickets; technician-modified tickets stay open. Tests cover both
behaviors, duplicate resolution delivery, all four products, malformed/partial
batches, and empty batches. An empty response never synthesizes a resolution.

Before wiring a transport, obtain verified examples for each product showing:

- Stable company and alert identities, severity, state, and occurrence/change time.
- Active, acknowledged, resolved, closed, and reopened lifecycles.
- Pagination, ordering, retention, and permission-scope semantics.
- Whether ITDR identity incidents can be linked to a company without a device.

Never treat errors, timeouts, missing pages, permission changes, event expiration,
or filtered-out alerts as resolution. Absence-based reconciliation is not enabled.

## Security alert implementation and support questions

### Support update received 2026-12-03

Xcitium support confirmed to the customer that the security alert API is internal
and that no public API is available for those alerts. This supersedes the earlier
assumption that obtaining a different credential would unblock `/api/alert/list`.
Do not build production polling on browser sessions or this internal endpoint.
This answer concerns security alerts; it does not establish that the separate
Endpoint Manager customer/device APIs or monitor-log APIs are unsupported.

The customer has already asked support about Webhook Request integration,
Security Events / Security Client Events monitor conditions, resolution updates,
public customer/device API authentication, the roadmap, and ITDR exports. Await
that answer before choosing the security alert transport. The questions below
record what we need from a supported alternative; they are not a request to
authenticate to the internal API again.

### Retained research implementation (not enabled)

The vendor EDR frontend inspected on 2026-12-01 calls
`POST https://e2dr-api.platform.xcitium.com/api/alert/list` with `filters`,
`page_size`, `prev_key`, `next_key`, `is_next`, and `beta`. Its response uses
`result.items`, `result.prev_key`, and `result.next_key`. Alert fields include
`id`, `customer_id`, `endpoint_id`, `status`, `component`, `alert_name`, `device`,
and `data.score`. The frontend defines New as `1` and Closed as `3`.
This evidence comes from the vendor frontend, not a published integration API.

`securityAlerts.ts` now collects this shape through an injected reader, validates
all pages and customer IDs, rejects repeated IDs/cursors and partial responses,
and converts explicit New/Closed states into shared trigger/reset events. The
customer context is checked before and after reading. Its mapping distinguishes
security customer IDs from Endpoint Manager company IDs. Security endpoint IDs
are retained only as source metadata until their relationship to asset IDs is
verified. Raw process details, paths, hashes and session data are not persisted.
The observed component list does **not** establish ITDR support.

Scores map to Alga severity using a local policy: 0 none, above 0 below 4 minor,
4–below 7 moderate, 7–below 9 major, and 9–10 critical. The reader uses poll-start
observation time because the inspected list does not establish a status-change
timestamp. The caller must supply a retention window and serialize polls for an
integration/customer. Falling out of that window never implies resolution.

`processXcitiumSecurityAlerts` submits complete validated batches to the existing
shared ticket pipeline. This remains an internal, tested entry point: no scheduler,
route, credential form or outbound closure operation has been enabled for EDR.
The injected reader is not an authentication implementation or a supported
integration path. It remains disconnected following support's confirmation.
Browser sessions and customer-switching requests are not used for background jobs.

Required evidence for a supported alternative:

1. Supported outbound webhook/event configuration and sample payloads for each
   product, including stable customer, device and alert identities, severity,
   event time and state. Confirm authentication/signatures and retry behavior.
2. Detection and resolution/closure examples sharing a stable correlation ID.
   Confirm whether automatic remediation and manual closure both send updates.
   Detection-only delivery can create tickets but cannot establish auto-close.
3. Whether Endpoint Manager monitor-log APIs expose supported trigger/recovery
   events, or Service Desk is required. If Service Desk is required, confirm the
   supported authentication and MSP-wide ticket visibility.
4. Explicit ITDR coverage and supported customer/device authentication, plus any
   public alert API or native PSA integration roadmap.

The [vendor monitor guide](https://wiki.itarian.com/frontend/web/topic/how-to-use-monitors-to-track-endpoint-performance)
describes ON/OFF in **monitor event logs** as exceeding/returning within thresholds.
That differs from enabling/disabling an alert template. Live payloads, event times,
and identities still need verification before wiring monitor resets.

## Remote launch verification

The [vendor remote-control API](https://developer.xcitium.com/frontend/web/topic/takeover-action-from-service-desk)
accepts `POST /api/rest/v1/web-rtc/remote-control` with `mdmTokens` and auth type 2.
Authorized testing on 2026-11-25 returned status 1 and a `crcc://` link. The actual
implemented client passed the same test. No desktop client or remote session was
started. The documented `crc://` scheme is also accepted; other schemes and
control characters are rejected.

The adapter resolves the asset's company and stored UUID from tenant-scoped
external entity mappings, checks that its current Alga client still matches, then
verifies ID, UUID and company against fresh inventory. Older imported assets must
be imported once more to record their UUID. Device enrollment tokens and launch
links are never written to asset metadata.

## Remaining work before production

1. Obtain a supported security alert source following the 2026-12-03 confirmation
   that the EDR list API is internal. A different credential is not the next step.
   Independently verify the RMM monitor transport. The Endpoint Manager v2 **US** gateway previously
   accepted the staff token for device summaries and software inventory. Earlier
   HTTP 401 results were from the EU gateway; they do not establish that the US
   monitor APIs are inaccessible. A scoped summary check on 2026-12-02 returned
   HTTP 500, so monitor-log verification remains pending. A read-only repeat on
   2026-12-07 returned HTTP 500 again for the same device; software inventory
   depends on that call and preserves existing inventory when it fails. The same
   call succeeded on 2026-12-08, so the fault was temporary.
2. Obtain supported detection and recovery/closure payload examples for the
   authorized test device, including correlation IDs. Omit credentials and
   unrelated customer records. Distinguish monitor condition recovery from
   disabling an alert template; missing events never imply resolution.
3. Verify the complete alert lifecycle, including technician-modified tickets,
   tenant database persistence, duplicate delivery and reconnection behavior.
4. Run end-to-end contact assignment, scheduled job and desktop-client launch tests.
   Automated tests use synthetic fixtures and mocked database boundaries. The
   scheduler refreshes imported identities in batches of up to 200 per company;
   new devices are imported only after explicit selection in the device browser.

## Local next steps

- Test the connection again to mark the saved integration connected.
- In Company Mapping, choose an existing client or use Add new client in the picker.
  Click View devices to browse the company inventory, select devices and click
  Import selected. Existing linked devices are refreshed; no duplicates are created.
- Use View asset to manage contact assignments or launch Remote Desktop from a
  machine with the Xcitium desktop client installed.
- To exercise recurring refresh, enable the shared device-sync schedule. It
  refreshes imported devices for all mapped companies. The Alga job
  worker/reconciler must also run.
- Alert ticket creation and auto-close remain unavailable until the transport is
  verified. Deploying AV/EDR supplies test events but does not itself connect them.

## Local checks

The Xcitium tests use synthetic fixtures and mocked HTTP/database boundaries.
They do not require customer API access or a running database:

```sh
cd ee/server
DATABASE_URL=postgresql://test:test@127.0.0.1:1/xcitium_unit ../../node_modules/.bin/vitest run src/__tests__/unit/integrations/xcitium
```

The dummy URL satisfies the existing EE Vitest global setup; the suites mock
database access. Provider registry and setup rendering tests run in
`packages/integrations`. The EE import-counterpart guard checks the CE stub.
