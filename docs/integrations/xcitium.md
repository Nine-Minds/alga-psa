# Xcitium integration preview (Enterprise)

This branch implements a local development preview. A live read-only company
request confirmed that v1 auth type 2 accepts the supplied staff API token.
Company-scoped device inventory, pagination, and the selected device identity
have also been verified with read-only calls. Alert access still needs verification. No customer credentials, enrollment tokens,
hostnames, or device data belong in the repository or its fixtures.

## Implemented

- An Enterprise-only Xcitium settings tile and a Community stub.
- Tenant-scoped API token storage through the existing secret provider. Settings
  return only token presence. Saving does not make a request or activate sync.
- An experimental inventory client using the public v1 company and device APIs.
  It restricts credential destinations to known Endpoint Manager host families,
  requires HTTPS, disables redirects, limits response size/time, and sanitizes
  errors. Only inventory reads are exposed.
- Company discovery with explicit client mapping. Discovery does not create
  clients or enable device/alert automation. Rediscovery preserves the mapping.
- Manual import of one explicitly selected device in a mapped company through
  shared asset ingestion. Both its numeric device ID and UUID are required and
  must match the same returned device. UUID comparison accepts surrounding braces
  and is case-insensitive. Missing or mismatched identities produce no writes.
  The full response is validated before any writes; the import is atomic.
  Partial inventories, duplicate devices, and unexpected company IDs are rejected.
  Missing devices are never interpreted as deleted devices.
- Optional assignment from the enrollment owner's email through the existing
  tenant/client-scoped matching and assignment guards. Manual assignments and
  shared workspaces are protected. This identity is not stored as a signed-in
  user; owner matching is off by default. Devices can also be assigned manually
  through the normal asset UI.
- An internal alert normalization/ingestion seam covering RMM, EDR and ITDR.
  Explicit resolved/closed observations become shared `reset` events. IDs are
  scoped by product and company. ITDR alerts need not have a device ID.

The alert observation shape is an **internal contract**, not an asserted Xcitium
API payload. No webhook, poller, or server action exposes it. It must be connected
to a verified transport before alert automation can be advertised or used.

## Runtime boundary

API calls are disabled unless the server administrator sets
`XCITIUM_API_PREVIEW_ENABLED=true`. Leave this unset in production. Saving a host
and token is possible while API access remains disabled. Opening settings only
reads Alga's local configuration.

Enabling the flag permits explicit connection-test, discovery, and test-device
import buttons; it does not enable scheduled work. Integration records remain
inactive and this provider registers no scheduled device-sync strategy, alert
fetcher, outbound reset adapter, or remote-control action.

Use a dedicated account restricted to a test company before enabling API access.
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
the asset already has a type. Enrollment tokens and HTML are discarded by the
response schema. Public inventory fields do not establish AV/EDR health.

## Alert closure requirement

The requested direction is **Xcitium → AlgaPSA**: when an RMM, EDR, or ITDR alert
is resolved automatically or closed by an operator in Xcitium, its linked Alga
ticket should close according to its rule. This does not authorize writing alert
closures back to Xcitium.

The internal adapter passes explicit resolutions through the shared pipeline.
The rule must enable `autoResolveTicket`. Existing safeguards only auto-close
untouched tickets; technician-modified tickets stay open. Tests cover both
behaviors, duplicate resolution delivery, all three products, malformed/partial
batches, and empty batches. An empty response never synthesizes a resolution.

Before wiring a transport, obtain verified examples for each product showing:

- Stable company and alert identities, severity, state, and occurrence/change time.
- Active, acknowledged, resolved, closed, and reopened lifecycles.
- Pagination, ordering, retention, and permission-scope semantics.
- Whether ITDR identity incidents can be linked to a company without a device.

Never treat errors, timeouts, missing pages, permission changes, event expiration,
or filtered-out alerts as resolution. Absence-based reconciliation is not enabled.

## Remaining work before production

1. Complete end-to-end local asset import and contact-assignment verification.
   Authentication, company filtering, and device pagination have passed read-only
   live checks; automated wire-contract fixtures remain synthetic.
2. Verify real alert APIs for all requested products and connect the internal
   adapter to an explicit-state feed or a proven complete snapshot protocol.
3. Verify remote-control link generation and authorization. No `crc:` link is
   fabricated or launched by this preview; custom HTTP link validation is unchanged.
4. Add activation/scheduling, connection health, operational limits, and a real
   tenant-database integration test once the contracts are verified.

Veeam/embedded HTTPS dashboards remain a separate feature.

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
