# UniFi and Hudu outbound security implementation

Plan `pl-f94025f9`, revision 1. The original five reports are preserved in [source-findings.md](source-findings.md).

## Findings verified on main

Baseline `ecd1fe7b1aa18183c29be6270870e53da6ee5051` was both the starting branch and `origin/main`. The same paths were checked at the plan's original main revision, `88c634d5b5a61bde788e9506412a4ca845e454e6`.

| Finding or verify-first feature | Evidence at the starting revision | Resolution |
| --- | --- | --- |
| F001, 42434e43 | `ee/server/src/lib/actions/integrations/uniFiActions.ts:249,271,288,295` already delegates to `credentials/credentialService.ts:122,176,234`. The stored-key reassignment reported for the original save path was addressed before this change. The connection test at `uniFiActions.ts:423,431` used fleet and accepted no draft input. | T001 retains the action gate. Trust changes are part of the destination and draft tests use the same gate. |
| F002, baa9e7f9 | `ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts:174,177` commits the key and URL separately. `fleetClient.ts:159` consumes the separate values. | T002, T003 and T019 cover publishing an envelope, interruption, and cleanup ordering. |
| F003, 2311c272 | `ee/server/src/lib/integrations/unifi/unifiApiClient.ts:141–165,223–228` accepts HTTP and sends the key. | T004, T011 and T012 cover HTTPS, certificate trust, and legacy HTTP credentials. |
| F004, 21dcf4ad | `ee/server/src/lib/integrations/unifi/unifiApiClient.ts:271,279,330–379` buffers full bodies and trusts remote page sizes. | T006 and T007 exercise the byte and record bounds. |
| F005, 454d7394 | `ee/server/src/lib/integrations/hudu/huduClient.ts:157–165,382–385,592–633` has an unguarded Axios adapter and checks literal hosts. The connection test accepts a generic success body. | T009, T010, T014 and T015 exercise the Node Axios adapter and connection probe. |
| F007 | `ee/server/src/lib/integrations/unifi/unifiApiClient.ts:223` leaves redirect handling to fetch. The origin override at line 33 already comes from deployment configuration. | T005 and T016 cover refusal, and T017 retains the deployment-only origin. |
| F014 | `ee/server/src/lib/actions/integrations/huduActions.ts:215–216` still writes separate names (`201–202` at the earlier revision). `ee/server/src/lib/integrations/hudu/secrets.ts:54–65` independently falls back for each component. | T013 and T020 cover atomic write, legacy reuse, and whole-pair environment fallback. |
| F016 | The two constructions are `ee/server/src/lib/integrations/unifi/credentials/credentialService.ts:97` and `fleetClient.ts:131`. Device sync reaches fleet via `sync/deviceSyncStrategy.ts:24`, alert reconciliation via `alerts/reconciliationFetcher.ts:265`. | T022 guards the construction sites and drives actual fleet-built children through the sync and alert code paths. |

## Persistence and rollout

- The runtime factory imports the hardened filesystem provider from `LazyFileSystemSecretProvider.ts`. Its same-directory temporary file is synced and renamed atomically at baseline `packages/core/src/lib/secrets/fsSecretCore.ts:648,665`. The separate older filesystem class is outside the active factory. Vault KV v2 stores the envelope in its tenant document. Every tenant document mutation now uses the document version as a compare-and-set precondition, including cleanup. Neither provider needs a database schema change.
- `unifi_credential:<id>` and `hudu_credential` contain version 1 JSON. A tenant advisory lock serializes lazy publication, credential replacement, and deletion across app replicas. Connection verification precedes publication in settings actions. An envelope is authoritative over leftovers, and an unreadable or invalid envelope fails closed. Legacy names are removed after successful publication. A cleanup error leaves the authoritative envelope usable. Disconnect clears legacy sources before removing the committed envelope.
- Legacy split names carry neither a shared generation nor a recorded controller certificate. Migration checks that both fields come from one provider, checks the UniFi mode and overlapping named/unnamed copies, and checks the prior Hudu URL when a row supplies one. A historically interrupted pair can still be indistinguishable from a complete, plausible pair from the same provider. Reconnect tenants with a known or suspected interrupted legacy rotation before sync resumes. Reconnecting with a fresh key also repairs missing, malformed, or conflicting legacy data.
- Deploy compatible readers and writers together across web processes and workers. Drain old readers and writers before deploying the envelope readers. Lazy migration starts on the first read. Rollback to a release that only understands split names requires reconnecting because a successful migration may have removed those names.
- For a saved HTTP UniFi controller, enable HTTPS on the controller, then replace the credential with its HTTPS URL and a new API key. The old URL stays in place until replacement succeeds. For a private CA, paste one PEM trust anchor of at most 16 KiB and configure the controller to serve its intermediate chain. For a self-signed controller, paste its PEM certificate. The URL hostname or IP must match the certificate. Changing or clearing the trust anchor requires a new key.
- Configure the final endpoint directly when a front door sends a 3xx. If the API path itself redirects, configure the front door to serve that path directly. Use the deployment setting for Site Manager. Changing that deployment URL requires replacing keys previously committed to the old destination. Unmigrated Site Manager keys have no historical origin recorded and adopt the deployment URL at migration.
- In a composite deployment, the configured write provider supplies committed envelopes. If a read-only provider contains legacy tenant names, remove those names at their source before disconnecting. Hudu's separate environment pair remains available when tenant credentials are absent.

