/**
 * Reusable marketplace reader conformance suite (plan pl-1c2265e9, slice S2,
 * feature F009).
 *
 * Vendor-agnostic assertion harness designed for reuse by S3 and S19 against
 * any procurement-only, consumption-only, or combined provider adapter without
 * real vendor credentials or billing-specific code.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
  MarketplaceReaderError,
  type MarketplaceProviderRegistration,
  type MarketplaceReader,
  type MarketplaceReaderKind,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
} from './contracts';
import {
  getMarketplaceScopeHealth,
  readLatestMarketplaceScopeEvidence,
  readMarketplaceObservationHistory,
} from './coverageTemporal';
import {
  getMarketplaceStreamCheckpoint,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  listMarketplaceIngestionRuns,
  listMarketplaceRowRejections,
  listMarketplaceStagedPages,
  marketplaceTables,
} from './evidenceRepository';
import { createMarketplaceProviderRegistry } from './registry';
import {
  MarketplaceRunnerConfigurationError,
  runMarketplaceReader,
  type MarketplaceSecretResolver,
} from './runner';

export interface MarketplaceConformanceCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly details: string;
}

export interface MarketplaceConformanceReport {
  readonly passed: boolean;
  readonly providerKey: string;
  readonly readerKinds: readonly MarketplaceReaderKind[];
  readonly checks: readonly MarketplaceConformanceCheckResult[];
}

export interface RunMarketplaceConformanceOptions {
  readonly conn: Knex;
  readonly tenantA: string;
  readonly tenantB: string;
  readonly provider: MarketplaceProviderRegistration;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
  /**
   * Synthetic secret values keyed by credential requirement slot key.
   * Defaults to generated synthetic values — no real vendor secrets required.
   */
  readonly syntheticSecretValues?: Readonly<Record<string, string>>;
  /**
   * When true (default), throws an Error if any conformance assertion fails.
   */
  readonly throwOnFailure?: boolean;
}

