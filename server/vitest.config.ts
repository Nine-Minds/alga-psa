import { serverOnlyAlias } from '../scripts/lib/vitest-server-runtime.mjs';
import { coverageConfigDefaults, defineConfig } from 'vitest/config';
import fs from 'node:fs';
import path from 'path';
import { globSync } from 'tinyglobby';
import { environmentProjects, partitionByEnvironment } from '../scripts/lib/jsdom-test-globs.mjs';
import { onUnhandledError } from '../scripts/lib/vitest-unhandled-errors.mjs';
import { DB_SETUP_HOOK_TIMEOUT_MS } from './test-utils/dbSetupHookTimeout';

fs.mkdirSync(path.resolve(__dirname, './coverage/.tmp'), { recursive: true });

// CI runners are UTC and several date-sensitive suites assert against it.
// Default local runs to UTC so results match CI; set TZ explicitly to
// exercise another zone.
process.env.TZ = process.env.TZ || 'UTC';

// With `isolate: true` vitest 4 gives every file a fresh fork. Lanes that run
// without VITEST_RECYCLE_FORKS (the DB-backed integration lanes) are capped at
// one worker in config, where a CLI --maxWorkers cannot lift it into the jsdom/
// node projects; VITEST_RECYCLE_FORKS=1 lanes (unit shards, `npm test`) leave
// the worker count to their CLI --maxWorkers/--fileParallelism.
const recycleForks = process.env.VITEST_RECYCLE_FORKS === '1';

const SERVER_UNIT_INCLUDE = [
  '../ee/temporal-workflows/src/__tests__/integration/**/*.test.ts',
  '../ee/tests/integration/**/*.integration.test.ts',
  'src/**/*.{test,spec}.?(c|m)[jt]s?(x)',
  'migrations/__tests__/**/*.{test,spec}.?(c|m)[jt]s?(x)',
  '../packages/**/*.{test,spec}.?(c|m)[jt]s?(x)',
  // shared/ carries ~120 test files (inbound email, billing schedule,
  // workflow actions) that gated nothing before this line: the CI job
  // passed ../shared as a CLI filter, but filters only narrow the include
  // set, so they silently matched zero files.
  '../shared/**/*.{test,spec}.?(c|m)[jt]s?(x)',
  '../ee/packages/workflows/src/actions/**/*.{test,spec}.?(c|m)[jt]s?(x)'
];

// The visual golden suite launches Chromium + Postgres and depends on
// machine-local fonts; it is a manual template-review tool, never part of
// an unscoped run. Opt in with RUN_VISUAL=1 (see src/test/visual/README.md).
const SERVER_UNIT_EXCLUDE = [
  '**/node_modules/**',
  // `**` never matches a leading `../`, so suites outside server/ need their own pattern.
  ...(process.env.TEST_DB_BACKEND === 'citus' ? [] : [
    '**/*.citus.integration.test.?(c|m)[jt]s?(x)',
    '../**/*.citus.integration.test.?(c|m)[jt]s?(x)',
  ]),
  ...(process.env.RUN_VISUAL ? [] : ['**/src/test/visual/**']),
  // *.db.test.* suites (shared/workflow businessOperations.*) recreate a
  // live Postgres database and mutate DB_* env for the whole fork — they
  // are integration tests by naming convention. The CI unit-coverage job
  // opts out (it runs without a database, same reason src/test/integration
  // isn't in it); local full runs with a DB still include them.
  // Both patterns needed: `**` never crosses the literal `..` segment
  // (dot-directory), so the bare pattern misses ../shared and ../packages.
  ...(process.env.SKIP_DB_TESTS === '1'
    ? ['**/*.db.test.?(c|m)[jt]s?(x)', '../**/*.db.test.?(c|m)[jt]s?(x)']
    : []),
];

// Two projects that tile a lane's file set. The file list is resolved here,
// with the same globber and options vitest itself uses (Vitest#globFiles), so
// their union is the lane exactly; the jsdom/node rule that splits it lives in
// scripts/lib, which stays importable without node_modules for the CI gate.
export function makeEnvironmentProjects({ include, exclude }: { include: string[]; exclude: string[] }) {
  const files = globSync(include, { dot: true, cwd: __dirname, ignore: exclude, expandDirectories: false });
  return environmentProjects(partitionByEnvironment(files, __dirname));
}