## Transport decisions

- The core policy validates literal addresses, rejects mixed DNS answer sets that contain a disallowed address, and gives the verified answers directly to the socket. UniFi allows public addresses and RFC1918 addresses for local controllers. Hudu uses the public-only policy and disables proxy inheritance. UniFi and Hudu refuse every 3xx. The shared GET helper can follow up to three validated hops on explicit opt-in, drops credential headers when the origin changes, and refuses HTTPS downgrades.
- `packages/integrations/src/lib/outboundUrlPolicy.ts`, `server/src/lib/net/safeFetch.ts`, and `server/src/lib/net/publicAddress.ts` were already forwarding modules in the starting revision. The shared runtime classifiers in `shared/lib/net/publicAddress.ts`, `shared/lib/net/outboundTarget.ts` and `shared/services/net/outboundAddressPolicy.ts` serve callers with different address or exception semantics. Their `LEVERAGE` comments record the reason to keep those implementations. Auth geolocation has a separate classifier for inbound GeoIP lookups.
- UniFi requests up to 100 Site Manager hosts or 200 controller resources per page. A 2 MiB decoded limit allows roughly 10 KiB per controller record on a full page. Generic error body reads stop at 8 KiB and report only status. A list stops with an error above 10,000 records or 32 MiB of decoded page data. Hudu's 4 MiB decoded cap accommodates rich-text articles and custom fields in a 25-record page. A Hudu collection stops with an error above 25,000 records or 64 MiB of decoded page data. These limits derive from request shapes and fixture sizes. Production payload percentiles were unavailable. Status and body shape matter independently during a connection check.

## Regression mapping

| Tests | Suites |
| --- | --- |
| T001, T002, T003, T012, T017, T019, T020, T021, T022 | `outboundCredentialBinding.integration.test.ts` exercises a migrated Postgres schema, real tenant queries, an in-memory secret provider, and recording fetch. |
| T004–T011, T014–T018 | `outboundIntegrationTransport.test.ts` covers bounds and the real Axios and Undici transports. The public fixture cases use a network namespace with local addresses for the public origin, metadata and private destinations. |
| T013 | `huduConnectionActions.test.ts` interrupts credential publication during connect. |
| T021, T022 | `unifiCredentialsPanel.component.test.tsx` and `unifiClientConstruction.test.ts` cover the settings form and enumerate constructors. |

## Verification commands

The application server was not started for verification. The HTTP and TLS tests use ephemeral listeners. Database test rows are rolled back after each test. Use Node.js 22 or later, OpenSSL, and Postgres with the CE and EE schemas.

