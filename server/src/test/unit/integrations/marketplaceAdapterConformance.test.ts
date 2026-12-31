import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as marketplaceModule from '@ee/lib/integrations/marketplace';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  assertZeroIoCapabilityDiscovery,
  computeMarketplaceContentFingerprint,
  createMarketplaceProviderRegistry,
  defaultMarketplaceProviderRegistry,
  validateMarketplaceReaderResponse,
  type MarketplaceProviderRegistration,
  type MarketplaceSourceRow,
} from '@ee/lib/integrations/marketplace';
import independentFixtureAdapters, {
  INDEPENDENT_COMBINED_PROVIDER_KEY,
  INDEPENDENT_CONSUMPTION_DELTA_STREAM,
  INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
  INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM,
  INDEPENDENT_PROCUREMENT_DELTA_STREAM,
  INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
  INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM,
  createIndependentCombinedProvider,
  createIndependentConsumptionProvider,
  createIndependentProcurementProvider,
} from '../../../../../ee/docs/examples/marketplace-adapter/independentFixtureAdapter';
import {
  ConformanceCliUsageError,
  formatConformanceCliHelp,
  formatConformanceReportText,
  loadAdapterTargets,
  parseConformanceCliArgs,
  resolveAdapterFilePath,
  resolveRegistrationsFromModule,
} from '../../../../../ee/scripts/marketplace-conformance';

const repoRoot = path.resolve(__dirname, '../../../../..');
const adapterFilePath = path.join(
  repoRoot,
  'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts'
);
const guideFilePath = path.join(
  repoRoot,
  'ee/docs/guides/marketplace-adapter-author-guide.md'
);
const cliFilePath = path.join(repoRoot, 'ee/scripts/marketplace-conformance.ts');
const rootPackageJsonPath = path.join(repoRoot, 'package.json');

