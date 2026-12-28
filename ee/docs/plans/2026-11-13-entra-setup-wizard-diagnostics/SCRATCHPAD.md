# Scratchpad — Entra setup wizard diagnostics

## Origin

The community support report concerned a self-hosted appliance that could not
complete its first preview. PSA ticket `alga-2026-0003822` tracks the work.

## Implementation decisions

- The wizard uses the existing diagnostics dialog, including selected-client
  diagnostics. A stored active connection comes from the status action, which
  already requires Entra read access. Diagnostics endpoints enforce their
  existing read gate.
- Connect, Discover, Map, and Preview & pilot offer the action with a stored
  connection. A preview failure also offers an inline action. The API's literal
  `Entra preflight failed.` selects the localized hint. Specific operator messages
  display as returned.
- Navigation recommendations map `connection` → Connect and `clients` → Map.
  The dialog shows remedy text without a navigation button when the destination
  is locked or has no wizard equivalent. The console keeps its existing tab
  navigation.
- Preflight requests propagation of directory user-read exceptions from both
  adapters. Sync and diagnostics callers retain incomplete snapshots and their
  existing treatment of unavailable optional data.
- The route helper logs the tenant, route, fallback, and redacted exception
  name, message, and stack when it chooses a fallback. Discovery, mappings
  preview, and preflight supply context, as do the existing mappings list,
  confirm, groups, and remap callers. The legacy message allowlist stays for
  compatibility. The old Microsoft credentials message has no live throw site.
- The internal guide is updated. F014 is implemented in the local `nm-store`
  commit `5cd755ab126434ea50b4a0ce00c371098d31cd19`. It updates the pilot
  instructions, Step 7, and “Run connection diagnostics” in
  `packages/nm-store/src/site/content/docs/microsoft-entra-sync-integration.md`.
  The public guide is unpublished.

## Offline verification

Run the Vitest commands from `ee/server`.

- `../../node_modules/.bin/vitest run --config vitest.entra-diagnostics.config.ts`
  passed 46 tests across four files for T001–T005.
- `../../node_modules/.bin/vitest run --config vitest.unit.config.ts entra cipp directProvider`
  passed 849 tests across 84 files.
- `../../node_modules/.bin/vitest run --config vitest.unit.config.ts entraDirectTokenRefresh cippTokenService entraDirectorySnapshotCollector entraPilotSyncControl`
  passed 48 tests across four files.
- `../../node_modules/.bin/vitest run --config vitest.unit.config.ts entraOperatorError entraDiagnosticsRedaction entraPreflightRoute`
  passed 18 tests across three files after the final redaction changes.
- `../../node_modules/.bin/vitest run --config vitest.unit.config.ts entraDirectTokenRefresh entraConnectionDiagnostics entraDiagnosticsOauthClassifier`
  passed 37 tests across three files after preserving refresh failure metadata.
- `node scripts/validate-translations.cjs` passed with zero errors and warnings.
  A separate JSON check resolved the preview hint and diagnostics label in all
  12 shipped bundles, including both pseudo-locales.
- `node scripts/check-ee-import-counterparts.mjs` passed.
- `NODE_OPTIONS=--max-old-space-size=8192 npm -w server run typecheck`
  exhausted the V8 heap. The retry uses the 14 GB heap configured for app
  typechecks in CI.
- `NEXT_DIST_DIR=.next-entra-offline NEXT_TELEMETRY_DISABLED=1 npm run build:ee`
  reached Webpack compilation. The run was stopped because the repository's
  EE build guard documents that the Webpack script's default 8 GB heap is
  insufficient. The Turbopack retry uses an isolated output directory and the
  repository's `build:enterprise:turbo` script.
- `NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck`
  passed.
- The first Turbopack run failed when the unchanged jobs conversion worker's
  dependency scan tried to read `secrets/tenants`. Its owner-only permissions
  are part of the running workspace. The offline retry masks `secrets/`
  with an empty read-only directory in a private mount namespace.
  The masked retry cleared that error and was stopped during compilation at
  about 26 GiB RSS to preserve workspace memory.
- The initial EE package typecheck was interrupted to free memory for the
  full Turbopack build. The server typecheck had already passed.
- `NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck`
  passed after replacing an unsupported Testing Library query option with an
  anchored button-name matcher. The final focused Vitest rerun passed all
  46 tests.