```sh
npm -w @alga-psa/core run build
npm exec -- tsc -p packages/core/tsconfig.json --noEmit
(cd packages/core && ALGA_TEST_PRIVILEGED_CHOWN=1 ../../node_modules/.bin/vitest run -c vitest.config.ts safeFetch secrets)
NODE_OPTIONS=--max-old-space-size=12288 npm --prefix ee/server run typecheck
npm run build:ee
NODE_OPTIONS=--max-old-space-size=20480 npm run build:ee
(cd server && EDITION=ee NEXT_PUBLIC_EDITION=enterprise NEXT_DIST_DIR=node_modules/.cache/outbound-focused-next \
  NODE_OPTIONS=--max-old-space-size=6144 npm run build:enterprise -- --experimental-build-mode compile \
  --debug-build-paths 'src/app/msp/settings/integrations/page.tsx,src/app/api/integrations/hudu/route.ts')
(cd ee/server && ../../node_modules/.bin/vitest run -c vitest.unit.config.ts unifi hudu outboundIntegrationTransport)
(cd ee/server && OUTBOUND_TEST_DB_NAME=server TEST_DB_NAME=outbound_verification_test \
  DB_HOST=127.0.0.1 DB_PORT=5432 DB_PASSWORD_ADMIN=/run/secrets/postgres_password \
  ../../node_modules/.bin/vitest run -c vitest.integration.config.ts outboundCredentialBinding)
rg -n '192\.168\.0\.0|172\.16\.0\.0|100\.64\.0\.0|a === 192 && b === 168|fe80::' \
  packages/ ee/server/src/lib/integrations shared/lib/net shared/services/net server/src/lib/net --glob '*.{ts,tsx}'
rg -n 'LEVERAGE: pattern outbound-url-policy' packages shared server/src/lib/net
node scripts/validate-translations.cjs
git diff --check
cmp .alga-dev/plan/source-findings.md ee/docs/plans/2026-11-12-security-outbound-endpoint-credential-binding/source-findings.md
```

The DB suite can bootstrap a disposable database with the combined CE and EE migrations if `OUTBOUND_TEST_DB_NAME` is absent. In Seattle, `OUTBOUND_TEST_DB_NAME=server` uses the already migrated workspace schema. The two public-origin transport cases require a test-owned certificate and the private network namespace below.

```sh
fixture_dir=$(mktemp -d /tmp/alga-outbound-public.XXXXXX)
trap 'unlink "$fixture_dir/controller.key"; unlink "$fixture_dir/controller.crt"; rmdir "$fixture_dir"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -subj '/CN=controller.example.test' -addext 'subjectAltName=DNS:controller.example.test' \
  -keyout "$fixture_dir/controller.key" -out "$fixture_dir/controller.crt"
sudo -n unshare --net bash -c '
  ip link set lo up &&
  ip addr add 8.8.4.4/32 dev lo &&
  ip addr add 10.0.0.5/32 dev lo &&
  ip addr add 169.254.169.254/32 dev lo &&
  cd /home/alga/alga-psa/ee/server &&
  runuser -u alga -- env ALGA_OUTBOUND_PUBLIC_FIXTURE_IP=8.8.4.4 \
    ALGA_OUTBOUND_FIXTURE_CERT="$1/controller.crt" ALGA_OUTBOUND_FIXTURE_KEY="$1/controller.key" \
    NODE_EXTRA_CA_CERTS="$1/controller.crt" \
    ../../node_modules/.bin/vitest run -c vitest.unit.config.ts outboundIntegrationTransport
' _ "$fixture_dir"
```

The existing UniFi schema migration suite uses its own throwaway database. It ran using a temporary Vitest config with `test.include` set to `src/test/integration/unifiCredentialsMigration.integration.test.ts` and the workspace PostgreSQL connection. Both existing migration tests passed.

## Verification results

- EE regression suite passed 1,008 tests in 61 files. The two public-policy fixture cases skipped in the ordinary environment ran in the private network namespace. The namespace run passed all 17 transport cases, including the dedicated Axios adapter cases.
- The migrated Seattle Postgres suite passed eight cases. The standard disposable combined-migration setup also passed the seven-case suite before the fleet TLS test was added. The two original UniFi migration cases passed.
- The core package built and passed TypeScript checking. Its networking and secret-provider suites passed all 136 cases with the existing privileged fixture-chown option. `(cd shared && ../node_modules/.bin/vitest run -c vitest.config.ts outboundTarget outboundAddressPolicy safeFetch)` passed 67 cases.
- The EE TypeScript check passed with a 12 GiB V8 heap. The default heap in this workspace exhausted memory on the initial attempt.
- The route-scoped production EE Webpack compile succeeded. Its output contains the integrations settings page and Hudu API route. The default full EE Webpack build exceeded the worker’s 8 GiB V8 heap.
- Translation validation passed across all 11 non-English and pseudo-locales.
- The address audit found the existing shared and GeoIP classifiers described above. The original source findings compared byte for byte with the board copy.

