# Xcitium integration preview (Enterprise)

This branch implements a local development preview. It has not been validated
against a live Xcitium account. No customer credentials, enrollment tokens,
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
the device selection restricts the API token's upstream access. The current developer session
did not enable this flag or connect to the customer's portal.

## Public API assumptions that require verification

Sources checked for this implementation:

- [Get Companies](https://developer.xcitium.com/frontend/web/topic/get-companies):
  `GET /api/rest/v1/company`, `page`, `page-size` (maximum 200),
  `x-auth-type: 4`, and `x-auth-token`.
- [Device list](https://developer.xcitium.com/frontend/web/topic/device-list):
  `POST /api/rest/v1/device/load`, company filters, inventory fields, and response
  pagination metadata.

The settings-screen personal API token has not been proven compatible with
`x-auth-type: 4`. The adapter uses the documented scheme and does not try multiple
header formats, shared gateways, or undocumented endpoints.

The device documentation does not specify pagination request fields or the
company filter's `type` values. This preview submits the documented `companyIds`
value list and checks every returned company's ID. Until request pagination is
verified, it accepts only a complete first page with matching item count and
zero offset. Multi-page device inventories produce a clear error with no writes,
even when only one test device is selected. No undocumented server-side device
filter is used.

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

1. Verify authentication, company filtering, and device pagination with a scoped
   test account; update the wire adapter and add sanitized contract fixtures.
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
