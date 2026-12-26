# Huntress actions: authorization gate and trusted endpoint

- Ticket: alga-2026-0003776. Card: 225b22fc-8243-5b60-b791-ce3ad0ee9056.
- Source: security review of PR 4342 (merge `8bca00a28151`). PR 4342 did not introduce either defect.
- Code read at `origin/main` `0e32eb5133`, which contains that merge. Line numbers refer to it.
- Evidence so far is code reading. Neither defect has been reproduced at runtime; the failing-first tests below do that.

`actions` = `ee/server/src/lib/actions/integrations/huntressActions.ts`.
`client` = `ee/server/src/lib/integrations/huntress/huntressClient.ts`.

## 1. Confirmation and audit

### f1 (authz): confirmed

- `withHuntressAccess` (`actions:75-82`) authenticates and checks the tier. It never checks `user_type`.
- Mutations check `settings:update` (`actions:84-89`). In the PSA and co-managed products that permission is `client: true` and granted to `client:Admin` (`server/migrations/utils/permissions/catalog.cjs:311`). `hasPermission` (`packages/auth/src/lib/rbac.ts:71`) accepts client roles and client permissions for a client user, so a default portal admin passes. The seeded workspace database has the same grant.
- The three reads check no permission, so any signed-in portal user passes, and so does an MSP user with no integration rights.

| Exported action | Line | Permission today | Planned |
| --- | --- | --- | --- |
| `connectHuntress` | 110 | `settings:update` | `system_settings:update` |
| `getHuntressConnectionStatus` | 205 | none | `system_settings:read` |
| `updateHuntressSettings` | 275 | `settings:update` | `system_settings:update` |
| `disconnectHuntressIntegration` | 335 | `settings:update` | `system_settings:update` |
| `syncHuntressOrganizationMappings` | 357 | `settings:update` | `system_settings:update` |
| `getHuntressOrganizationMappings` | 386 | none | `system_settings:read` |
| `updateHuntressOrganizationMapping` | 402 | `settings:update` | `system_settings:update` |
| `getHuntressRoutingOptions` | 486 | none | `system_settings:read` |
| `runHuntressPollNow` | 510 | `settings:update` | `system_settings:update` |

### f2 (SSRF): confirmed, with two additions

`connectHuntress` takes `input.baseUrl` unvalidated (`actions:114-121`), requests it (`:129`), stores it in `rmm_integrations.instance_url` (`:169`, `:182`) and requests it again for the organization sync (`:194`).

1. **The stored URL has more consumers than the finding lists.** `createHuntressClient` prefers it over server configuration (`client:186-197`), so manual sync and every scheduled poll use it. The workflow runtime has a separate `fetch` client that also uses it (`ee/packages/workflows/src/runtime/actions/registerHuntressWorkflowActions.ts:86`, six call sites) and can send a POST. Fixing only `connectHuntress` would leave stored URLs live.
2. **Neither client disables redirects** (`client:64`, `huntressWorkflowRuntimeSupport.ts:82`).

The settings screen never sends `baseUrl` (`HuntressIntegrationSettings.tsx:103`) and has no such field. The emulator README, `wire.ts` and one scenario describe a "Base URL" field that does not exist.

### Sibling action files

| File | MSP check | Permission | f1 present? |
| --- | --- | --- | --- |
| NinjaOne | yes | `settings:*`, `asset:*`, `ticket:create` | No; the MSP check blocks portal users |
| Hudu (11 action files), Salesbuildr | yes | `system_settings`, `asset`, `client` | No |
| Action1, Datto, Level, Tanium, UniFi, Xcitium | no | `system_settings:*` on every export | No |
| Tactical, RMM alert rules, integration status, user mapping | no | `system_settings:*` on every export | No |
| Asset RMM actions | no | `asset:*` on every export | No |

Files without an MSP check are still closed to portal users: `system_settings` and `asset` are `client: false` in the catalog, and `hasPermission` skips such permissions for client users. They lack defence in depth, not a boundary. Huntress is the only RMM file with this defect.

Free-form hosts elsewhere (all behind `system_settings:update`):

- **Action1, Datto, Xcitium, Level, UniFi cloud, NinjaOne:** fixed or allow-listed hosts.
- **Tanium:** `normalizeTaniumGatewayUrl` does not restrict the host.
- **Tactical:** self-hosted by design, with no private-address check in the action.
- **Hudu:** HTTPS and a hostname blocklist, with no DNS pinning; its axios client does not disable redirects.