## Draft recovery

Recovery started from `3fb5cb7ad388f50d3b9e71d0654d547e7a809d58`. All five plan files were committed. The 16 feature definitions and 22 test definitions match board revision 1 apart from completion flags. The source findings match byte for byte.

- F001 and F016, T001. UniFi now distinguishes an omitted controller URL from an explicit clear in `credentials/destinationBinding.ts`. Null, empty, and whitespace-only URLs are rejected before a stored key can be reused. A local credential with a fresh key still requires a valid URL. The destination-binding unit suite exercises each representation.
- F014, T013 and T020. A Hudu connection probe can finish after another settings action rotates the key and URL. `connectHudu` now compares the reused pair with the current pair inside the tenant credential lock before publishing. The connection action test commits a replacement during the probe and checks that the stale reconnect cannot overwrite either the envelope or the connection row.
- The saved default production build exceeded the 8 GiB worker heap. The saved 20 GiB retry compiled the full Webpack graph and generated 78 static pages. Its log ends during build-trace collection without a successful exit record. The saved route-scoped compile emitted the integrations settings page and Hudu API route.
- The recovery route-scoped production compile exited successfully and emitted both paths on the repaired code.
- The recovery full EE production build ran `NODE_OPTIONS=--max-old-space-size=20480 npm run build:ee` on the repaired source in `e42249370ca63218fcd2a34571e59f71364b3b66`. Webpack compiled in 21.8 minutes, generated 78 of 78 static pages, completed build tracing, and exited 0. The separate EE TypeScript check supplied type validation.
- Recovery passed 1,012 EE regression cases in 61 files, eight cases against the migrated Seattle schema, and all 17 cases in the isolated transport suite. Both ordinary-environment skips ran in the isolated suite. The EE TypeScript check and translation validation passed. The committed range audit found only the existing classifiers and their applicable `LEVERAGE` markers.
- The application container was stopped. The workspace source timer and source service were stopped after automatic reconciliation recreated the server. Postgres remained available for the migrated-schema tests.

## Endpoint-handling review

- Hudu refuses an ambiguous API suffix before probing the endpoint or writing the credential. Accepted instance URLs normalize to the same subpath during validation, persistence, and reload. The migrated-schema test uses the real Axios adapter to assert the request path after connect and after the envelope is read. It also verifies that ambiguous input sends no requests with either a fresh key or a stored key.
- UniFi skips the credential lookup when a candidate is tested before an integration exists. The migrated-schema test exercises the action with a fresh key and with a missing key. Only the fresh-key candidate reaches the transport, and the test creates no integration row or secret.
- The review fixes passed 1,012 EE regression tests, 10 migrated Postgres cases, all 17 isolated transport cases, and the EE TypeScript check. The isolated transport run covered both cases skipped by the ordinary regression run.

## Hudu database-failure repair

The repair started at `cbf963e7be375eb9b14ded4b0dc8bbdaa38537c6`. Code, regression tests, and the [administrator release note](../../../../docs/plans/2026-11-12-security-outbound-endpoint-credential-binding-release-notes.md) are in `e52ff52b790bc486c4ce5f2eb85c1191c50c2260`.