The selective Webpack check uses the same private mount namespace and targets
the Entra settings page and API entry points. Run this inside the namespace
with the empty read-only secret directory mounted.

```sh
EDITION=ee NEXT_DIST_DIR=.next-entra-check-scoped NEXT_TELEMETRY_DISABLED=1 \
  NEXT_BUILD_CPUS=1 NODE_OPTIONS=--max-old-space-size=16384 \
  npm -w server run build:enterprise -- --experimental-build-mode compile \
  --debug-build-paths "src/app/msp/settings/integrations/entra/page.tsx,src/app/api/integrations/entra/**/route.ts"
```

The selective build exited successfully, including page data collection and
build traces. Its server bundles contain the wizard diagnostics action,
preflight provider message, and route error logger. The full application build
remains unverified on this workspace. No application server was started or
switched for these checks.

`git diff --check`, `git diff --cached --check`, and the separate `nm-store`
documentation diff check passed.

## CIPP review follow-up

- API client and legacy credential rejections direct operators to reconnect CIPP
  in the Entra integration. The API client message retains the enabled-client
  and role checks.
- CIPP preview reuses the connection probe's transport classifier for errors
  without an HTTP response. It checks the Axios code and wrapped cause for
  TLS, certificate, DNS, refused connection, and socket-timeout errors.
- The focused diagnostics suite passed 52 tests. The CIPP and directory snapshot
  regressions passed 154 tests with
  `../../node_modules/.bin/vitest run --config vitest.unit.config.ts cipp entraCipp entraValidateCipp entraDirectorySnapshotCollector`.
  The preflight route tests exercise both credential types and direct and
  wrapped certificate errors, DNS failure, and socket timeout.
- The EE typecheck, EE import counterpart guard, and staged diff check passed.

## Preview recheck and Direct Graph review follow-up

- An unsuccessful preview clears the previous report for both an error result
  and an exception. The inline diagnostics action remains available. A successful
  retry shows a fresh report and clears the error. The regression tests change a
  field rule before rechecking the same client.
- Direct Graph user reads and Microsoft token refresh classify socket timeouts,
  TLS failures, and recognized network errors from the request or a bounded
  cause chain. Preflight returns operator guidance for these errors. An
  unrecognized failure still returns the protected fallback and logs the
  tenant, route, exception name, redacted message, and redacted stack.

The focused diagnostics suite passed 68 tests across four files. The
`vitest.unit.config.ts entra cipp directProvider` regression run passed 879
tests across 84 files. The targeted pilot, Graph adapter, and token refresh run
passed 31 tests across three files. The server and sebastian-ee typechecks
passed with the 14 GiB heap setting. The EE import counterpart and translation
checks passed. The preview hint and diagnostics label resolve in all 12 shipped
bundles.

The selective Enterprise Webpack compile emitted the Entra settings page and
15 Entra API entry points. The server chunks include the preflight server
action's EE handler and transport guidance. The browser bundle includes the
inline diagnostics action. The compile used one worker and an empty read-only
secret directory in a private mount namespace. Full application build and
browser verification remain outside this result.

### Prepare Human Review

The guide and recording in
`/home/alga/card-reviews/d93bf0d2-2db2-4c55-96e3-1c9e0a5faa20/`
show the earlier revision. Refresh them against the repair revision. Capture
disconnected and restricted states, diagnostics on all four steps with a
saved connection, connection and mapped-client reports, and recommendations
with and without a reachable destination.

Start with a successful preview, change a field rule, and use the existing
Graph fixture's `deny` and `unexpected` faults for separate same-client
rechecks. Confirm the previous report disappears for each failure, open
diagnostics from the error, then clear the fault and verify that retry shows a
fresh report. Pair the unexpected failure with the matching redacted server log.
The fixture returns HTTP 403 and 418. The offline route tests exercise wrapped
transport errors from both Graph and token refresh. Use the isolated, owner-only
fixture secret store for browser evidence and preserve the workspace's original
tenant secret mount and permissions.

Include the local `nm-store` diff from
`5cd755ab126434ea50b4a0ce00c371098d31cd19` for F014. It adds the inline action
under **Preview & pilot** and lists the four setup entry points under
**Run connection diagnostics**.