These are follow-ups, not part of this card.

## 2. f1 mechanism

Make the wrapper operation-aware and keep its name:

```ts
withHuntressAccess('read' | 'update', handler)
```

Order inside `withAuth`:

1. Reject unless `isMspPrincipalUserType(user.user_type)` (`@alga-psa/types`). Unknown or missing types are refused too.
2. Require `hasPermission(user, 'system_settings', operation)`.
3. `assertTierAccess(TIER_FEATURES.INTEGRATIONS)`.
4. Call the handler.

All nine exports pass an operation, and `requireSettingsUpdatePermission` is deleted. The operation is a required argument, so a new export cannot omit it. Refusals throw, as they do today and in Hudu. `hasPermission` reads role tables, so "before the database" means before any handler query, secret access or Huntress request; a portal user is refused before even that role lookup.

## 3. f2 mechanism

### Endpoint

Huntress publishes one API host. Its Swagger document lists `host: api.huntress.io`, `schemes: [https]` and no regional servers, and a web search found no regional host. No region selector is needed. If Huntress adds regions, use a fixed enum as Action1 does (`action1/contracts.ts:13`).

### New helper: `shared/rmm/huntressEndpoint.ts`

It lives in `shared` because both the EE server and the workflow package need it.

- `resolveHuntressBaseUrl()` returns `https://api.huntress.io` unless `HUNTRESS_API_BASE_URL` is set.
  - The exact vendor origin is always accepted.
  - Any other origin is accepted only when `NODE_ENV` is `development` or `test`, or `APP_ENV` is `development`. Otherwise it throws a configuration error; it does not silently fall back.
  - Credentials, path, query, fragment and non-HTTP(S) schemes are refused in every environment.
- `assertStoredHuntressUrl(stored)` returns the resolved origin when `stored` is null or has the same canonical origin, allowing a trailing slash. Otherwise it throws `HuntressEndpointError`, whose message does not repeat the URL.

### Callers

- `connectHuntress`: remove `baseUrl` from the input type, ignore any extra property sent at runtime, and use and store only the resolved origin.
- `createHuntressClient`: check the stored URL **before** reading secrets.
- `createHuntressWorkflowClient`: the same check before credentials load.
- Both clients refuse redirects: axios `maxRedirects: 0`, `fetch` `redirect: 'error'`.

### Existing rows with another URL

Fail closed: send nothing, and record `sync_status = 'error'` with "Huntress endpoint is not trusted. Disconnect and reconnect Huntress." The settings card already shows `sync_error`. Reconnecting overwrites the URL. The poller calls `createHuntressClient` outside its stream error handling (`incidentPoller.ts:66`), so it must catch this error explicitly, as it does for missing credentials.

Rewriting the row silently is rejected: it would hide possible tampering and send credentials entered for another host to Huntress.

### Existing SSRF helpers

`packages/core/src/lib/net/safeFetch.ts` and `shared/services/net/outboundAddressPolicy.ts` resolve, block and pin arbitrary public URLs. They suit tenant-chosen hosts, such as the Keycloak discovery work on card f404254e. Here no host is tenant-chosen, so an exact allow-list is stronger and simpler. This card changes neither helper, so it should not conflict with f404254e. No remote branch for that card was visible to compare.

## 4. Files and compatibility

| File | Change |
| --- | --- |
| `shared/rmm/huntressEndpoint.ts` | New helper |
| `actions` | Operation-aware gate; `baseUrl` removed |
| `client` | Stored-URL check, no redirects |
| `ee/server/src/lib/integrations/huntress/incidents/incidentPoller.ts` | Record the endpoint error |
| `ee/packages/workflows/src/runtime/actions/huntressWorkflowRuntimeSupport.ts` | Stored-URL check, no redirects |
| `ee/packages/workflows/src/runtime/actions/registerHuntressWorkflowActions.ts` | Only if needed to report the endpoint error cleanly |
| `packages/emulators/README.md`, `huntress/src/wire.ts`, `suite/scenarios/huntress-incident-lifecycle.yaml` | Remove the nonexistent Base URL field |
| Tests in section 5 | New and updated |

No migration, UI or translation change is planned.

Risks:

- **Custom MSP roles.** A role with `settings:update` but not `system_settings:update` loses Huntress management, and one without `system_settings:read` loses the Huntress screen. Default MSP Admin has both. This matches the catalog, which describes `system_settings` as the integrations permission.
- **Unusual stored URLs.** Those tenants stop polling until they reconnect. The number is unknown; see D3.
- **Emulator users.** They must set `HUNTRESS_API_BASE_URL`; a stored emulator URL alone no longer works. A development tenant connected to real Huntress must reconnect after the variable is set.
- **`NODE_ENV=production` test stacks.** `docker-compose.e2e-emulators.yaml` uses it. It does not set a Huntress URL today, but would need `APP_ENV=development` to do so.
- **Source-text tests.** `rmmDefaultContactActions.contract.test.ts:19` asserts the helper being deleted. `readCoveragePinned.ts:32-34` pins three Huntress exports and may need new reasons.

## 5. Failing-first tests

Write these first, run them against unfixed code, and keep the failing output for the review guide.

**f1: `ee/server/src/__tests__/unit/integrations/huntressActions.authz.test.ts`**

Follow `ninjaoneAdvancedAssetsAccess.authz.test.ts` and `huduPermissions.test.ts`. The `hasPermission` mock grants the portal user `settings:update`, as production does.

1. A portal user is refused by all nine exports, with no tier check, `createTenantKnex`, secret-provider, Huntress client or poller call. Named cases cover status read, mapping read, disconnect and mapping update.
2. An MSP user without `system_settings` is refused by all nine, with the same no-call assertions.
3. `system_settings:read` allows the three reads and none of the six mutations.
4. `system_settings:update` allows mutations to reach the handler.
5. The case list must equal the module's runtime exports, so a new action cannot go untested.

**f2: endpoint and callers**

6. Helper table: accepts the vendor origin and null; refuses `http://`, loopback, `169.254.169.254`, RFC 1918, `api.huntress.io.evil.test`, `api.huntress.io@evil.test`, another port, and a path or query. Covers the override under each environment.
7. `connectHuntress` called with an extra `baseUrl` pointing at a real loopback HTTP server: the server receives **zero** requests, the client is built with the trusted origin, and the stored `instance_url` is that origin.
8. `createHuntressClient` with a loopback stored URL: refused, with no secret read and no request. A null or vendor URL still works.
9. Poller with an untrusted stored URL: zero requests, and the row shows the reconnect error.
10. Workflow client: the same refusal for GET and POST.
11. Both clients: a 302 to a second loopback server never reaches it.

**Existing tests to update:** the emulator poller test currently relies on a stored emulator URL (`huntressEmulatorPoller.integration.test.ts:153`, `:315`, `:674-692`) and must set the variable instead. Also run the other Huntress unit and integration suites and the workflow Huntress tests.

**Runtime evidence:** on the workspace stack, show portal-admin calls to status, mappings and disconnect refused with the integration row unchanged, and an MSP Admin connecting to the emulator through the variable.

## 6. Decisions and follow-ups for Human Review

| | Decision | Recommendation |
| --- | --- | --- |
| D1 | Move Huntress from `settings` to `system_settings`, which may remove access from some custom MSP roles? | Yes; it matches the catalog and the other RMM files |
| D2 | Refuse a non-Huntress `HUNTRESS_API_BASE_URL` in production? Action1 trusts its variable everywhere. | Refuse, as the finding suggests |
| D3 | Fail closed on untrusted stored URLs, or reset them silently? | Fail closed. Before release, someone with production access should count `provider = 'huntress'` rows whose `instance_url` is neither null nor the vendor origin |

Follow-ups, not in this card:

1. `updateHuntressOrganizationMapping` finds a mapping by `mapping_id` alone (`actions:421`), so an authorized user could edit another provider's mapping in the same tenant through it. It is small enough to add here if the captain wants.
2. Restrict or validate the Tanium and Tactical hosts, and add DNS pinning and redirect refusal to Hudu.
3. Add an explicit MSP check to the RMM files that rely only on the permission catalog, ideally through one shared wrapper.
4. Huntress workflow actions require `settings:update` for the workflow's actor (`registerHuntressWorkflowActions.ts:70`). Decide whether they should use `system_settings` too. Whether a portal user can be that actor was not checked.
5. If D3's count finds untrusted URLs, treat it as a possible incident: review those rows and rotate the affected Huntress keys.