- Validated settings writes publish one version 1 Hudu envelope under the existing tenant advisory lock. For new connections and rotations, the envelope's generation is the same timestamp written to the existing `hudu_integrations.connected_at` column. The writer advances past both the database timestamp and the last published timestamp, including an envelope left by a failed transaction. The reader requires the normalized URL and, when present in the envelope, the generation and active row to match. This uses the existing EE schema.
- A failed database update, failed commit, or interruption after publication leaves the replacement envelope unreadable until a successful reconnect. Readers reject a mismatch before considering another source. Older envelopes and split pairs compare the URL when the row has one. The environment pair is available when tenant secrets are absent and its URL agrees with any saved instance. The historical limitation for plausible complete split pairs remains.
- Connection status and stored tests report the reconnect message. Sync and mapped reference lists use the credential gate. Cache hits check the connection and are scoped to its generation, including across replicas. A company-list refresh checks the generation under the lock before storing results, so a response from an earlier connection cannot repopulate the current cache.
- A successful instance change resets sync progress, removes instance-specific settings and tenant Hudu mappings in the same transaction as the row, and clears local reference lists. Same-instance rotations keep mappings and configuration. Disconnect continues to retain mappings. Key names and provider layout stay compatible with the existing envelope rollout. All web and worker readers must deploy together for the new generation check to take effect.
- Against `cbf963e7be37`, the new regression first failed when the fresh credential read resolved the replacement pair after PostgreSQL rolled back the instance change. The repaired migrated-schema regression rejects that read, the settings and API status, cached company and reference reads, and a tenant sync without any outbound call. It recovers to B, retains the second tenant's credentials and mapping, and retains B's settings and mapping on same-instance rotation. The action suite also simulates a commit failure after a successful transaction callback on first connect, different-instance reconnect, and same-instance rotation.

### Feature and test scope

| Feature IDs | Checks on the repair |
| --- | --- |
| F001, F016 | T001 and T022 exercise destination decisions, both client constructors, sync and alert polling. The original save gate was already present at `ecd1fe7b1a`, at `uniFiActions.ts:249` and `credentialService.ts:234`. The repaired verification adds a certificate-change assertion at the actions. |
| F002, F012 | T002, T003 and T019 cover one-write UniFi persistence, schema-backed isolation, and legacy migration failure and cleanup. |
| F003, F008, F009 | T004, T011, T012 and T021 cover HTTPS enforcement, wrong certificate and hostname followed by successful TLS, legacy HTTP reconnect, PEM bounds, and fresh-key gating. |
| F004, F010, F011 | T006 and T007 cover declared and streamed byte limits, error responses, per-page sizes, aggregate record and byte limits, and the maximum page count. |
| F005, F006, F007, F013, F015 | T005, T008–T010 and T014–T018 cover both adapters, real socket lookup, redirect and downgrade handling, invalid Hudu company lists, deployment-controlled Site Manager, and test exceptions. The source diff adds no address classifiers or egress changes. |
| F014 | T013 and T020 and the new repair scenarios cover Hudu writes, rollback and commit failures, same-instance rotation, legacy migration, fallback, cache, and recovery. |

All 16 feature and 22 test completion flags stayed in place. The four tracked plan files outside this scratchpad remained byte-identical to the starting revision. The untracked board plan was left untouched.

### Review packet and workspace

- Current HTML guide and sanitized verification evidence are served at `http://100.89.126.10:4174/index.html` and `http://100.89.126.10:4174/repair-verification.txt` from `/home/alga/card-review/28d95b9d-74e8-4d2e-a28f-0c1d33219321/`.
- The prior guide, recording and fixture evidence are indexed at `http://100.89.126.10:4174/cbf963e7be37.html` and refer to `cbf963e7be37`. The historical guide's QA login values were removed. Prepare Human Review owns the fresh walkthrough. Start with A → rejected B update → fresh status, sync, and cache reads → successful B reconnect.
- The app was running when Draft began and was stopped. A workspace source service invocation independent of its stopped timer recreated it at 00:20 ET. Draft restored the existing `$XDG_RUNTIME_DIR/alga-outbound-recovery-hold` marker and stopped the app again at 00:23 ET. Final verification was started after the hold was restored. The server is handed off stopped with the hold active.
- Test coverage uses real PostgreSQL and the real transports against isolated fixtures. A production Citus cluster, live vendor accounts, and jobs already underway across a successful switch require separate validation.

### Repair verification commands

Use the existing namespace recipe and suite commands above. The final build ran from the repository root in an isolated network namespace with only loopback up.

```sh
sudo -n unshare --net bash -c 'ip link set lo up && runuser -u alga -- env \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=20480 npm run build:ee'
```

