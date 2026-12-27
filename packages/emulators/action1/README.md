# Action1 emulator (`@alga-psa/emulator-action1`)

Action1's public v3 REST API — everything Alga's `Action1ApiClient` calls, plus
the ETP-protected automation surface it deliberately does not call — served on
port **4110** under `/api/3.0`.

Modeled from Action1's public OpenAPI v3 document (embedded in
<https://app.action1.com/apidocs/>) and the API/product documentation pages.
Nothing here was captured from a live Action1 tenant; what is documented and
what is an emulator choice is listed in [../PROTOCOL_PARITY.md](../PROTOCOL_PARITY.md).

## Credentials and default data

| | |
| --- | --- |
| Client ID | `algasim-action1-client` |
| Client secret | `algasim-action1-secret` |
| Base URL | `http://localhost:4110` (Alga appends `/api/3.0`) |

The emulator comes up holding a usable MSP dataset with **no control call**:

- four organizations — *Northwind Traders*, *Emerald City Dental*,
  *Tin Man Manufacturing* and *Rabbit Hole Logistics*. The last one is left
  there on purpose so a tester can map it through **Add new client**;
- 25 endpoints across them on all four platforms (Windows, Windows Server,
  macOS, Linux), some `Disconnected` with a `last_seen` five days old, some
  `reboot_required: Yes`, some with critical missing updates and critical
  vulnerabilities, each with installed software.

Every id is deterministic, so a restarted emulator serves the same endpoint ids
and the assets Alga synced earlier still match.

## Run it on a slot

```bash
# Build the host, this package and the suite once per checkout.
npx nx run-many -t build -p @alga-psa/emulator-host @alga-psa/emulator-action1

# Serve Action1 alone on 4110 with the control API on 9500.
node packages/emulators/host/dist/cli.js serve -m @alga-psa/emulator-action1

# …or the whole suite: cd packages/emulators/suite && npm run build && npm start
```

Then point the app at it. `server/.env.local`:

```
ACTION1_API_BASE_URL=http://127.0.0.1:4110
```

`ACTION1_API_BASE_URL` is a **deployment-level** override read from the server
environment only. It is never tenant input, never stored in `rmm_integrations`
and never editable in the settings UI. With it unset, Alga talks only to the
five fixed `https://…action1.com` origins the region select offers. With it
set, the token call, every API call and the remote-session URL check accept
that origin instead (plain http allowed), while the region select keeps working
exactly as it does in production.

Restart the Next dev server after editing `.env.local`, then connect under
**Settings → Integrations → RMM → Action1** with the credentials above (any
region), press **Test connection**, then **Sync Organizations**.

## Wire surface

| Route | Behaviour |
| --- | --- |
| `POST /api/3.0/oauth2/token` | `client_id` + `client_secret`, JSON or form encoded; `{ access_token, refresh_token, token_type: Bearer, expires_in: 3600 }`. Wrong credentials answer 401 |
| everything else | Needs `Authorization: Bearer <token>`; a missing, unknown, revoked or expired token answers 401 |
| `GET /organizations`, `GET /organizations/:orgId` | `id`, `type`, `self`, `name`, `description` |
| `GET /endpoints/managed/:orgId` | `:orgId` may be `all`. Every field the mapper reads, `Yes`/`No` booleans, `YYYY-MM-DD_HH-mm-ss` dates, `online_status` derived from `last_seen` (`SUCCESS` ≤ 7 days, `WARNING` 8–30, `ERROR` > 30) |
| `GET /endpoints/managed/:orgId/:endpointId` | One endpoint; 404 when it is not in that organization |
| `GET /installed-software/:orgId/data/:endpointId` | `Name`, `Vendor`, `Version`, `Install Type`, `Platform`, `Update Status`, `Install Location`, `Installed For`, `Install Date` |
| `POST /endpoints/managed/:orgId/:endpointId/remote-sessions` | 201 with `connected: "no"`; Windows only (Mac/Linux answer 400) |
| `GET …/remote-sessions/:sessionId` | Flips to `connected: "yes"` after two polls and then carries `remote_session` |
| `POST /automations/instances/:orgId` | Answers the way an ETP tenant does to an unsigned body: 403 `ETP_SIGNATURE_REQUIRED`. A body with `signatures` is accepted. Modeled for phase 4; Alga never calls it |
| any other `/api/3.0` route | 501 with `code: EmulatorUnsupportedOperation` |