function assertCheck(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function buildSyntheticSecretFixture(
  provider: MarketplaceProviderRegistration,
  overrides?: Readonly<Record<string, string>>
): {
  secretRefs: Record<string, string>;
  secretValues: Record<string, string>;
  resolveSecret: MarketplaceSecretResolver;
} {
  const secretRefs: Record<string, string> = {};
  const secretValues: Record<string, string> = {};
  const valueByRef = new Map<string, string>();

  for (const req of provider.credentialRequirements) {
    const ref = `conformance-ref-${req.key}-${randomUUID().slice(0, 8)}`;
    const value =
      overrides?.[req.key] ?? `SYNTHETIC_SECRET_${req.key.toUpperCase()}_${randomUUID().slice(0, 12)}`;
    secretRefs[req.key] = ref;
    secretValues[req.key] = value;
    valueByRef.set(ref, value);
  }

  const resolveSecret: MarketplaceSecretResolver = async (_tenant, refs, key) => {
    const ref = refs[key];
    if (!ref) {
      throw new Error(`Missing secret ref for key "${key}".`);
    }
    const val = valueByRef.get(ref);
    if (!val) {
      throw new Error(`Secret ref "${ref}" not found in conformance secret store.`);
    }
    return val;
  };

  return { secretRefs, secretValues, resolveSecret };
}

/**
 * Verify pure metadata capability discovery triggers zero reader I/O.
 */
export function assertZeroIoCapabilityDiscovery(
  provider: MarketplaceProviderRegistration
): MarketplaceConformanceCheckResult {
  let readPageCalls = 0;
  const wrappedReaders: Partial<Record<MarketplaceReaderKind, MarketplaceReader>> = {};
  for (const kind of provider.readerKinds) {
    const original = provider.readers[kind];
    assertCheck(Boolean(original), `Provider "${provider.providerKey}" is missing reader "${kind}".`);
    wrappedReaders[kind] = {
      kind,
      async readPage(req: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
        readPageCalls += 1;
        return original!.readPage(req);
      },
    };
  }

  const registry = createMarketplaceProviderRegistry();
  registry.register({ ...provider, readers: wrappedReaders });
  const discovered = registry.discoverCapabilities(provider.providerKey);

  assertCheck(discovered.length === 1, 'Expected exactly one discovered capability record.');
  assertCheck(
    discovered[0].providerKey === provider.providerKey,
    'Discovered providerKey mismatch.'
  );
  assertCheck(
    discovered[0].contractVersion === provider.contractVersion,
    'Discovered contractVersion mismatch.'
  );
  assertCheck(
    !('readers' in discovered[0]),
    'Discovered capabilities must omit reader functions.'
  );
  assertCheck(
    Object.isFrozen(discovered[0]),
    'Discovered capabilities must be frozen.'
  );
  assertCheck(
    readPageCalls === 0,
    `Capability discovery invoked readPage ${readPageCalls} time(s); expected 0.`
  );

  return {
    name: 'zero_io_capability_discovery',
    passed: true,
    details: `Discovered ${provider.providerKey} (${provider.readerKinds.join(', ')}) with 0 readPage calls.`,
  };
}

/**
 * Scan all marketplace persistence rows for a tenant to verify zero resolved
 * secret values ever leaked into DB storage.
 */
async function assertNoSecretLeakageInTenantDb(
  conn: Knex,
  tenant: string,
  secretValues: readonly string[]
): Promise<void> {
  if (secretValues.length === 0) return;
  const tables = marketplaceTables(conn, tenant);
  const snapshots = await Promise.all([
    tables.connections().select('*'),
    tables.sources().select('*'),
    tables.externalIdentities().select('*'),
    tables.observations().select('*'),
    tables.streamCheckpoints().select('*'),
    tables.ingestionRuns().select('*'),
    tables.stagedPages().select('*'),
    tables.rowRejections().select('*'),
    tables.scopeCoverage().select('*'),
    tables.snapshotCycleSeen().select('*'),
  ]);
  const serialized = JSON.stringify(snapshots);
  for (const secret of secretValues) {
    assertCheck(
      !serialized.includes(secret),
      'Resolved tenant secret value leaked into marketplace database storage!'
    );
  }
}

/**
 * Execute the full reusable conformance suite against any provider registration
 * (procurement-only, consumption-only, or combined) against real migrated PostgreSQL.
 */
export async function runMarketplaceReaderConformance(
  options: RunMarketplaceConformanceOptions
): Promise<MarketplaceConformanceReport> {
  const {
    conn,
    tenantA,
    tenantB,
    provider,
    accountScope = `conformance-acct-${randomUUID().slice(0, 6)}`,
    providerNamespace = `conformance.${provider.providerKey}`,
    pageSize = 2,
    maxPages = 20,
    syntheticSecretValues,
    throwOnFailure = true,
  } = options;

  const checks: MarketplaceConformanceCheckResult[] = [];

  const runCheck = async (
    name: string,
    fn: () => Promise<string> | string
  ): Promise<void> => {
    try {
      const details = await fn();
      checks.push({ name, passed: true, details });
    } catch (error) {
      checks.push({
        name,
        passed: false,
        details: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // 1. Zero-I/O capability discovery.
  await runCheck('zero_io_capability_discovery', () => {
    const result = assertZeroIoCapabilityDiscovery(provider);
    return result.details;
  });

  const secrets = buildSyntheticSecretFixture(provider, syntheticSecretValues);
  const secretValueList = Object.values(secrets.secretValues);
  const noopSleep = async () => {};

  // Shared connection & streams for Tenant A.
  const connA = await insertMarketplaceConnection(conn, tenantA, {
    providerKey: provider.providerKey,
    contractVersion: provider.contractVersion,
    displayName: `Conformance ${provider.providerKey} (Tenant A)`,
    credentialSecretRefs: secrets.secretRefs,
  });

  // Track credential keys observed by readers for bounded scoping check.
  const observedCredentialKeys = new Set<string>();
  const declaredCredentialKeys = new Set(provider.credentialRequirements.map((r) => r.key));
  const spyingReaders: Partial<Record<MarketplaceReaderKind, MarketplaceReader>> = {};
  for (const kind of provider.readerKinds) {
    const base = provider.readers[kind]!;
    spyingReaders[kind] = {
      kind,
      async readPage(req: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
        for (const key of Object.keys(req.connection.credentialSecretRefs)) {
          observedCredentialKeys.add(key);
        }
        return base.readPage(req);
      },
    };
  }
  const baseRegistry = createMarketplaceProviderRegistry();
  baseRegistry.register({ ...provider, readers: spyingReaders });

  const createdSources: Array<{
    sourceId: string;
    streamKey: string;
    feedMode: 'snapshot' | 'delta';
    readerKind: MarketplaceReaderKind;
  }> = [];

  // 2. Bounded pagination & snapshot/delta ingestion across all declared streams.
  await runCheck('bounded_pagination_and_ingestion', async () => {
    let totalAccepted = 0;
    let totalPages = 0;

    for (const stream of provider.streams) {
      const feedMode = stream.feedModes[0];
      const source = await insertMarketplaceSource(conn, tenantA, {
        connectionId: connA.connection_id,
        accountScope,
        providerNamespace,
        readerKind: stream.readerKind,
        streamKey: stream.streamKey,
        feedMode,
        removalSemantics: stream.removalSemantics,
      });
      createdSources.push({
        sourceId: source.source_id,
        streamKey: stream.streamKey,
        feedMode,
        readerKind: stream.readerKind,
      });

      const result = await runMarketplaceReader({
        conn,
        tenant: tenantA,
        connectionId: connA.connection_id,
        sourceId: source.source_id,
        registry: baseRegistry,
        pageSize,
        maxPages,
        sleep: noopSleep,
        resolveSecret: secrets.resolveSecret,
      });

      assertCheck(
        result.status === 'completed',
        `Stream "${stream.streamKey}" failed with status "${result.status}": ${result.failureMessage ?? ''}`
      );
      assertCheck(
        result.pagesProcessed >= 1,
        `Stream "${stream.streamKey}" processed 0 pages.`
      );
      assertCheck(
        result.recordsAccepted >= 1,
        `Stream "${stream.streamKey}" accepted 0 records.`
      );

      const stagedPages = await listMarketplaceStagedPages(
        conn,
        tenantA,
        connA.connection_id,
        result.runId
      );
      assertCheck(
        stagedPages.length === result.pagesProcessed &&
          stagedPages.every((p) => p.status === 'committed'),
        `Stream "${stream.streamKey}" staged pages did not all commit.`
      );

      const checkpoint = await getMarketplaceStreamCheckpoint(
        conn,
        tenantA,
        connA.connection_id,
        source.source_id
      );
      assertCheck(
        checkpoint !== null && Number(checkpoint.checkpoint_version) === result.pagesProcessed,
        `Stream "${stream.streamKey}" checkpoint version mismatch.`
      );
      assertCheck(
        checkpoint!.active_run_id === null,
        `Stream "${stream.streamKey}" lease was not released after completion.`
      );

      totalAccepted += result.recordsAccepted;
      totalPages += result.pagesProcessed;
    }

    return `Ingested ${createdSources.length} stream(s), ${totalPages} page(s), ${totalAccepted} accepted observation(s).`;
  });

  // 3. Atomic checkpoint & replay idempotency (zero duplicate observations).
  await runCheck('atomic_checkpoint_and_replay_idempotency', async () => {
    const target = createdSources[0];
    assertCheck(Boolean(target), 'No stream available for replay idempotency check.');

    const beforeCountRow = await marketplaceTables(conn, tenantA)
      .observations()
      .where({ connection_id: connA.connection_id, source_id: target.sourceId })
      .count('* as count')
      .first();
    const beforeCount = Number((beforeCountRow as unknown as { count: string | number })?.count ?? 0);

    // Reset checkpoint cursor to null on a fresh version to force full replay of identical records.
    await marketplaceTables(conn, tenantA)
      .streamCheckpoints()
      .where({ connection_id: connA.connection_id, source_id: target.sourceId })
      .update({ checkpoint: null });

    const replayResult = await runMarketplaceReader({
      conn,
      tenant: tenantA,
      connectionId: connA.connection_id,
      sourceId: target.sourceId,
      registry: baseRegistry,
      pageSize,
      maxPages,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });

    assertCheck(
      replayResult.status === 'completed',
      `Replay run failed with status "${replayResult.status}".`
    );
    assertCheck(
      replayResult.recordsAccepted === 0,
      `Replay accepted ${replayResult.recordsAccepted} duplicate observation(s); expected 0.`
    );
    assertCheck(
      replayResult.recordsDeduplicated === beforeCount,
      `Expected ${beforeCount} deduplicated observations on replay, got ${replayResult.recordsDeduplicated}.`
    );

    const afterCountRow = await marketplaceTables(conn, tenantA)
      .observations()
      .where({ connection_id: connA.connection_id, source_id: target.sourceId })
      .count('* as count')
      .first();
    const afterCount = Number((afterCountRow as unknown as { count: string | number })?.count ?? 0);
    assertCheck(
      afterCount === beforeCount,
      `Observation table count changed on replay (${beforeCount} -> ${afterCount}).`
    );

    return `Replayed ${beforeCount} observation(s) with 0 duplicates inserted.`;
  });

  // 4. Explicit failure classification (retryable, invalid_credentials, unsupported_measure, row_rejection).
  await runCheck('explicit_failure_classification', async () => {
    const primaryStream = provider.streams[0];
    const primaryReader = provider.readers[primaryStream.readerKind]!;

    const runWithWrappedReader = async (
      streamSuffix: string,
      wrappedReadPage: MarketplaceReader['readPage'],
      maxRetries = 2
    ) => {
      const faultRegistry = createMarketplaceProviderRegistry();
      faultRegistry.register({
        ...provider,
        readers: {
          ...provider.readers,
          [primaryStream.readerKind]: {
            kind: primaryStream.readerKind,
            readPage: wrappedReadPage,
          },
        },
      });
      const src = await insertMarketplaceSource(conn, tenantA, {
        connectionId: connA.connection_id,
        accountScope: `${accountScope}-${streamSuffix}`,
        providerNamespace,
        readerKind: primaryStream.readerKind,
        streamKey: primaryStream.streamKey,
        feedMode: primaryStream.feedModes[0],
        removalSemantics: primaryStream.removalSemantics,
      });
      const result = await runMarketplaceReader({
        conn,
        tenant: tenantA,
        connectionId: connA.connection_id,
        sourceId: src.source_id,
        registry: faultRegistry,
        pageSize,
        maxPages,
        maxRetries,
        retryBaseDelayMs: 0,
        sleep: noopSleep,
        resolveSecret: secrets.resolveSecret,
      });
      return { src, result };
    };

    // (a) Retryable transient failure -> recovers cleanly.
    let transientLeft = 1;
    const retryRecovery = await runWithWrappedReader('retry-ok', async (req) => {
      if (transientLeft > 0) {
        transientLeft -= 1;
        throw new MarketplaceReaderError({
          code: 'retryable',
          message: 'Conformance injected transient 429',
          retryAfterMs: 0,
          causeCode: '429',
        });
      }
      return primaryReader.readPage(req);
    });
    assertCheck(
      retryRecovery.result.status === 'completed' && retryRecovery.result.attemptCount >= 2,
      `Expected retryable recovery with attemptCount >= 2, got ${retryRecovery.result.status} (${retryRecovery.result.attemptCount}).`
    );

    // (b) Invalid credentials (with accidental secret in error message -> scrubbed, non-retryable, no checkpoint advance).
    const sampleSecret = secretValueList[0] ?? 'SECRET_SENTINEL_CONFORMANCE';
    let authCalls = 0;
    const authFail = await runWithWrappedReader('auth-fail', async () => {
      authCalls += 1;
      throw new MarketplaceReaderError({
        code: 'invalid_credentials',
        message: `Upstream rejected credential ${sampleSecret}`,
      });
    });
    assertCheck(
      authFail.result.status === 'failed_auth' &&
        authFail.result.failureCode === 'invalid_credentials' &&
        authCalls === 1,
      `Expected non-retryable failed_auth on invalid_credentials, got ${authFail.result.status} (calls=${authCalls}).`
    );
    assertCheck(
      !(authFail.result.failureMessage ?? '').includes(sampleSecret),
      'Resolved secret leaked into failed_auth failureMessage.'
    );
    const authCheckpoint = await getMarketplaceStreamCheckpoint(
      conn,
      tenantA,
      connA.connection_id,
      authFail.src.source_id
    );
    assertCheck(
      Number(authCheckpoint?.checkpoint_version ?? 0) === 0,
      'Checkpoint advanced despite invalid_credentials failure.'
    );

    // (c) Unsupported measure -> failed_validation, non-retryable, no checkpoint advance.
    const measureFail = await runWithWrappedReader('unsupported-measure', async () => {
      throw new MarketplaceReaderError({
        code: 'unsupported_measure',
        message: 'Undeclared measure gpu_seconds',
        measure: 'gpu_seconds',
        streamKey: primaryStream.streamKey,
      });
    });
    assertCheck(
      measureFail.result.status === 'failed_validation' &&
        measureFail.result.failureCode === 'unsupported_measure',
      `Expected failed_validation(unsupported_measure), got ${measureFail.result.status}(${measureFail.result.failureCode}).`
    );

    // (d) Row rejection alongside valid sibling rows -> persisted durably while valid rows commit.
    let injectedOnce = false;
    const rowRejRun = await runWithWrappedReader('row-rejection', async (req) => {
      const page = await primaryReader.readPage(req);
      if (!injectedOnce) {
        injectedOnce = true;
        return {
          ...page,
          rowRejections: [
            ...page.rowRejections,
            {
              code: 'row_rejection' as const,
              sourceEvidenceRef: 'conformance:bad-row:1',
              externalId: 'bad-ext-1',
              entityFamily: primaryStream.entityFamilies[0],
              reason: 'Injected invalid row payload for conformance check',
              field: 'quantityValue',
            },
          ],
        };
      }
      return page;
    });
    assertCheck(
      rowRejRun.result.status === 'completed' &&
        rowRejRun.result.recordsAccepted >= 1 &&
        rowRejRun.result.recordsRejected === 1,
      `Expected completed run with >=1 accepted and 1 rejected row, got ${rowRejRun.result.status} (accepted=${rowRejRun.result.recordsAccepted}, rejected=${rowRejRun.result.recordsRejected}).`
    );
    const persistedRejections = await listMarketplaceRowRejections(
      conn,
      tenantA,
      connA.connection_id,
      rowRejRun.result.runId
    );
    assertCheck(
      persistedRejections.length === 1 &&
        persistedRejections[0].source_evidence_ref === 'conformance:bad-row:1',
      'Row rejection was not persisted durably.'
    );

    return 'Verified retryable recovery, invalid_credentials (scrubbed), unsupported_measure, and durable row_rejection alongside sibling commits.';
  });

  // 5. Bounded credential scoping & zero secret leakage.
  await runCheck('bounded_credential_scoping_and_no_leakage', async () => {
    for (const observedKey of observedCredentialKeys) {
      assertCheck(
        declaredCredentialKeys.has(observedKey),
        `Reader observed undeclared credential key "${observedKey}".`
      );
    }

    // Undeclared extra credential key must be rejected before calling reader.
    const primaryStream = provider.streams[0];
    const extraCredConn = await insertMarketplaceConnection(conn, tenantA, {
      providerKey: provider.providerKey,
      contractVersion: provider.contractVersion,
      displayName: 'Conformance Extra Cred Conn',
      credentialSecretRefs: {
        ...secrets.secretRefs,
        unauthorized_extra_secret: 'secret-ref-unauthorized',
      },
    });
    const extraCredSrc = await insertMarketplaceSource(conn, tenantA, {
      connectionId: extraCredConn.connection_id,
      accountScope: `${accountScope}-extra-cred`,
      providerNamespace,
      readerKind: primaryStream.readerKind,
      streamKey: primaryStream.streamKey,
      feedMode: primaryStream.feedModes[0],
      removalSemantics: primaryStream.removalSemantics,
    });
    const extraCredResult = await runMarketplaceReader({
      conn,
      tenant: tenantA,
      connectionId: extraCredConn.connection_id,
      sourceId: extraCredSrc.source_id,
      registry: baseRegistry,
      pageSize,
      maxPages,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });
    assertCheck(
      extraCredResult.status === 'failed_auth' &&
        extraCredResult.failureCode === 'invalid_credentials',
      `Expected failed_auth for undeclared credential key, got ${extraCredResult.status}.`
    );

    // Missing required credential key (when provider declares any required key).
    const firstRequired = provider.credentialRequirements.find((r) => r.required);
    if (firstRequired) {
      const missingCredConn = await insertMarketplaceConnection(conn, tenantA, {
        providerKey: provider.providerKey,
        contractVersion: provider.contractVersion,
        displayName: 'Conformance Missing Cred Conn',
        credentialSecretRefs: {},
      });
      const missingCredSrc = await insertMarketplaceSource(conn, tenantA, {
        connectionId: missingCredConn.connection_id,
        accountScope: `${accountScope}-missing-cred`,
        providerNamespace,
        readerKind: primaryStream.readerKind,
        streamKey: primaryStream.streamKey,
        feedMode: primaryStream.feedModes[0],
        removalSemantics: primaryStream.removalSemantics,
      });
      const missingResult = await runMarketplaceReader({
        conn,
        tenant: tenantA,
        connectionId: missingCredConn.connection_id,
        sourceId: missingCredSrc.source_id,
        registry: baseRegistry,
        pageSize,
        maxPages,
        sleep: noopSleep,
        resolveSecret: secrets.resolveSecret,
      });
      assertCheck(
        missingResult.status === 'failed_auth' &&
          missingResult.failureCode === 'invalid_credentials',
        `Expected failed_auth for missing required credential "${firstRequired.key}", got ${missingResult.status}.`
      );
    }

    await assertNoSecretLeakageInTenantDb(conn, tenantA, secretValueList);
    return `Verified bounded credential scoping (${declaredCredentialKeys.size} declared key(s)), undeclared/missing rejection, and zero secret persistence.`;
  });

  // 6. Cross-tenant isolation.
  await runCheck('cross_tenant_isolation', async () => {
    const primaryStream = provider.streams[0];
    const targetSourceA = createdSources[0];
    assertCheck(Boolean(targetSourceA), 'Missing tenantA source for isolation check.');

    // Tenant B attempting to run Tenant A's connection/source must be rejected.
    let crossTenantRejected = false;
    try {
      await runMarketplaceReader({
        conn,
        tenant: tenantB,
        connectionId: connA.connection_id,
        sourceId: targetSourceA.sourceId,
        registry: baseRegistry,
        pageSize,
        maxPages,
        sleep: noopSleep,
        resolveSecret: secrets.resolveSecret,
      });
    } catch (error) {
      crossTenantRejected =
        error instanceof MarketplaceRunnerConfigurationError &&
        error.code === 'connection_not_found';
    }
    assertCheck(
      crossTenantRejected,
      'Cross-tenant invocation against tenantA connection was not rejected with connection_not_found.'
    );

    // Tenant B running the same provider with identical accountScope/externalIds stays isolated.
    const connB = await insertMarketplaceConnection(conn, tenantB, {
      providerKey: provider.providerKey,
      contractVersion: provider.contractVersion,
      displayName: `Conformance ${provider.providerKey} (Tenant B)`,
      credentialSecretRefs: secrets.secretRefs,
    });
    const sourceB = await insertMarketplaceSource(conn, tenantB, {
      connectionId: connB.connection_id,
      accountScope,
      providerNamespace,
      readerKind: primaryStream.readerKind,
      streamKey: primaryStream.streamKey,
      feedMode: primaryStream.feedModes[0],
      removalSemantics: primaryStream.removalSemantics,
    });

    const resultB = await runMarketplaceReader({
      conn,
      tenant: tenantB,
      connectionId: connB.connection_id,
      sourceId: sourceB.source_id,
      registry: baseRegistry,
      pageSize,
      maxPages,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });
    assertCheck(
      resultB.status === 'completed' && resultB.recordsAccepted >= 1,
      `Tenant B independent ingestion failed: ${resultB.status}`
    );

    const runsB = await listMarketplaceIngestionRuns(conn, tenantB, connB.connection_id, sourceB.source_id);
    assertCheck(
      runsB.length === 1 && runsB[0].tenant === tenantB,
      'Tenant B run history is not strictly tenant-scoped.'
    );

    await assertNoSecretLeakageInTenantDb(conn, tenantB, secretValueList);
    return `Verified cross-tenant refusal and isolated parallel ingestion for tenantB (${resultB.recordsAccepted} observations).`;
  });

  const passed = checks.every((c) => c.passed);
  const report: MarketplaceConformanceReport = {
    passed,
    providerKey: provider.providerKey,
    readerKinds: provider.readerKinds,
    checks,
  };

  if (!passed && throwOnFailure) {
    const failedLines = checks
      .filter((c) => !c.passed)
      .map((c) => `- ${c.name}: ${c.details}`)
      .join('\n');
    throw new Error(
      `Marketplace reader conformance failed for provider "${provider.providerKey}":\n${failedLines}`
    );
  }

  return report;
}

export interface RunMarketplaceCoverageTemporalConformanceOptions {
  readonly conn: Knex;
  readonly tenant: string;
  readonly provider: MarketplaceProviderRegistration;
  readonly accountScopeAlpha?: string;
  readonly accountScopeBeta?: string;
  readonly providerNamespace?: string;
  readonly pageSize?: number;
  readonly syntheticSecretValues?: Readonly<Record<string, string>>;
  readonly throwOnFailure?: boolean;
}

/**
 * Reusable S3 coverage, removal-eligibility, and temporal-read conformance
 * runner for any provider registration (reusable by T003 and S19).
 */
export async function runMarketplaceCoverageTemporalConformance(
  options: RunMarketplaceCoverageTemporalConformanceOptions
): Promise<MarketplaceConformanceReport> {
  const {
    conn,
    tenant,
    provider,
    accountScopeAlpha = `conf-cov-alpha-${randomUUID().slice(0, 6)}`,
    accountScopeBeta = `conf-cov-beta-${randomUUID().slice(0, 6)}`,
    providerNamespace = `conformance.coverage.${provider.providerKey}`,
    pageSize = 2,
    syntheticSecretValues,
    throwOnFailure = true,
  } = options;

  const checks: MarketplaceConformanceCheckResult[] = [];
  const runCheck = async (
    name: string,
    fn: () => Promise<string> | string
  ): Promise<void> => {
    try {
      const details = await fn();
      checks.push({ name, passed: true, details });
    } catch (error) {
      checks.push({
        name,
        passed: false,
        details: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const snapshotStream =
    provider.streams.find((s) => s.feedModes.includes('snapshot')) ?? provider.streams[0];
  assertCheck(Boolean(snapshotStream), `Provider "${provider.providerKey}" declares no streams.`);

  const secrets = buildSyntheticSecretFixture(provider, syntheticSecretValues);
  const noopSleep = async () => {};
  const baseRegistry = createMarketplaceProviderRegistry();
  baseRegistry.register(provider);

  const connection = await insertMarketplaceConnection(conn, tenant, {
    providerKey: provider.providerKey,
    contractVersion: provider.contractVersion,
    displayName: `Coverage Conformance ${provider.providerKey}`,
    credentialSecretRefs: secrets.secretRefs,
  });

  const sourceAlpha = await insertMarketplaceSource(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: accountScopeAlpha,
    providerNamespace,
    readerKind: snapshotStream.readerKind,
    streamKey: snapshotStream.streamKey,
    feedMode: snapshotStream.feedModes.includes('snapshot') ? 'snapshot' : snapshotStream.feedModes[0],
    removalSemantics: snapshotStream.removalSemantics,
  });

  const sourceBeta = await insertMarketplaceSource(conn, tenant, {
    connectionId: connection.connection_id,
    accountScope: accountScopeBeta,
    providerNamespace,
    readerKind: snapshotStream.readerKind,
    streamKey: snapshotStream.streamKey,
    feedMode: snapshotStream.feedModes.includes('snapshot') ? 'snapshot' : snapshotStream.feedModes[0],
    removalSemantics: snapshotStream.removalSemantics,
  });

  let alphaCompleteRunId: string | null = null;
  let alphaCompleteAt: string | null = null;

  await runCheck('authoritative_complete_coverage_and_dual_account_isolation', async () => {
    const runAlpha = await runMarketplaceReader({
      conn,
      tenant,
      connectionId: connection.connection_id,
      sourceId: sourceAlpha.source_id,
      registry: baseRegistry,
      pageSize,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });
    const runBeta = await runMarketplaceReader({
      conn,
      tenant,
      connectionId: connection.connection_id,
      sourceId: sourceBeta.source_id,
      registry: baseRegistry,
      pageSize,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });

    assertCheck(runAlpha.status === 'completed', `Alpha run failed: ${runAlpha.status}`);
    assertCheck(runBeta.status === 'completed', `Beta run failed: ${runBeta.status}`);

    const healthAlpha = await getMarketplaceScopeHealth(
      conn,
      tenant,
      connection.connection_id,
      sourceAlpha.source_id
    );
    const healthBeta = await getMarketplaceScopeHealth(
      conn,
      tenant,
      connection.connection_id,
      sourceBeta.source_id
    );
    assertCheck(
      healthAlpha !== null &&
        healthAlpha.lastCompleteRunId === runAlpha.runId &&
        healthAlpha.latestAuthoritative === true &&
        healthAlpha.latestCompleteness === 'complete',
      'Alpha scope did not record complete authoritative coverage.'
    );
    assertCheck(
      healthBeta !== null &&
        healthBeta.lastCompleteRunId === runBeta.runId &&
        healthBeta.latestAuthoritative === true,
      'Beta scope did not record complete authoritative coverage.'
    );

    alphaCompleteRunId = healthAlpha.lastCompleteRunId;
    alphaCompleteAt = healthAlpha.lastCompleteAt;

    return `Recorded complete authoritative coverage for ${accountScopeAlpha} and ${accountScopeBeta}.`;
  });

  await runCheck('partial_and_non_authoritative_preserve_last_complete_coverage', async () => {
    const baseReader = provider.readers[snapshotStream.readerKind]!;
    const degradedRegistry = createMarketplaceProviderRegistry();
    degradedRegistry.register({
      ...provider,
      readers: {
        ...provider.readers,
        [snapshotStream.readerKind]: {
          kind: snapshotStream.readerKind,
          async readPage(req: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
            const page = await baseReader.readPage(req);
            return {
              ...page,
              records: page.records.slice(0, 1),
              nextCheckpoint: null,
              completeness: 'partial',
              coverage: { ...page.coverage, authoritative: false },
            };
          },
        },
      },
    });

    const partialRun = await runMarketplaceReader({
      conn,
      tenant,
      connectionId: connection.connection_id,
      sourceId: sourceAlpha.source_id,
      registry: degradedRegistry,
      pageSize,
      sleep: noopSleep,
      resolveSecret: secrets.resolveSecret,
    });
    assertCheck(partialRun.status === 'completed', `Partial run failed: ${partialRun.status}`);
    assertCheck(
      partialRun.inferredRemovals === 0,
      `Partial non-authoritative run inferred ${partialRun.inferredRemovals} removal(s); expected 0.`
    );

    const healthAfter = await getMarketplaceScopeHealth(
      conn,
      tenant,
      connection.connection_id,
      sourceAlpha.source_id
    );
    assertCheck(
      healthAfter !== null &&
        healthAfter.latestRunId === partialRun.runId &&
        healthAfter.latestCompleteness === 'partial' &&
        healthAfter.latestAuthoritative === false &&
        healthAfter.lastCompleteRunId === alphaCompleteRunId &&
        healthAfter.lastCompleteAt === alphaCompleteAt,
      'Partial non-authoritative run clobbered last_complete_* authoritative coverage.'
    );

    return 'Verified partial/non-authoritative run preserves last-complete coverage and infers 0 removals.';
  });

  await runCheck('temporal_latest_and_history_reads_with_staleness', async () => {
    const latestAlpha = await readLatestMarketplaceScopeEvidence(conn, tenant, {
      connectionId: connection.connection_id,
      accountScope: accountScopeAlpha,
      providerNamespace,
      asOfNow: '2026-12-20T00:00:00.000Z',
    });
    assertCheck(
      latestAlpha.length >= 1 && latestAlpha.every((item) => item.found),
      'Expected non-empty resolved latest evidence for alpha scope.'
    );

    const staleAlpha = await readLatestMarketplaceScopeEvidence(conn, tenant, {
      connectionId: connection.connection_id,
      accountScope: accountScopeAlpha,
      providerNamespace,
      asOfNow: '2027-06-01T00:00:00.000Z',
      staleAfterMs: 1_000,
    });
    assertCheck(
      staleAlpha.some((item) => item.isStale && item.lastGoodObservation !== null),
      'Expected expired staleness window to surface isStale while retaining lastGoodObservation.'
    );

    const historyAlpha = await readMarketplaceObservationHistory(conn, tenant, {
      connectionId: connection.connection_id,
      accountScope: accountScopeAlpha,
      providerNamespace,
    });
    assertCheck(
      historyAlpha.length >= latestAlpha.length,
      'Expected observation audit history to retain all committed observations.'
    );

    return `Verified latest (${latestAlpha.length}), stale-window retention, and audit history (${historyAlpha.length}) reads.`;
  });

  const passed = checks.every((c) => c.passed);
  const report: MarketplaceConformanceReport = {
    passed,
    providerKey: provider.providerKey,
    readerKinds: provider.readerKinds,
    checks,
  };

  if (!passed && throwOnFailure) {
    const failedLines = checks
      .filter((c) => !c.passed)
      .map((c) => `- ${c.name}: ${c.details}`)
      .join('\n');
    throw new Error(
      `Marketplace coverage/temporal conformance failed for provider "${provider.providerKey}":\n${failedLines}`
    );
  }

  return report;
}