The Hudu migration and persistence suites selected by `hudu-` ran serially against a disposable database whose schema was copied from migrated Seattle PostgreSQL. The temporary database was seeded with a synthetic tenant and dropped on exit. The two UniFi migration cases ran in the suite's own throwaway database. No fixture credentials or generated build output are tracked.

### Repair verification results

| Check | Current result |
| --- | --- |
| Starting revision red check | One expected failure. PostgreSQL rejected the B update, yet a fresh credential read returned B. |
| Migrated outbound lifecycle | 11 passed, including the Hudu database failure and recovery and the UniFi destination-gate checks. |
| Existing Hudu database suites | 19 passed across six files. |
| Existing UniFi schema migration | 2 passed. |
| EE regressions | 1,017 passed across 61 files. Two real-transport fixtures skipped in this environment and passed in isolation. |
| Isolated transport | 18 passed. Includes real Axios and Undici socket tests and the added UniFi maximum-page and aggregate-byte cases. |
| EE TypeScript | Exit 0 with a 12 GiB V8 heap. |
| Translation validation | 11 locales, zero errors or warnings. |
| Whitespace, plan and scope | `git diff --check` passed. All five plan files, 16 feature flags and 22 test flags verified. |
| Core and shared policy suites | 136 core networking and secret-provider cases and 67 shared policy cases passed. |
| Full offline EE production build | Exit 0. Webpack compiled in 26.9 minutes, generated all 78 static pages, completed trace collection, and emitted the Hudu API and integrations settings routes. |

## Hudu tenant-sync review follow-up

The two migrated-schema variants failed at `2571f8314c`. With instance B published and the database update rejected, tenant sync resolved a summary for both a mapped and an unmapped tenant.

The tenant sync entry point now uses the same committed credential resolver as the Hudu client before loading mappings, phase settings, or the audit actor. A binding mismatch records `sync_status=error` and the reconnect message, then rejects the run so manual actions and the scheduled job report failure. The previous `last_full_sync_at`, `last_synced_at`, and run summary are preserved. Both database variants assert zero outbound requests and a successful sync after reconnect. The mapped variant retains the cache, mapping, and rotation coverage.

- Migrated PostgreSQL outbound lifecycle had 12 passing cases. The focused tenant sync and action suites had 25 passing cases.
- The EE regression selector had 1,018 passing cases in 61 files. Both ordinary transport skips passed in the 18-case isolated run. EE TypeScript and whitespace checks passed.
- The application remained stopped under the source hold. The previous full offline build is pinned to `e52ff52b790b`. This follow-up verified the sync change through the suites and typecheck above.
- The guide at `http://100.89.126.10:4174/index.html` links to `hudu-sync-verification.txt` and retains the earlier repair packet. For live review, repeat the rejected B update with and without mappings, observe the persisted sync error and previous successful timestamps, then reconnect and sync again.

## UniFi Site Manager override follow-up

At `e315f3424809`, a nonempty `UNIFI_SITE_MANAGER_BASE_URL` enabled both HTTP and `allowUnsafeAddresses`. The shared transport skipped its literal address check and allowed prohibited DNS answers to reach the socket. The deployment setting still selects the Site Manager origin and permits HTTP under the shared public-only policy. The address exception now also requires `UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES=true` and `NODE_ENV=development` or `NODE_ENV=test`. A private smoke simulator needs both settings in one of those environments. Production enforces the address checks even when the simulator flag is set. The shared classifier, guarded resolution, redirect checks, TLS verification, and response limits continue to handle requests.

### Regression evidence