describe('Independent fixture adapter boundary & contract compliance (F037 / T019)', () => {
  it('imports nothing from fixtures.ts, billing, products, workflows, invoices, or network clients and keeps default registry empty', () => {
    const source = fs.readFileSync(adapterFilePath, 'utf8');
    // Strip block and line comments before asserting on code/import boundaries.
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    // Must not reference built-in fixtures module or its symbols.
    expect(codeOnly).not.toMatch(/fixtures(?:\.ts)?['"]/);
    expect(codeOnly).not.toContain('createProcurementFixtureProvider');
    expect(codeOnly).not.toContain('createConsumptionFixtureProvider');
    expect(codeOnly).not.toContain('createCombinedFixtureProvider');
    expect(codeOnly).not.toContain('FIXTURE_PROCUREMENT_');
    expect(codeOnly).not.toContain('FIXTURE_CONSUMPTION_');

    // Must not import billing, product catalog, workflow, or invoice modules.
    expect(codeOnly).not.toMatch(/@alga-psa\/billing/);
    expect(codeOnly).not.toMatch(/@alga-psa\/workflows/);
    expect(codeOnly).not.toMatch(/@alga-psa\/inventory/);
    expect(codeOnly).not.toMatch(/invoice/i);
    expect(codeOnly).not.toMatch(/service_catalog/);
    expect(codeOnly).not.toMatch(/vendor_products/);
    expect(codeOnly).not.toMatch(/seatRevisions/);

    // Must not perform network I/O or embed raw vendor credentials.
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/from\s+['"](?:axios|node:http|node:https)['"]/);
    expect(codeOnly).not.toMatch(/secretValue\s*:/);
    expect(codeOnly).not.toMatch(/clientSecret\s*:/);
    expect(codeOnly).not.toMatch(/apiKey\s*:/);

    // Must never auto-register into defaultMarketplaceProviderRegistry on import or factory calls.
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
    createIndependentProcurementProvider();
    createIndependentConsumptionProvider();
    createIndependentCombinedProvider();
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
  });

  it('passes zero-I/O capability discovery and registers cleanly across procurement, consumption, and combined modes', () => {
    const providers = [
      createIndependentProcurementProvider(),
      createIndependentConsumptionProvider(),
      createIndependentCombinedProvider(),
    ];

    expect(providers.map((p) => p.providerKey)).toEqual([
      INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
      INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
      INDEPENDENT_COMBINED_PROVIDER_KEY,
    ]);

    const registry = createMarketplaceProviderRegistry();
    for (const provider of providers) {
      expect(provider.contractVersion).toBe(MARKETPLACE_PROVIDER_CONTRACT_VERSION);
      const discovery = assertZeroIoCapabilityDiscovery(provider);
      expect(discovery.passed).toBe(true);
      registry.register(provider);
    }

    expect(registry.discoverCapabilities()).toHaveLength(3);
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
  });

  it('paginates deterministically, produces valid contract payloads, and computes observedAt-invariant fingerprints', async () => {
    const combined = createIndependentCombinedProvider({ observedAt: '2026-12-15T12:00:00.000Z' });
    const combinedLaterPoll = createIndependentCombinedProvider({
      observedAt: '2026-12-16T18:30:00.000Z',
    });

    const expectedStreams = [
      INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM,
      INDEPENDENT_PROCUREMENT_DELTA_STREAM,
      INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM,
      INDEPENDENT_CONSUMPTION_DELTA_STREAM,
    ];
    expect(combined.streams.map((s) => s.streamKey)).toEqual(expectedStreams);

    for (const stream of combined.streams) {
      const reader = combined.readers[stream.readerKind]!;
      const laterReader = combinedLaterPoll.readers[stream.readerKind]!;
      const connectionRef = {
        connectionId: '00000000-0000-4000-8000-000000000010',
        providerKey: combined.providerKey,
        contractVersion: combined.contractVersion,
        displayName: combined.displayName,
        credentialSecretRefs: {
          supplier_api_token: 'ref-supplier',
          directory_client_secret: 'ref-directory',
        },
        config: {},
      };

      const collectedFingerprints: string[] = [];
      let checkpoint: string | null = null;
      let pageCount = 0;

      do {
        const response = await reader.readPage({
          tenant: '00000000-0000-4000-8000-000000000001',
          connection: connectionRef,
          accountScope: 'acct-unit-1',
          providerNamespace: 'ns.unit',
          streamKey: stream.streamKey,
          checkpoint,
          pageSize: 2,
        });

        expect(response.records.length).toBeGreaterThanOrEqual(1);
        expect(response.records.length).toBeLessThanOrEqual(2);
        expect(response.coverage).toMatchObject({
          accountScope: 'acct-unit-1',
          providerNamespace: 'ns.unit',
          streamKey: stream.streamKey,
          authoritative: true,
        });

        const fakeSource: Pick<
          MarketplaceSourceRow,
          'account_scope' | 'provider_namespace' | 'stream_key'
        > = {
          account_scope: 'acct-unit-1',
          provider_namespace: 'ns.unit',
          stream_key: stream.streamKey,
        };
        const validated = validateMarketplaceReaderResponse(response, {
          source: fakeSource,
          provider: combined,
          stream,
          pageSize: 2,
        });
        expect(validated.rowRejections).toEqual([]);
        expect(validated.validRecords).toHaveLength(response.records.length);

        for (const rec of response.records) {
          expect(rec.contentFingerprint).toBe(computeMarketplaceContentFingerprint(rec));
          collectedFingerprints.push(rec.contentFingerprint);
        }

        const laterResponse = await laterReader.readPage({
          tenant: '00000000-0000-4000-8000-000000000001',
          connection: connectionRef,
          accountScope: 'acct-unit-1',
          providerNamespace: 'ns.unit',
          streamKey: stream.streamKey,
          checkpoint,
          pageSize: 2,
        });
        expect(laterResponse.records.map((r) => r.contentFingerprint)).toEqual(
          response.records.map((r) => r.contentFingerprint)
        );

        checkpoint = response.nextCheckpoint;
        pageCount += 1;
      } while (checkpoint !== null);

      expect(collectedFingerprints.length).toBeGreaterThanOrEqual(2);
      if (stream.streamKey === INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM) {
        expect(pageCount).toBe(2);
      }
      if (stream.streamKey === INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM) {
        expect(pageCount).toBe(2);
      }
    }
  });
});

describe('Marketplace conformance CLI parser and adapter loader', () => {
  it('parses valid CLI flags in space-separated and equals-separated forms', () => {
    expect(parseConformanceCliArgs([])).toEqual({
      help: false,
      mode: 'all',
      adapterPath: null,
      exportName: null,
      json: false,
      pageSize: 2,
    });

    expect(parseConformanceCliArgs(['--help'])).toMatchObject({ help: true });
    expect(parseConformanceCliArgs(['-h'])).toMatchObject({ help: true });

    expect(
      parseConformanceCliArgs([
        '--adapter',
        'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts',
        '--mode',
        'consumption',
        '--export',
        'createIndependentConsumptionProvider',
        '--page-size',
        '5',
        '--json',
      ])
    ).toEqual({
      help: false,
      mode: 'consumption',
      adapterPath: 'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts',
      exportName: 'createIndependentConsumptionProvider',
      json: true,
      pageSize: 5,
    });

    expect(
      parseConformanceCliArgs(['--mode=procurement', '--adapter=foo.ts', '--export=bar', '--page-size=10'])
    ).toEqual({
      help: false,
      mode: 'procurement',
      adapterPath: 'foo.ts',
      exportName: 'bar',
      json: false,
      pageSize: 10,
    });

    expect(formatConformanceCliHelp()).toContain('npm run marketplace:conformance');
    expect(formatConformanceCliHelp()).toContain('--adapter <modulePath>');
  });

  it('rejects invalid CLI options with ConformanceCliUsageError', () => {
    expect(() => parseConformanceCliArgs(['--mode', 'invalid'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--mode'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--adapter'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--export', 'foo'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--page-size', '0'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--page-size', 'abc'])).toThrow(ConformanceCliUsageError);
    expect(() => parseConformanceCliArgs(['--unknown-flag'])).toThrow(ConformanceCliUsageError);
  });

  it('resolves registrations from default exports, named factories, mode maps, and fails fast on invalid modules', async () => {
    const modeMapTargets = resolveRegistrationsFromModule(
      { default: independentFixtureAdapters },
      { mode: 'all', exportName: null, sourceLabel: 'independentFixtureAdapter.ts' }
    );
    expect(modeMapTargets.map((t) => t.modeLabel)).toEqual([
      'procurement',
      'consumption',
      'combined',
    ]);

    const namedFactoryTargets = resolveRegistrationsFromModule(
      { createIndependentProcurementProvider },
      {
        mode: 'procurement',
        exportName: 'createIndependentProcurementProvider',
        sourceLabel: 'independentFixtureAdapter.ts',
      }
    );
    expect(namedFactoryTargets).toHaveLength(1);
    expect(namedFactoryTargets[0].provider.providerKey).toBe(INDEPENDENT_PROCUREMENT_PROVIDER_KEY);

    const directObjectTarget = resolveRegistrationsFromModule(
      { default: createIndependentConsumptionProvider() },
      { mode: 'all', exportName: null, sourceLabel: 'direct.ts' }
    );
    expect(directObjectTarget).toHaveLength(1);
    expect(directObjectTarget[0].modeLabel).toBe('consumption');

    // Mode mismatch on single registration export fails fast.
    expect(() =>
      resolveRegistrationsFromModule(
        { default: createIndependentProcurementProvider },
        { mode: 'consumption', exportName: null, sourceLabel: 'procOnly.ts' }
      )
    ).toThrow(ConformanceCliUsageError);

    // Missing named export fails fast.
    expect(() =>
      resolveRegistrationsFromModule(
        { default: independentFixtureAdapters },
        { mode: 'all', exportName: 'doesNotExist', sourceLabel: 'mod.ts' }
      )
    ).toThrow(ConformanceCliUsageError);

    // Non-registration export fails fast.
    expect(() =>
      resolveRegistrationsFromModule(
        { default: { hello: 'world' } as unknown as MarketplaceProviderRegistration },
        { mode: 'all', exportName: null, sourceLabel: 'broken.ts' }
      )
    ).toThrow(ConformanceCliUsageError);

    // Missing adapter file fails fast.
    expect(() =>
      resolveAdapterFilePath('ee/docs/examples/marketplace-adapter/does-not-exist.ts', repoRoot, repoRoot)
    ).toThrow(ConformanceCliUsageError);

    // Real dynamic load of independentFixtureAdapter.ts through loadAdapterTargets.
    const loaded = await loadAdapterTargets(
      {
        adapterPath: 'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts',
        exportName: null,
        mode: 'all',
      },
      repoRoot,
      repoRoot
    );
    expect(loaded.map((t) => t.provider.providerKey)).toEqual([
      INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
      INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
      INDEPENDENT_COMBINED_PROVIDER_KEY,
    ]);

    const formatted = formatConformanceReportText({
      passed: true,
      mode: 'procurement',
      adapter: 'independentFixtureAdapter.ts',
      defaultRegistryClean: true,
      durationMs: 123,
      targets: [
        {
          mode: 'procurement',
          providerKey: INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
          readerKinds: ['procurement'],
          passed: true,
          readerChecks: [{ name: 'zero_io_capability_discovery', passed: true, details: 'ok' }],
          coverageTemporalChecks: [
            { name: 'temporal_latest_and_history_reads_with_staleness', passed: true, details: 'ok' },
          ],
        },
      ],
    });
    expect(formatted).toContain('PASSED (2/2 checks passed');
  });
});

describe('Adapter author guide grounding assertions (F037)', () => {
  it('grounds documented file paths, exported symbols, and package.json conformance script in real repo code', () => {
    const guide = fs.readFileSync(guideFilePath, 'utf8');
    const pkg = JSON.parse(fs.readFileSync(rootPackageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };

    // Documented npm script exists and points to the conformance CLI script.
    expect(pkg.scripts?.['marketplace:conformance']).toBeDefined();
    expect(pkg.scripts?.['marketplace:conformance']).toContain(
      'ee/scripts/marketplace-conformance.ts'
    );
    expect(fs.existsSync(cliFilePath)).toBe(true);
    expect(guide).toContain('npm run marketplace:conformance');

    // Documented repo file paths exist on disk.
    const referencedPaths = [
      'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts',
      'ee/server/src/lib/integrations/marketplace/index.ts',
      'ee/server/src/lib/integrations/marketplace/runner.ts',
      'ee/server/src/lib/integrations/marketplace/coverageTemporal.ts',
      'ee/server/src/lib/integrations/marketplace/fingerprint.ts',
      'ee/server/src/lib/integrations/marketplace/registry.ts',
      'ee/server/src/lib/integrations/marketplace/conformance.ts',
      'packages/ee/src/lib/integrations/marketplace',
    ];
    for (const relPath of referencedPaths) {
      expect(guide).toContain(relPath);
      expect(fs.existsSync(path.join(repoRoot, relPath))).toBe(true);
    }

    // Documented runtime exports exist on `@ee/lib/integrations/marketplace`.
    const documentedRuntimeSymbols = [
      'MARKETPLACE_PROVIDER_CONTRACT_VERSION',
      'SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS',
      'MarketplaceReaderError',
      'MarketplaceProviderRegistryError',
      'createMarketplaceProviderRegistry',
      'registerMarketplaceProvider',
      'defaultMarketplaceProviderRegistry',
      'computeMarketplaceContentFingerprint',
      'normalizeExactDecimal',
      'scrubMarketplaceSecrets',
      'scrubMarketplaceRecord',
      'resolveMarketplaceConnectionSecret',
      'buildBoundedCredentialSecretRefs',
      'evaluateAbsenceRemovalEligibility',
      'runMarketplaceReader',
      'runMarketplaceReaderConformance',
      'runMarketplaceCoverageTemporalConformance',
    ] as const;

    for (const symbol of documentedRuntimeSymbols) {
      expect(guide).toContain(symbol);
      expect(symbol in marketplaceModule).toBe(true);
    }

    // Documented error codes and ingestion run statuses match the contract.
    for (const code of marketplaceModule.MARKETPLACE_READER_ERROR_CODES) {
      expect(guide).toContain(code);
    }
    for (const status of marketplaceModule.MARKETPLACE_INGESTION_RUN_STATUSES) {
      expect(guide).toContain(status);
    }
    for (const family of marketplaceModule.MARKETPLACE_ENTITY_FAMILIES) {
      expect(guide).toContain(family);
    }
  });
});