export default defineConfig({
  // The repo's tsconfig sets `jsx: "preserve"` (Next.js/SWC compiles JSX with
  // the automatic runtime). esbuild does not understand "preserve" and falls
  // back to the classic runtime, which requires `import React` in every .tsx
  // file. Newer components rely on the automatic runtime and omit that import,
  // so force esbuild to the automatic JSX runtime to match production compilation.
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    globals: true,
    reporters: process.env.TEST_PROGRESS_PATH
      ? ['default', path.resolve(__dirname, '../scripts/lib/vitest-progress-reporter.mjs')]
      : ['default'],
    environment: 'node',
    // This repo keeps a large number of tests under workspace packages (e.g. ../packages/*).
    // Include them explicitly because Vitest's default include globs do not match paths outside the config root.
    include: SERVER_UNIT_INCLUDE,
    exclude: SERVER_UNIT_EXCLUDE,
    projects: makeEnvironmentProjects({ include: SERVER_UNIT_INCLUDE, exclude: SERVER_UNIT_EXCLUDE }),
    // A stubbed global or env var outlives its test in this shared fork. The
    // per-test sweep in src/test/setup.ts undoes them; the matching vitest
    // options are deliberately NOT set here, and neither is `restoreMocks`:
    //
    // - `unstubEnvs`/`unstubGlobals` run before EVERY test, so a stub
    //   established in beforeAll is gone by the time the first test reads it
    //   (measured: with them, a beforeAll stubEnv reads undefined in tests 1
    //   and 2; without, both read the stub). Every lane that spreads this
    //   `test` object inherits them — including the DB-backed integration lane,
    //   which has no config of its own (server/package.json test:integration*
    //   and scripts/run-tier1-integration.mjs all run this file). Those suites
    //   legitimately establish shared state in beforeAll: an emulator's dynamic
    //   port, a collab API key, a hocuspocus URL. Turning the options on made
    //   microsoftCalendarEmulator.integration fail 12/12. The setup sweep is
    //   scoped to the unit lanes for the same reason and keeps the guarantee
    //   the card asked for; these options cannot be scoped that way.
    // - `restoreMocks`: measured on shard 1 of 4 it turns 13 suites red on its
    //   own (~50 extrapolated across the four), because they build their module
    //   mocks' vi.fn() implementations once at module scope or in beforeAll and
    //   mockRestore strips the implementation after the first test. Worth
    //   doing; far past this card's 15-file repair cap, so it needs its own.
    //
    // evidence/vitest-env-hygiene-baseline.md records both measurements.
    setupFiles: [path.resolve(__dirname, './src/test/setup.ts')],
    globalSetup: [path.resolve(__dirname, './vitest.globalSetup.js')],
    isolate: true,
    maxConcurrency: 1,
    // Integration suites share one test_database and drop/recreate it in
    // beforeAll; parallel files corrupt each other's bootstrap.
    fileParallelism: false,
    ...(recycleForks ? {} : { maxWorkers: 1 }),
    sequence: {
      concurrent: false,
      shuffle: true,
      // CI sets VITEST_SEED so order-dependent failures reproduce across reruns.
      seed: process.env.VITEST_SEED ? Number(process.env.VITEST_SEED) : undefined
    },
    pool: 'forks',
    logHeapUsage: true,
    testTimeout: 20000,
    hookTimeout: DB_SETUP_HOOK_TIMEOUT_MS,
    // The main vitest process retains every test's console output for the
    // report; across the widened package/shared run the chatty suites (db
    // config dumps, workflow loggers) accumulate into the multi-GB range and
    // OOM the orchestrator at report time. Keep logs for failures only.
    silent: 'passed-only',
    // A console line emitted while a fork drains its RPC channel has its delivery
    // rejected at teardown, and vitest 4 counts that as an unhandled error that
    // fails an all-green shard. Only that rejection is dropped; see the helper.
    onUnhandledError,
    coverage: {
      // Opt-in via --coverage; always-on coverage made every local run pay the
      // instrumentation cost. CI enables it where reports are collected.
      enabled: false,
      provider: 'v8',
      // Coverage reports are skipped on failing runs by default; red runs
      // are exactly the ones the metrics sheet needs coverage rows for.
      reportOnFailure: true,
      // The suite loads @alga-psa/* code through the src aliases below, so
      // package and shared sources are measured alongside server/src.
      // allowExternal admits files outside server/ into the report — and it
      // switches include/exclude matching to absolute paths, so these
      // patterns must be absolute. One limit of the v8 provider here: untested
      // files are only transformed when they sit under a project root, so
      // package and shared files the suite never loads fail to parse as raw TS
      // and are dropped from the report (their percentages read optimistic),
      // while server/src gets true 0% entries.
      allowExternal: true,
      include: [
        path.resolve(__dirname, './src') + '/**/*.{js,ts,jsx,tsx}',
        path.resolve(__dirname, '../packages') + '/*/src/**/*.{js,ts,jsx,tsx}',
        path.resolve(__dirname, '../shared') + '/**/*.{js,ts,jsx,tsx}',
      ],
      exclude: [
        // Vitest 4 ships an empty default exclude list and no longer appends
        // the test include globs, so test, mock and config files must be
        // excluded here or the untested-file scan reports them as sources.
        ...coverageConfigDefaults.exclude,
        '**/*.{test,spec}.?(c|m)[jt]s?(x)',
        '**/*{.,-}{test,spec}?(-d).?(c|m)[jt]s?(x)',
        '**/__tests__/**',
        '**/__mocks__/**',
        '**/*.d.ts',
        '**/test-utils/**',
        path.resolve(__dirname, './src/test') + '/**',
        '**/{vite,vitest,tsup,eslint,prettier,jest,babel}.config.*',
        '**/dist/**',
        '**/node_modules/**',
        '**/migrations/**',
        '**/seeds/**',
        // Codegen output (e.g. the 59k-line MCP registry) reads as ~100%
        // covered because importing a data literal executes it — one file
        // inflated the suite's lines% by ~7 points and moved the trend line
        // whenever the generator re-ran.
        '**/*.generated.ts',
      ],
      reportsDirectory: path.resolve(__dirname, './coverage'),
      reporter: ['text', 'html', 'lcov'],
    },
    // Must live under test.server (a top-level `server` key is Vite dev-server
    // config and is silently ignored). Inlining next-auth/next is what lets the
    // next/server stub alias below apply to next-auth's internals.
    server: {
      deps: {
        inline: [
          'next-auth',
          '@auth/core',
          'next',
          '@tiptap/react',
        ],
      },
    },
  },
  resolve: {
    alias: [
      // Server tests run outside Next's react-server module condition.
      serverOnlyAlias,
      { find: '@/empty', replacement: path.resolve(__dirname, '../packages/ee/src') },
      { find: '@', replacement: path.resolve(__dirname, './src') },
      // shared/services/email/inboundEmailRules/aiClassifier.ts dynamically imports this
      // EE-only module which lives under packages/ee/src (not ee/server/src). Resolve it
      // explicitly before the generic '@ee' alias so Vite's import-analysis can transform
      // the shared module even in CE test runs (the import itself only executes in EE mode).
      {
        find: /^@ee\/services\/email\/inboundEmailRuleAiClassifier$/,
        replacement: path.resolve(__dirname, '../packages/ee/src/services/email/inboundEmailRuleAiClassifier.ts'),
      },
      { find: '@ee', replacement: path.resolve(__dirname, '../ee/server/src') },
      { find: '@enterprise', replacement: path.resolve(__dirname, '../packages/ee/src') },
      { find: '@shared', replacement: path.resolve(__dirname, '../shared') },
      { find: '@alga-psa/shared', replacement: path.resolve(__dirname, '../shared') },
      // @alga-psa/search export names mirror its src layout, so a prefix alias
      // resolves all subpaths (./sql, ./indexers/*, ...) to source for Vitest.
      { find: '@alga-psa/search', replacement: path.resolve(__dirname, '../packages/search/src') },

      // Workspace packages are not guaranteed to be linked into node_modules in all dev/test setups.
      // Explicitly alias the most common @alga-psa/* modules to their source entrypoints for Vitest.
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../packages/core/src/index.ts') },
      { find: /^@alga-psa\/core\/capability$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/capability.ts') },
      { find: /^@alga-psa\/core\/capability\/keys$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/capabilityKeys.ts') },
      { find: /^@alga-psa\/core\/capability\/server$/, replacement: path.resolve(__dirname, '../packages/core/src/capability/server.ts') },
      { find: /^@alga-psa\/core\/capability\/testing$/, replacement: path.resolve(__dirname, '../packages/core/src/capability/testing.ts') },
      { find: /^@alga-psa\/core\/formatters$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/formatters.ts') },
      { find: /^@alga-psa\/core\/lib\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/$1') },
      { find: /^@alga-psa\/core\/redirectToAppPath$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/redirectToAppPath.ts') },
      { find: /^@alga-psa\/core\/logger$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/logger.ts') },
      { find: /^@alga-psa\/core\/features$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/features.ts') },
      { find: /^@alga-psa\/core\/secrets$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/secrets/index.ts') },
      { find: /^@alga-psa\/core\/events$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/events/index.ts') },
      { find: /^@alga-psa\/core\/encryption$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/encryption.ts') },
      { find: /^@alga-psa\/core\/i18n\/config$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/i18n/config.ts') },
      { find: /^@alga-psa\/core\/i18n\/countryDateFormat$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/i18n/countryDateFormat.ts') },
      { find: /^@alga-psa\/core\/context\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/context/$1') },

      { find: /^@alga-psa\/db$/, replacement: path.resolve(__dirname, '../packages/db/src/index.ts') },
      { find: /^@alga-psa\/db\/admin(?:\.js)?$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/admin.ts') },
      { find: /^@alga-psa\/db\/tenantTableManifest$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/tenantTableManifest.ts') },
      { find: /^@alga-psa\/db\/commentEventRegistry$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/commentEventRegistry.ts') },
      { find: /^@alga-psa\/db\/tenant$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/tenant.ts') },
      { find: /^@alga-psa\/db\/connection$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/connection.ts') },
      { find: /^@alga-psa\/db\/models$/, replacement: path.resolve(__dirname, '../packages/db/src/models/index.ts') },
      { find: /^@alga-psa\/db\/models\/(.*)$/, replacement: path.resolve(__dirname, '../packages/db/src/models/$1') },
      // db's ./workDate export maps to src/lib/workDate (names don't mirror the
      // src layout), so a prefix alias can't reach it — alias it explicitly.
      { find: /^@alga-psa\/db\/workDate$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/workDate.ts') },
      // Same as workDate: ./tenantDb maps to src/lib, not a mirror path. The
      // client-creation seam (shared/models/clientCreation.ts) imports this
      // subpath directly to dodge the barrel's turbopack shim; without this
      // alias Vite falls through to the real package "exports" map, which
      // only resolves once packages/db has a built dist — not guaranteed in
      // every CI lane (e.g. workspace-unit never builds it).
      { find: /^@alga-psa\/db\/tenantDb$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/tenantDb.ts') },
      { find: /^@alga-psa\/db\/writeAdmission$/, replacement: path.resolve(__dirname, '../packages/db/src/writeAdmission.ts') },
      // ./atomicConsume maps to src/lib (claimSingleUse, imported by PortalDomainSessionToken and
      // the MCP grants); without this alias lanes with no packages/db dist fail to resolve it.
      { find: /^@alga-psa\/db\/atomicConsume$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/atomicConsume.ts') },
      { find: /^@alga-psa\/db\/writeOrigin$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/writeOrigin.ts') },
      // Same as workDate: ./reassignTicketResources maps to src/lib, not a mirror path.
      { find: /^@alga-psa\/db\/reassignTicketResources$/, replacement: path.resolve(__dirname, '../packages/db/src/lib/reassignTicketResources.ts') },

      { find: /^@alga-psa\/portal-shared$/, replacement: path.resolve(__dirname, '../packages/portal-shared/src/index.ts') },
      { find: /^@alga-psa\/portal-shared\/(.*)$/, replacement: path.resolve(__dirname, '../packages/portal-shared/src/$1') },

      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../packages/types/src/index.ts') },
      { find: /^@alga-psa\/event-schemas$/, replacement: path.resolve(__dirname, '../packages/event-schemas/src/index.ts') },
      { find: /^@alga-psa\/event-schemas\/(.*)$/, replacement: path.resolve(__dirname, '../packages/event-schemas/src/$1') },
      { find: /^@alga-psa\/workflow-streams$/, replacement: path.resolve(__dirname, '../packages/workflow-streams/src/streams/index.ts') },
      { find: /^@alga-psa\/workflow-streams\/(.*)$/, replacement: path.resolve(__dirname, '../packages/workflow-streams/src/streams/$1') },
      { find: /^@alga-psa\/validation$/, replacement: path.resolve(__dirname, '../packages/validation/src/index.ts') },
      { find: /^@alga-psa\/conversations$/, replacement: path.resolve(__dirname, '../packages/conversations/src/index.ts') },
      { find: /^@alga-psa\/conversations\/server$/, replacement: path.resolve(__dirname, '../packages/conversations/src/server.ts') },
      { find: /^@alga-psa\/conversations\/files$/, replacement: path.resolve(__dirname, '../packages/conversations/src/files/index.ts') },
      { find: /^@alga-psa\/conversations\/files\/(.*)$/, replacement: path.resolve(__dirname, '../packages/conversations/src/files/$1.ts') },
      { find: /^@alga-psa\/co-managed$/, replacement: path.resolve(__dirname, '../packages/co-managed/src/index.ts') },
      { find: /^@alga-psa\/co-managed\/(.*)$/, replacement: path.resolve(__dirname, '../packages/co-managed/src/$1') },
      { find: /^@alga-psa\/licensing$/, replacement: path.resolve(__dirname, '../packages/licensing/src/index.ts') },
      { find: /^@alga-psa\/licensing\/actions$/, replacement: path.resolve(__dirname, '../packages/licensing/src/actions/index.ts') },
      { find: /^@alga-psa\/licensing\/actions\/(.*)$/, replacement: path.resolve(__dirname, '../packages/licensing/src/actions/$1') },
      { find: /^@alga-psa\/licensing\/(.*)$/, replacement: path.resolve(__dirname, '../packages/licensing/src/$1') },
      { find: /^@alga-psa\/auth$/, replacement: path.resolve(__dirname, '../packages/auth/src/index.ts') },
      { find: /^@alga-psa\/auth\/components\/(.*)$/, replacement: path.resolve(__dirname, '../packages/auth/src/components/$1') },
      { find: /^@alga-psa\/auth\/actions\/(.*)$/, replacement: path.resolve(__dirname, '../packages/auth/src/actions/$1') },
      { find: /^@alga-psa\/auth\/sso\/entry$/, replacement: path.resolve(__dirname, '../packages/auth/src/components/SsoProviderButtons.tsx') },
      { find: /^@alga-psa\/auth\/session$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/session.ts') },
      { find: /^@alga-psa\/auth\/rbac$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/rbac.ts') },
      { find: /^@alga-psa\/auth\/withAuth$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/withAuth.ts') },
      { find: /^@alga-psa\/auth\/apiAuth$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/apiAuth.ts') },
      { find: /^@alga-psa\/auth\/types\/next-auth$/, replacement: path.resolve(__dirname, '../packages/auth/src/types/next-auth.ts') },
      { find: /^@alga-psa\/auth\/lib\/sso\/mspSsoResolution$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/sso/mspSsoResolution.ts') },
      { find: /^@alga-psa\/auth\/lib\/sso\/registry$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/sso/registry.ts') },
      { find: /^@alga-psa\/auth\/lib\/sso\/enterpriseRegistryEntry$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/sso/enterpriseRegistryEntry.ts') },
      { find: /^@alga-psa\/auth\/lib\/sso\/clientPortalSsoResolution$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/sso/clientPortalSsoResolution.ts') },
      { find: /^@alga-psa\/auth\/lib\/PortalDomainModel$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/PortalDomainModel.ts') },
      { find: /^@alga-psa\/auth\/lib\/PortalDomainSessionToken$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/PortalDomainSessionToken.ts') },
      { find: /^@alga-psa\/auth\/deviceFingerprint$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/deviceFingerprint.ts') },
      { find: /^@alga-psa\/auth\/ipAddress$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/ipAddress.ts') },
      { find: /^@alga-psa\/auth\/geolocation$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/geolocation.ts') },
      { find: /^@alga-psa\/auth\/twoFactorHelpers$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/twoFactorHelpers.ts') },
      { find: /^@alga-psa\/auth\/lib\/mspRememberedEmail$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/mspRememberedEmail.ts') },
      { find: /^@alga-psa\/auth\/nextAuthOptions$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/nextAuthOptions.ts') },
      { find: /^@alga-psa\/auth\/getCurrentUser$/, replacement: path.resolve(__dirname, '../packages/auth/src/lib/getCurrentUser.ts') },
      { find: /^@alga-psa\/analytics$/, replacement: path.resolve(__dirname, '../packages/analytics/src/index.ts') },
      { find: /^@alga-psa\/analytics\/(.*)$/, replacement: path.resolve(__dirname, '../packages/analytics/src/$1') },
      { find: /^@alga-psa\/ui$/, replacement: path.resolve(__dirname, '../packages/ui/src/index.ts') },
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: path.resolve(__dirname, '../packages/ui/src/$1') },
      { find: /^@alga-psa\/billing$/, replacement: path.resolve(__dirname, '../packages/billing/src/index.ts') },
      // ./testing/qboSimulator doesn't mirror the src layout; resolve it before
      // the generic prefix alias below shadows the package exports map.
      { find: /^@alga-psa\/billing\/testing\/qboSimulator$/, replacement: path.resolve(__dirname, '../packages/billing/src/services/accountingSync/testing/qboSimulator.ts') },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: path.resolve(__dirname, '../packages/billing/src/$1') },
      { find: /^@alga-psa\/opportunities$/, replacement: path.resolve(__dirname, '../packages/opportunities/src/index.ts') },
      { find: /^@alga-psa\/opportunities\/(.*)$/, replacement: path.resolve(__dirname, '../packages/opportunities/src/$1') },
      { find: /^@alga-psa\/marketing$/, replacement: path.resolve(__dirname, '../packages/marketing/src/index.ts') },
      { find: /^@alga-psa\/marketing\/(.*)$/, replacement: path.resolve(__dirname, '../packages/marketing/src/$1') },
      { find: /^@alga-psa\/inventory$/, replacement: path.resolve(__dirname, '../packages/inventory/src/index.ts') },
      { find: /^@alga-psa\/inventory\/(.*)$/, replacement: path.resolve(__dirname, '../packages/inventory/src/$1') },
      { find: /^@alga-psa\/predicates$/, replacement: path.resolve(__dirname, '../packages/predicates/src/index.ts') },
      { find: /^@alga-psa\/predicates\/sql$/, replacement: path.resolve(__dirname, '../packages/predicates/src/sql/index.ts') },
      { find: /^@alga-psa\/predicates\/(.*)$/, replacement: path.resolve(__dirname, '../packages/predicates/src/$1') },
      { find: /^@alga-psa\/formatting$/, replacement: path.resolve(__dirname, '../packages/formatting/src/index.ts') },
      { find: /^@alga-psa\/formatting\/(.*)$/, replacement: path.resolve(__dirname, '../packages/formatting/src/$1') },
      { find: /^@alga-psa\/forms$/, replacement: path.resolve(__dirname, '../packages/forms/src/index.ts') },
      { find: /^@alga-psa\/forms\/(.*)$/, replacement: path.resolve(__dirname, '../packages/forms/src/$1') },
      { find: /^@alga-psa\/projects$/, replacement: path.resolve(__dirname, '../packages/projects/src/index.ts') },
      { find: /^@alga-psa\/projects\/(.*)$/, replacement: path.resolve(__dirname, '../packages/projects/src/$1') },
      { find: /^@alga-psa\/onboarding$/, replacement: path.resolve(__dirname, '../packages/onboarding/src/index.ts') },
      { find: /^@alga-psa\/onboarding\/lib$/, replacement: path.resolve(__dirname, '../packages/onboarding/src/lib/index.ts') },
      { find: /^@alga-psa\/onboarding\/(.*)$/, replacement: path.resolve(__dirname, '../packages/onboarding/src/$1') },
      { find: /^@alga-psa\/tickets$/, replacement: path.resolve(__dirname, '../packages/tickets/src/index.ts') },
      { find: /^@alga-psa\/tickets\/(.*)$/, replacement: path.resolve(__dirname, '../packages/tickets/src/$1') },
      { find: /^@alga-psa\/authorization$/, replacement: path.resolve(__dirname, '../packages/authorization/src/index.ts') },
      { find: /^@alga-psa\/authorization\/(.*)$/, replacement: path.resolve(__dirname, '../packages/authorization/src/$1') },
      { find: /^@alga-psa\/reference-data$/, replacement: path.resolve(__dirname, '../packages/reference-data/src/index.ts') },
      { find: /^@alga-psa\/reference-data\/(.*)$/, replacement: path.resolve(__dirname, '../packages/reference-data/src/$1') },
      { find: /^@alga-psa\/reporting$/, replacement: path.resolve(__dirname, '../packages/reporting/src/index.ts') },
      { find: /^@alga-psa\/reporting\/actions$/, replacement: path.resolve(__dirname, '../packages/reporting/src/actions/index.ts') },
      { find: /^@alga-psa\/reporting\/(.*)$/, replacement: path.resolve(__dirname, '../packages/reporting/src/$1') },
      { find: /^@alga-psa\/jobs$/, replacement: path.resolve(__dirname, '../packages/jobs/src/index.ts') },
      { find: /^@alga-psa\/jobs\/fanout$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/fanout/index.ts') },
      { find: /^@alga-psa\/jobs\/runner$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/jobRunnerAccessor.ts') },
      { find: /^@alga-psa\/jobs\/handlers\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/handlers/$1') },
      { find: /^@alga-psa\/jobs\/handler-utils\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/handler-utils/$1') },
      { find: /^@alga-psa\/jobs\/runners\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/jobs/runners/$1') },
      { find: /^@alga-psa\/jobs\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/$1') },
      { find: /^@alga-psa\/teams$/, replacement: path.resolve(__dirname, '../packages/teams/src/index.ts') },
      { find: /^@alga-psa\/teams\/(.*)$/, replacement: path.resolve(__dirname, '../packages/teams/src/$1') },
      { find: /^@alga-psa\/telephony$/, replacement: path.resolve(__dirname, '../packages/telephony/src/index.ts') },
      { find: /^@alga-psa\/telephony\/(.*)$/, replacement: path.resolve(__dirname, '../packages/telephony/src/$1') },
      { find: /^@alga-psa\/product-extension-actions$/, replacement: path.resolve(__dirname, '../packages/product-extension-actions/oss/entry.ts') },
      { find: /^@alga-psa\/tags$/, replacement: path.resolve(__dirname, '../packages/tags/src/index.ts') },
      { find: /^@alga-psa\/tags\/(.*)$/, replacement: path.resolve(__dirname, '../packages/tags/src/$1') },
      { find: /^@alga-psa\/scheduling$/, replacement: path.resolve(__dirname, '../packages/scheduling/src/index.ts') },
      { find: /^@alga-psa\/scheduling\/(.*)$/, replacement: path.resolve(__dirname, '../packages/scheduling/src/$1') },
      { find: /^@alga-psa\/ee-calendar$/, replacement: path.resolve(__dirname, '../ee/packages/calendar/src/index.ts') },
      { find: /^@alga-psa\/ee-calendar\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/calendar/src/$1') },
      { find: /^@alga-psa\/ee-microsoft-teams$/, replacement: path.resolve(__dirname, '../ee/packages/microsoft-teams/src/index.ts') },
      { find: /^@alga-psa\/ee-microsoft-teams\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/microsoft-teams/src/$1') },
      { find: /^@alga-psa\/ee-threecx$/, replacement: path.resolve(__dirname, '../ee/packages/threecx/src/index.ts') },
      { find: /^@alga-psa\/ee-threecx\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/threecx/src/$1') },
      { find: /^@alga-psa\/ee-avalara$/, replacement: path.resolve(__dirname, '../ee/packages/avalara/src/index.ts') },
      { find: /^@alga-psa\/ee-avalara\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/avalara/src/$1') },
      { find: /^@alga-psa\/ee-salesbuildr$/, replacement: path.resolve(__dirname, '../ee/packages/salesbuildr/src/index.ts') },
      { find: /^@alga-psa\/ee-salesbuildr\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/salesbuildr/src/$1') },
      { find: /^@alga-psa\/ee-yeastar$/, replacement: path.resolve(__dirname, '../ee/packages/yeastar/src/index.ts') },
      { find: /^@alga-psa\/ee-yeastar\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/yeastar/src/$1') },
      { find: /^@alga-psa\/ee-zoom-phone$/, replacement: path.resolve(__dirname, '../ee/packages/zoom-phone/src/index.ts') },
      { find: /^@alga-psa\/ee-zoom-phone\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/zoom-phone/src/$1') },
      { find: /^@alga-psa\/ee-stubs$/, replacement: path.resolve(__dirname, '../packages/ee/src/index.ts') },
      { find: /^@alga-psa\/ee-stubs\/(.*)$/, replacement: path.resolve(__dirname, '../packages/ee/src/$1') },
      { find: /^@alga-psa\/workflows$/, replacement: path.resolve(__dirname, '../ee/packages/workflows/src/index.ts') },
      { find: /^@alga-psa\/workflows\/(.*)$/, replacement: path.resolve(__dirname, '../ee/packages/workflows/src/$1') },
      { find: /^@alga-psa\/documents$/, replacement: path.resolve(__dirname, '../packages/documents/src/index.ts') },
      { find: /^@alga-psa\/documents\/(.*)$/, replacement: path.resolve(__dirname, '../packages/documents/src/$1') },
      { find: /^@alga-psa\/clients$/, replacement: path.resolve(__dirname, '../packages/clients/src/index.ts') },
      { find: /^@alga-psa\/clients\/actions$/, replacement: path.resolve(__dirname, '../packages/clients/src/actions/index.ts') },
      { find: /^@alga-psa\/clients\/components\/(.*)$/, replacement: path.resolve(__dirname, '../packages/clients/src/components/$1') },
      { find: /^@alga-psa\/clients\/(.*)$/, replacement: path.resolve(__dirname, '../packages/clients/src/$1') },
      { find: /^@alga-psa\/assets$/, replacement: path.resolve(__dirname, '../packages/assets/src/index.ts') },
      { find: /^@alga-psa\/assets\/(.*)$/, replacement: path.resolve(__dirname, '../packages/assets/src/$1') },
      { find: /^@alga-psa\/list-views$/, replacement: path.resolve(__dirname, '../packages/list-views/src/index.ts') },
      { find: /^@alga-psa\/list-views\/(actions|components|hooks)$/, replacement: path.resolve(__dirname, '../packages/list-views/src/$1/index.ts') },
      { find: /^@alga-psa\/list-views\/(.*)$/, replacement: path.resolve(__dirname, '../packages/list-views/src/$1') },
      { find: /^@alga-psa\/surveys$/, replacement: path.resolve(__dirname, '../packages/surveys/src/index.ts') },
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, '../packages/surveys/src/$1') },
      { find: /^@alga-psa\/integrations$/, replacement: path.resolve(__dirname, '../packages/integrations/src/index.ts') },
      { find: /^@alga-psa\/integrations\/emailSenderActions$/, replacement: path.resolve(__dirname, '../packages/integrations/src/actions/email-actions/emailSenderActions.ts') },
      { find: /^@alga-psa\/integrations\/(.*)$/, replacement: path.resolve(__dirname, '../packages/integrations/src/$1') },
      { find: /^@alga-psa\/client-portal$/, replacement: path.resolve(__dirname, '../packages/client-portal/src/index.ts') },
      { find: /^@alga-psa\/client-portal\/(.*)$/, replacement: path.resolve(__dirname, '../packages/client-portal/src/$1') },
      { find: /^@alga-psa\/jobs$/, replacement: path.resolve(__dirname, '../packages/jobs/src/index.ts') },
      { find: /^@alga-psa\/jobs\/fanout$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/fanout/index.ts') },
      { find: /^@alga-psa\/jobs\/runner$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/jobRunnerAccessor.ts') },
      { find: /^@alga-psa\/jobs\/handlers\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/handlers/$1') },
      { find: /^@alga-psa\/jobs\/handler-utils\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/handler-utils/$1') },
      { find: /^@alga-psa\/jobs\/runners\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/lib/jobs/runners/$1') },
      { find: /^@alga-psa\/jobs\/(.*)$/, replacement: path.resolve(__dirname, '../packages/jobs/src/$1') },
      { find: /^@alga-psa\/sla$/, replacement: path.resolve(__dirname, '../packages/sla/src/index.ts') },
      { find: /^@alga-psa\/sla\/(.*)$/, replacement: path.resolve(__dirname, '../packages/sla/src/$1') },
      { find: /^@alga-psa\/sla\/services\/(.*)$/, replacement: path.resolve(__dirname, '../packages/sla/src/services/$1') },
      { find: /^@alga-psa\/sla\/types$/, replacement: path.resolve(__dirname, '../packages/sla/src/types/index.ts') },
      { find: /^@alga-psa\/tenancy$/, replacement: path.resolve(__dirname, '../packages/tenancy/src/index.ts') },
      { find: /^@alga-psa\/tenancy\/actions$/, replacement: path.resolve(__dirname, '../packages/tenancy/src/actions/index.ts') },
      { find: /^@alga-psa\/tenancy\/(.*)$/, replacement: path.resolve(__dirname, '../packages/tenancy/src/$1') },

      // Emulator packages live under packages/emulators/* and are not linked
      // into node_modules; their smoke tests import each other by name.
      { find: /^@alga-psa\/emulator-host$/, replacement: path.resolve(__dirname, '../packages/emulators/host/src/index.ts') },
      { find: /^@alga-psa\/emulator-google-calendar$/, replacement: path.resolve(__dirname, '../packages/emulators/google-calendar/src/index.ts') },
      { find: /^@alga-psa\/emulator-msgraph$/, replacement: path.resolve(__dirname, '../packages/emulators/msgraph/src/index.ts') },
      { find: /^@alga-psa\/emulator-qbo$/, replacement: path.resolve(__dirname, '../packages/emulators/qbo/src/index.ts') },
      { find: /^@alga-psa\/emulator-smtp-sink$/, replacement: path.resolve(__dirname, '../packages/emulators/smtp-sink/src/index.ts') },
      { find: /^@alga-psa\/emulator-stripe$/, replacement: path.resolve(__dirname, '../packages/emulators/stripe/src/index.ts') },
      { find: /^@alga-psa\/emulator-webhook-sink$/, replacement: path.resolve(__dirname, '../packages/emulators/webhook-sink/src/index.ts') },
      { find: /^@alga-psa\/emulator-xero$/, replacement: path.resolve(__dirname, '../packages/emulators/xero/src/index.ts') },
      { find: /^@alga-psa\/emulator-threecx$/, replacement: path.resolve(__dirname, '../packages/emulators/threecx/src/index.ts') },
      { find: /^@alga-psa\/emulator-zoom-phone$/, replacement: path.resolve(__dirname, '../packages/emulators/zoom-phone/src/index.ts') },
      { find: /^@alga-psa\/emulator-levelio$/, replacement: path.resolve(__dirname, '../packages/emulators/levelio/src/index.ts') },
      { find: /^@alga-psa\/emulator-huntress$/, replacement: path.resolve(__dirname, '../packages/emulators/huntress/src/index.ts') },
      { find: /^@alga-psa\/emulator-action1$/, replacement: path.resolve(__dirname, '../packages/emulators/action1/src/index.ts') },
      { find: /^@alga-psa\/emulator-salesbuildr$/, replacement: path.resolve(__dirname, '../packages/emulators/salesbuildr/src/index.ts') },
      { find: /^@alga-psa\/emulator-avalara$/, replacement: path.resolve(__dirname, '../packages/emulators/avalara/src/index.ts') },
      { find: /^@alga-psa\/emulator-yeastar$/, replacement: path.resolve(__dirname, '../packages/emulators/yeastar/src/index.ts') },
      { find: /^@alga-psa\/emulator-algapay$/, replacement: path.resolve(__dirname, '../packages/emulators/algapay/src/index.ts') },

      { find: /^@alga-psa\/media$/, replacement: path.resolve(__dirname, '../packages/media/src/index.ts') },
      { find: /^@alga-psa\/storage$/, replacement: path.resolve(__dirname, '../packages/storage/src/index.ts') },
      { find: /^@alga-psa\/storage\/(.*)$/, replacement: path.resolve(__dirname, '../packages/storage/src/$1') },

      { find: /^@alga-psa\/users$/, replacement: path.resolve(__dirname, '../packages/users/src/index.ts') },
      { find: /^@alga-psa\/users\/actions$/, replacement: path.resolve(__dirname, '../packages/users/src/actions/index.ts') },
      { find: /^@alga-psa\/users\/(.*)$/, replacement: path.resolve(__dirname, '../packages/users/src/$1') },
      { find: /^@alga-psa\/user-composition$/, replacement: path.resolve(__dirname, '../packages/user-composition/src/index.ts') },
      { find: /^@alga-psa\/user-composition\/actions$/, replacement: path.resolve(__dirname, '../packages/user-composition/src/actions/index.ts') },
      { find: /^@alga-psa\/user-composition\/(.*)$/, replacement: path.resolve(__dirname, '../packages/user-composition/src/$1') },

      { find: /^@alga-psa\/event-bus\/publishers$/, replacement: path.resolve(__dirname, '../packages/event-bus/src/publishers/index.ts') },
      { find: /^@alga-psa\/event-bus$/, replacement: path.resolve(__dirname, '../packages/event-bus/src/index.ts') },
      { find: /^@alga-psa\/event-bus\/(.*)$/, replacement: path.resolve(__dirname, '../packages/event-bus/src/$1') },
      { find: /^@alga-psa\/notifications$/, replacement: path.resolve(__dirname, '../packages/notifications/src/index.ts') },
      { find: /^@alga-psa\/notifications\/(.*)$/, replacement: path.resolve(__dirname, '../packages/notifications/src/$1') },
      { find: /^@alga-psa\/email$/, replacement: path.resolve(__dirname, '../packages/email/src/index.ts') },
      { find: /^@alga-psa\/email\/(.*)$/, replacement: path.resolve(__dirname, '../packages/email/src/$1') },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../packages/core/src/index.ts') },
      { find: /^@alga-psa\/core\/server$/, replacement: path.resolve(__dirname, '../packages/core/src/server.ts') },
      { find: /^@alga-psa\/core\/config\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/config/$1') },
      { find: /^@alga-psa\/core\/constants\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/constants/$1') },
      { find: /^@alga-psa\/core\/types\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/types/$1') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: path.resolve(__dirname, '../packages/core/src/lib/$1') },

      { find: 'fs', replacement: 'node:fs' },
      { find: 'fs/promises', replacement: 'node:fs/promises' },
      // Route the bare `redis` specifier to a never-connecting stub. Modules
      // loaded outside Vite's transform scope (e.g. hocuspocus/*.js at the repo
      // root) import `createClient` directly and bypass per-test vi.mock('redis'),
      // so the real client would open a live connection and hang unit tests.
      // Tests that need specific Redis behavior still override this with their
      // own vi.mock/vi.doMock('redis').
      // REAL_REDIS=1 (integration CI, which runs a Redis service) skips the
      // stub entirely: the event-bus paths those tests exercise need stream
      // commands the stub cannot meaningfully fake.
      ...(process.env.REAL_REDIS === '1'
        ? []
        : [{ find: /^redis$/, replacement: path.resolve(__dirname, './src/test/stubs/redis.ts') }]),
      { find: 'next/server', replacement: path.resolve(__dirname, './src/test/stubs/next-server.ts') },
      // next-auth's exports map doesn't expose ./lib/env, but four tickets
      // component tests vi.mock it. With next-auth inlined (see test.server
      // above) Vite strictly resolves the mock specifier through the exports
      // map and aborts the run — alias it to the real file so the mock applies.
      { find: /^next-auth\/lib\/env$/, replacement: path.resolve(__dirname, '../node_modules/next-auth/lib/env.js') },
      { find: /^ajv\/dist\/2020$/, replacement: path.resolve(__dirname, '../node_modules/ajv/dist/2020.js') },
      {
        find: /^ajv\/dist\/refs\/json-schema-draft-07\.json$/,
        replacement: path.resolve(__dirname, '../node_modules/ajv/dist/refs/json-schema-draft-07.json'),
      },
      { find: '@tiptap/extension-collaboration-caret', replacement: path.resolve(__dirname, './src/test/stubs/tiptap-collaboration-caret.ts') },
      // BubbleMenu/FloatingMenu need a live ProseMirror view; stub them so toolbar
      // children render inline in jsdom. Component-side imports of this subpath are
      // not reliably caught by per-test vi.mock (cross-package resolution), so alias
      // it globally for tests.
      { find: '@tiptap/react/menus', replacement: path.resolve(__dirname, './src/test/stubs/tiptap-react-menus.tsx') },
      { find: 'emoticon', replacement: path.resolve(__dirname, './src/test/stubs/emoticon.ts') },
      { find: '@product/settings-extensions/entry', replacement: path.resolve(__dirname, './src/test/stubs/product-settings-extensions-entry.ts') },
      { find: '@product/ext-proxy', replacement: path.resolve(__dirname, '../packages/product-ext-proxy') },
      { find: '@product/chat/entry', replacement: path.resolve(__dirname, './src/test/stubs/product-chat-entry.ts') },
      { find: '@product/billing/entry', replacement: path.resolve(__dirname, './src/test/stubs/product-billing-entry.tsx') },
      { find: '@product/mcp/entry', replacement: path.resolve(__dirname, '../packages/product-mcp/oss/entry.ts') },
      {
        find: '@product/service-principals/entry',
        replacement: path.resolve(__dirname, process.env.EDITION === 'ee'
          || process.env.EDITION === 'enterprise'
          || process.env.NEXT_PUBLIC_EDITION === 'enterprise'
          ? '../packages/product-service-principals/ee/entry.ts'
          : '../packages/product-service-principals/oss/entry.ts'),
      },
      { find: 'pdf-lib', replacement: 'empty-module' },
    ],
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, '..')],
    },
  },
  ssr: {
    noExternal: [],
  },
});