- T008, T016, and T017 ran against the original implementation before the code change. The 50-case isolated run had 32 expected failures and 18 passes. Reachable prohibited targets recorded one TCP connection, one HTTP request, and one fixture credential delivery per attempted request. The repaired run passed all 50 cases. Literal and DNS tests cover IPv4 and IPv6 loopback, link-local and metadata, RFC1918, IPv6 unique-local, unspecified addresses, and IPv4-mapped IPv6. The real Undici client rejects a mixed answer set and a prohibited second resolution after a permitted preflight. Listeners recorded zero connections, requests, and credential deliveries for the blocked cases.
- The same isolated suite verifies a production HTTP override that resolves to a locally assigned public-classified address, explicit simulator opt-in in both development and test, real Hudu Axios redirects and bounds, and production TLS to an allowed private UniFi controller. The local controller case checks wrong trust and hostname, then succeeds with the configured CA and matching hostname.
- The migrated PostgreSQL suite passed all 12 cases. It checks tenant action payloads and stored UniFi fields against the deployment origin in production mode. Existing tests cover mode, destination and CA binding across actions, fleet, sync, and alerts, plus failure-safe persistence and lazy migration. The mapped and unmapped Hudu tests reject a sync after a failed instance change, persist the reconnect error, preserve both previous successful timestamps and the run summary, record zero outbound requests during the failed sync, and pass after reconnect.
- The isolated suite uses the namespace recipe above with additional IPv4 loopback-interface addresses `10.1.2.3/32`, `172.16.2.4/32`, `192.168.1.2/32`, and `169.254.2.2/32`, and IPv6 addresses `fc00::1/128` and `fe80::1/128` with `nodad`. The namespace has no external interface. The repaired literal cases require the configuration rejection and every prohibited case checks listener counters.

### Prepare Human Review

Recommend approving the implementation based on the isolated transport, migrated database, and EE verification. Approve the guide after its setup and linked evidence have been checked for QA login values and other secrets, and it accounts for all five findings at the published revision.

Start with the production override and the zero-connection cases above. Then repeat the Hudu instance-change failure for a mapped and an unmapped tenant. Capture the error, previous successful timestamps and summary, outbound request counts before and after the failed sync, and the subsequent successful reconnect and sync. The existing guide for `e315f3424809` records live UniFi HTTPS and stored-key verification and live unmapped Hudu fail-closed recovery. The mapped and unmapped database rejection evidence on this repair comes from automated tests. The repair used isolated test fixtures and the migrated Seattle database. Live vendor accounts and production Citus were outside this verification.

The five-finding evidence is split across T001/T022 for stored-key reuse, T002/T003/T019 for persistence, T004/T011/T012/T021 for HTTPS and certificate trust, T006/T007 for response and collection bounds, and T009/T010/T014/T015 for the real Hudu redirect, DNS, and response enforcement. T013/T020 and the Hudu follow-up cases cover generation mismatch, failed operation, and recovery.

### Verification results

| Check | Result |
| --- | --- |
| Original revision, isolated transport with new regressions | 32 expected failures, 18 passed. |
| Repaired isolated transport | 50 passed, zero skips. |
| Migrated PostgreSQL outbound credential binding | 12 passed. |
| EE UniFi, Hudu, and outbound transport regressions | 1,019 passed in 61 files. The 33 namespace-only skips all passed in the isolated run. The historical selector had 1,018 passes and 2 skips. The replacement for the old loopback-success test adds two explicit simulator cases in the ordinary lane and checks production HTTP success in isolation. |
| EE TypeScript | Passed with no diagnostics. Ran offline with a 12 GiB V8 heap after the EE regression run. |
| Offline EE production build | Passed with the repository's `build:enterprise:turbo` command on Node 22.24.0. Compiled in 6.9 minutes, generated 78 of 78 static pages, and emitted the Hudu API and integrations settings routes. Turbopack reported 20 warnings, including broad dynamic filesystem tracing. |
| Scope and whitespace | Passed. The five tracked plan files retain all 16 feature and 22 test completion records. Only this scratchpad changed within the tracked plan. The board plan was untouched. |

The first concurrent checks were interrupted. The EE regression and typecheck retries ran sequentially and finished before the offline production builds. Webpack exhausted V8 memory at 16, 20, and 24 GiB heap limits. The first Turbopack attempt hit a permission error while tracing the workspace tenant-secrets directory. The successful Turbopack run used a private mount namespace with an empty temporary secrets directory and a network namespace with only loopback. The workspace secrets directory retained its original permissions. The build used `EDITION=ee`, `NEXT_BUILD_CPUS=2`, `NEXT_TELEMETRY_DISABLED=1`, `NODE_OPTIONS=--max-old-space-size=12288`, and a separate build output directory. Webpack build completion remains unverified for this revision.

The application was already running at entry. It was stopped and the marker for the existing reconciliation hold was restored. Verification used isolated listeners and migrated PostgreSQL. The app was left stopped.
