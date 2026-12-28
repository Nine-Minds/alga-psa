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