`missing_updates` and `vulnerabilities` come back **only** with `fields=*` or
the named field, because Action1 documents them as 10–20× slower to calculate.

Every list is offset-paged: `from` / `limit` (1–200, default 100) in, and
`{ items, total_items, limit, next_page?, prev_page? }` out. An out-of-range
`from`/`limit` answers 400 rather than being clamped.

## Controls

```bash
alias algasim='node packages/emulators/host/dist/cli.js'

algasim state  action1 organizations
algasim seed   action1 organization -p '{"name":"Acme Rockets"}'
algasim seed   action1 endpoint -p '{"organization_id":"<org id>","name":"WS-900","platform":"Windows"}'
algasim action action1 endpoint-offline -p '{"endpointId":"<id>","minutesAgo":2880}'
algasim action action1 set-patch-state -p '{"endpointId":"<id>","missing_updates":{"critical":3,"other":0}}'
algasim clock  advance 25h
```

| Kind | Name | What it does |
| --- | --- | --- |
| action | `configure` | Client id/secret, enterprise id, the requests-per-minute ceiling (0 = off) with its `retry_after`, the bearer lifetime, and `maxPageSize` — the largest page served whatever `limit` was asked for (0 = serve the requested limit), since Action1's real maximum is undocumented |
| action | `revoke-tokens` | Every issued bearer answers 401 from now on |
| seeder | `organization` | Add an organization (`count` for many) |
| action | `rename-organization` / `remove-organization` | The rename a rediscovery must pick up, and the "customer left" path (removes its endpoints too) |
| seeder | `endpoint` | Add a managed endpoint, with platform, status, counts, `lastSeenMinutesAgo` and software |
| action | `endpoint-offline` / `endpoint-online` | Disconnect with a backdated `last_seen`, or reconnect |
| action | `set-reboot-required` | Set or clear `reboot_required` |
| action | `set-patch-state` | Set or clear missing-update and vulnerability counts |
| action | `update-endpoint` / `remove-endpoint` | Patch any field; drop an endpoint from the listing |
| seeder | `software` | Replace one endpoint's installed-software rows |
| fault | `rate-limit` | The next N requests answer 429 with `details.retry_after` |
| fault | `operation-fault` | Fail one operation (or a trailing-`*` prefix, or `*`) N times with any status |
| fault | `slow-listing` | Delay every paged listing by N ms |
| fault | `total-items-drift` | `total_items` grows from the second page onwards |
| fault | `duplicate-ids` | Every page after the first repeats its first item |
| fault | `malformed-page` | `items` comes back as a string |
| fault | `remote-session-stuck` | Sessions are created but never connect |
| fault | `remote-session-refused` | Session creation answers 403 (ETP / no `remote_connect`) |

Grace periods run on the shared virtual clock: `algasim clock advance 25h`
expires bearer tokens and ages `last_seen`, which is what the offline condition
measures. The *app's* clock is real, so a condition whose grace period Alga
measures (reboot-required) is exercised by lowering the grace period in the
Action1 settings card, not by advancing the emulator clock.

State views: `config`, `organizations`, `endpoints` (always with their counts),
`software`, `remote-sessions`, `automations`, `tokens` (masked),
`operation-faults`, `listing-faults`.

## Tests

- Wire contract: [`tests/rest.test.ts`](tests/rest.test.ts) — token grant,
  paging, the `fields=` gate, software, remote sessions, ETP, every fault.
- Alga's real client, service, device sync, software rotation, remote desktop
  and alert fetcher against this emulator over HTTP:
  `ee/server/src/__tests__/integration/action1EmulatorApiClient.integration.test.ts`
  and `action1EmulatorDeviceSync.integration.test.ts`.
- Full lifecycle scenario:
  [`../suite/scenarios/action1-endpoint-lifecycle.yaml`](../suite/scenarios/action1-endpoint-lifecycle.yaml).
