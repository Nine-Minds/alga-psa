import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import {
  FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
  FIXTURE_INITIAL_CHECKPOINT_KEY,
  FIXTURE_PROCUREMENT_DELTA_STREAM,
  FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceSimulatedProcessLossError,
  computeMarketplaceContentFingerprint,
  createConsumptionFixtureProvider,
  createMarketplaceProviderRegistry,
  createProcurementFixtureProvider,
  defaultMarketplaceProviderRegistry,
  findMarketplaceExternalIdentity,
  getMarketplaceScopeHealth,
  insertMarketplaceConnection,
  insertMarketplaceExternalIdentity,
  insertMarketplaceSource,
  listMarketplaceScopeHealth,
  marketplaceTables,
  readAsOfMarketplaceEvidence,
  readAsOfMarketplaceScopeEvidence,
  readLatestMarketplaceEvidence,
  readLatestMarketplaceScopeEvidence,
  readMarketplaceObservationHistory,
  runMarketplaceCoverageTemporalConformance,
  runMarketplaceReader,
  type MarketplaceNormalizedRecord,
  type MarketplaceOfferRecord,
  type MarketplaceSecretResolver,
  type MarketplaceSubscriptionTermRecord,
} from '@ee/lib/integrations/marketplace';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T003 — Ingestion coverage, complete-scope absence removals vs. explicit removals,
 * distinct value states, staleness retention, and late/out-of-order/first_observed
 * bitemporal evidence reads (plan pl-1c2265e9, slice S3, features F007, F008).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceCoverageTemporal.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const S3_MIGRATION_FILENAME = '20261218040000_create_marketplace_coverage_and_temporal_state.cjs';
const FK_VIOLATION = '23503';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s3_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s3-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    if (/^\d+_/.test(entry.name) && entry.name > S3_MIGRATION_FILENAME) continue;
    const src = path.join(eeDir, entry.name);
    const dst = path.join(tempDir, entry.name);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
  return tempDir;
}

async function createAdminKnex(database: string): Promise<Knex> {
  return knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
      database,
    },
    migrations: { directory: mergedMigrationsDir },
    pool: { min: 0, max: 2 },
  });
}

function makeMemorySecretResolver(map: Record<string, string>): MarketplaceSecretResolver {
  return async (_tenant, refs, key) => {
    const ref = refs[key];
    if (!ref || !(ref in map)) {
      throw new Error(`Secret ref "${String(ref)}" not found for key "${key}".`);
    }
    return map[ref];
  };
}

function withFingerprint<T extends Omit<MarketplaceNormalizedRecord, 'contentFingerprint'>>(
  record: T
): T & { readonly contentFingerprint: string } {
  return {
    ...record,
    contentFingerprint: computeMarketplaceContentFingerprint(
      record as unknown as Parameters<typeof computeMarketplaceContentFingerprint>[0]
    ),
  };
}

function makeSubSeatRecord(params: {
  accountScope: string;
  providerNamespace: string;
  externalId: string;
  quantityValue: string | null;
  effectiveAt?: string | null;
  effectiveStart?: string | null;
  effectiveEnd?: string | null;
  effectiveDateBasis?: 'source_effective' | 'first_observed';
  observedAt: string;
  sourceEvidenceRef: string;
  sourceRevision?: string | null;
  valueStatus?: 'present' | 'explicit_zero' | 'missing' | 'unsupported' | 'stale' | 'removed';
}): MarketplaceSubscriptionTermRecord {
  return withFingerprint({
    entityFamily: 'subscription_term' as const,
    subject: {
      accountScope: params.accountScope,
      providerNamespace: params.providerNamespace,
      entityFamily: 'subscription_term' as const,
      externalId: params.externalId,
      displayName: `Subscription ${params.externalId}`,
    },
    measure: 'purchased_seats',
    unit: 'seat',
    quantityValue: params.quantityValue,
    currencyCode: null,
    effective: {
      effectiveAt: params.effectiveAt !== undefined ? params.effectiveAt : '2026-11-27T00:00:00.000Z',
      effectiveStart: params.effectiveStart ?? null,
      effectiveEnd: params.effectiveEnd ?? null,
      effectiveDateBasis: params.effectiveDateBasis ?? 'source_effective',
    },
    observedAt: params.observedAt,
    sourceEvidenceRef: params.sourceEvidenceRef,
    sourceRevision: params.sourceRevision ?? null,
    valueStatus: params.valueStatus ?? 'present',
  });
}

function makeOfferCostRecord(params: {
  accountScope: string;
  providerNamespace: string;
  externalId: string;
  unitAmount: string | null;
  currencyCode: string | null;
  effectiveAt?: string | null;
  effectiveDateBasis?: 'source_effective' | 'first_observed';
  observedAt: string;
  sourceEvidenceRef: string;
  sourceRevision?: string | null;
  valueStatus: 'present' | 'explicit_zero' | 'missing' | 'unsupported' | 'stale' | 'removed';
}): MarketplaceOfferRecord {
  return withFingerprint({
    entityFamily: 'offer' as const,
    subject: {
      accountScope: params.accountScope,
      providerNamespace: params.providerNamespace,
      entityFamily: 'offer' as const,
      externalId: params.externalId,
      displayName: `Offer ${params.externalId}`,
    },
    measure: 'unit_wholesale_cost',
    unit: 'seat_month',
    unitAmount: params.unitAmount,
    currencyCode: params.currencyCode,
    effective: {
      effectiveAt: params.effectiveAt !== undefined ? params.effectiveAt : '2026-11-27T00:00:00.000Z',
      effectiveDateBasis: params.effectiveDateBasis ?? 'source_effective',
    },
    observedAt: params.observedAt,
    sourceEvidenceRef: params.sourceEvidenceRef,
    sourceRevision: params.sourceRevision ?? null,
    valueStatus: params.valueStatus,
  });
}

describeDb('Marketplace ingestion coverage, removals & temporal evidence S3 (T003, real PostgreSQL)', () => {
  const noopSleep = async () => {};

  beforeAll(async () => {
    mergedMigrationsDir = buildMergedCeEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName,
      migrationsDir: mergedMigrationsDir,
      runSeeds: false,
    });
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    const admin = await createAdminKnex('postgres');
    try {
      await admin.raw(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
        [databaseName]
      );
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy().catch(() => undefined);
    }
    if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
      fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
    }
  });

  it('runs S3 populated-DB migration down -> up cleanly, supports unmerged EE runner, and enforces composite FKs (23503)', async () => {
    const tenantA = await createTenant(db, `S3 Mig Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `S3 Mig Tenant B ${randomUUID().slice(0, 6)}`);

    const connA = await insertMarketplaceConnection(db, tenantA, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'S3 Mig Conn A',
    });
    const connA2 = await insertMarketplaceConnection(db, tenantA, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'S3 Mig Conn A2',
    });
    const srcA = await insertMarketplaceSource(db, tenantA, {
      connectionId: connA.connection_id,
      accountScope: 'acct-mig',
      providerNamespace: 'ns-mig',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });
    const idA = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connA.connection_id,
      accountScope: 'acct-mig',
      providerNamespace: 'ns-mig',
      entityFamily: 'subscription_term',
      externalId: 'sub-mig-1',
    });

    // Populate S3 tables before testing populated-DB down -> up roundtrip.
    await marketplaceTables(db, tenantA).scopeCoverage().insert({
      tenant: tenantA,
      connection_id: connA.connection_id,
      source_id: srcA.source_id,
      account_scope: srcA.account_scope,
      provider_namespace: srcA.provider_namespace,
      stream_key: srcA.stream_key,
      feed_mode: srcA.feed_mode,
      removal_semantics: srcA.removal_semantics,
    });
    await marketplaceTables(db, tenantA).snapshotCycleSeen().insert({
      tenant: tenantA,
      connection_id: connA.connection_id,
      source_id: srcA.source_id,
      snapshot_cycle_id: randomUUID(),
      identity_id: idA.identity_id,
      measure: 'purchased_seats',
      entity_family: 'subscription_term',
      last_value_status: 'present',
      observed_at: new Date('2026-12-18T08:00:00.000Z'),
      seen_in_run_id: randomUUID(),
      seen_page_sequence: 1,
    });

    // Cross-tenant and cross-connection FKs must reject with SQLSTATE 23503.
    await expect(
      db('marketplace_scope_coverage').insert({
        tenant: tenantB,
        connection_id: connA.connection_id,
        source_id: srcA.source_id,
        account_scope: 'acct-mig',
        provider_namespace: 'ns-mig',
        stream_key: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
        feed_mode: 'snapshot',
        removal_semantics: 'complete_snapshot_absence',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_scope_coverage').insert({
        tenant: tenantA,
        connection_id: connA2.connection_id,
        source_id: srcA.source_id, // belongs to connA, not connA2
        account_scope: 'acct-mig',
        provider_namespace: 'ns-mig',
        stream_key: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
        feed_mode: 'snapshot',
        removal_semantics: 'complete_snapshot_absence',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_snapshot_cycle_seen').insert({
        tenant: tenantB,
        connection_id: connA.connection_id,
        source_id: srcA.source_id,
        snapshot_cycle_id: randomUUID(),
        identity_id: idA.identity_id,
        measure: 'purchased_seats',
        entity_family: 'subscription_term',
        last_value_status: 'present',
        observed_at: new Date('2026-12-18T08:00:00.000Z'),
        seen_in_run_id: randomUUID(),
        seen_page_sequence: 1,
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // Populated-DB down -> up roundtrip + direct unmerged EE migration module require check.
    const admin = await createAdminKnex(databaseName);
    try {
      await admin.migrate.down({ name: S3_MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_scope_coverage')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_snapshot_cycle_seen')).toBe(false);
      // S1/S2 tables remain intact.
      expect(await admin.schema.hasTable('marketplace_stream_checkpoints')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(true);

      await admin.migrate.up({ name: S3_MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_scope_coverage')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_snapshot_cycle_seen')).toBe(true);

      // Verify unmerged EE migration file resolves citusDistribution.cjs directly without temp merge.
      const unmergedMigration = require(
        path.join(repoRoot, 'ee/server/migrations', S3_MIGRATION_FILENAME)
      );
      await unmergedMigration.up(admin); // idempotent re-run
      expect(await admin.schema.hasTable('marketplace_scope_coverage')).toBe(true);
    } finally {
      await admin.destroy();
    }
  });

  it('enforces complete vs. partial/unknown/non-authoritative/truncated/row-rejected coverage, dual-account isolation, crash-resume deduped snapshot absence removal, idempotent replay, and reactivation (F007)', async () => {
    const tenant = await createTenant(db, `S3 Coverage Tenant ${randomUUID().slice(0, 6)}`);
    const resolveSecret = makeMemorySecretResolver({ 'ref-proc': 'SYNTHETIC_PROC_KEY' });

    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Dual-Account Distributor',
      credentialSecretRefs: { distributor_api_key: 'ref-proc' },
    });

    const ns = 'dist.dual-account';
    const srcAlpha = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-alpha',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });
    const srcBeta = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-beta',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });

    const buildAccountRecords = (
      accountScope: string,
      ids: readonly string[],
      observedAt: string,
      rev: string,
      effectiveAt = '2026-11-27T00:00:00.000Z'
    ) =>
      ids.map((externalId, idx) =>
        makeSubSeatRecord({
          accountScope,
          providerNamespace: ns,
          externalId,
          quantityValue: String(10 + idx * 5),
          effectiveAt,
          observedAt,
          sourceEvidenceRef: `${accountScope}:${externalId}:${rev}`,
          sourceRevision: rev,
        })
      );

    // 1. Initial multi-page complete authoritative snapshots for both acct-alpha and acct-beta.
    const alphaInitial = buildAccountRecords(
      'acct-alpha',
      ['sub-keep-p1', 'sub-remove-x', 'sub-keep-p2a', 'sub-keep-p2b'],
      '2026-12-01T08:00:00.000Z',
      'rev-1'
    );
    const betaInitial = buildAccountRecords(
      'acct-beta',
      ['sub-keep-p1', 'sub-remove-x', 'sub-beta-only'],
      '2026-12-01T08:00:00.000Z',
      'rev-1'
    );

    const makeRegistry = (
      recordsByAccount: Record<string, readonly MarketplaceNormalizedRecord[]>,
      faults?: Parameters<typeof createProcurementFixtureProvider>[0]['faults']
    ) => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        createProcurementFixtureProvider({
          faults,
          getRecordsForStream: ({ accountScope }) => recordsByAccount[accountScope] ?? [],
        })
      );
      return reg;
    };

    const t1 = new Date('2026-12-01T08:00:00.000Z');
    const regInitial = makeRegistry({ 'acct-alpha': alphaInitial, 'acct-beta': betaInitial });

    const runAlpha1 = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcAlpha.source_id,
      registry: regInitial,
      pageSize: 2,
      now: () => t1,
      sleep: noopSleep,
      resolveSecret,
    });
    const runBeta1 = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcBeta.source_id,
      registry: regInitial,
      pageSize: 2,
      now: () => t1,
      sleep: noopSleep,
      resolveSecret,
    });

    expect(runAlpha1).toMatchObject({
      status: 'completed',
      pagesProcessed: 2,
      recordsAccepted: 4,
      inferredRemovals: 0,
    });
    expect(runBeta1).toMatchObject({
      status: 'completed',
      pagesProcessed: 2,
      recordsAccepted: 3,
      inferredRemovals: 0,
    });

    const healthAlpha1 = await getMarketplaceScopeHealth(
      db,
      tenant,
      conn.connection_id,
      srcAlpha.source_id,
      { asOfNow: t1 }
    );
    expect(healthAlpha1).toMatchObject({
      accountScope: 'acct-alpha',
      lastCompleteRunId: runAlpha1.runId,
      lastCompleteAt: t1.toISOString(),
      latestCompleteness: 'complete',
      latestAuthoritative: true,
      isStale: false,
    });
    const allHealth = await listMarketplaceScopeHealth(db, tenant, {
      connectionId: conn.connection_id,
      asOfNow: t1,
    });
    expect(allHealth.map((h) => h.accountScope)).toEqual(['acct-alpha', 'acct-beta']);

    // 2. Ineligible replays on acct-alpha omitting sub-remove-x:
    //    partial, unknown, non-authoritative, truncatedByMaxPages, row rejections, and failed auth.
    //    NONE may remove any subject or overwrite lastCompleteRunId / lastCompleteAt!
    const alphaOmittingX = [alphaInitial[0], alphaInitial[2], alphaInitial[3]]; // unchanged records (deduplicated!)

    const ineligibleScenarios: Array<{
      label: string;
      time: Date;
      maxPages?: number;
      faults: NonNullable<Parameters<typeof createProcurementFixtureProvider>[0]['faults']>;
      expectedLatestCompleteness: 'partial' | 'unknown' | 'complete';
      expectedLatestAuthoritative: boolean;
    }> = [
      {
        label: 'partial completeness on terminal page',
        time: new Date('2026-12-02T08:00:00.000Z'),
        faults: { completenessByCheckpoint: { '*': 'partial' } },
        expectedLatestCompleteness: 'partial',
        expectedLatestAuthoritative: true,
      },
      {
        label: 'unknown completeness on sweep',
        time: new Date('2026-12-03T08:00:00.000Z'),
        faults: { completenessByCheckpoint: { [FIXTURE_INITIAL_CHECKPOINT_KEY]: 'unknown' } },
        expectedLatestCompleteness: 'complete',
        expectedLatestAuthoritative: true,
      },
      {
        label: 'non-authoritative complete snapshot',
        time: new Date('2026-12-04T08:00:00.000Z'),
        faults: { authoritativeByCheckpoint: { '*': false } },
        expectedLatestCompleteness: 'complete',
        expectedLatestAuthoritative: false,
      },
      {
        label: 'truncatedByMaxPages (only page 1 of 2 fetched)',
        time: new Date('2026-12-05T08:00:00.000Z'),
        maxPages: 1,
        faults: {},
        expectedLatestCompleteness: 'partial',
        expectedLatestAuthoritative: true,
      },
      {
        label: 'complete snapshot with unresolved row rejections',
        time: new Date('2026-12-06T08:00:00.000Z'),
        faults: {
          rowRejectionsByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: [
              {
                code: 'row_rejection',
                sourceEvidenceRef: 'alpha:corrupt-row',
                reason: 'Malformed upstream row prevented complete sweep',
              },
            ],
          },
        },
        expectedLatestCompleteness: 'complete',
        expectedLatestAuthoritative: true,
      },
    ];

    for (const scenario of ineligibleScenarios) {
      // Ensure snapshot starts from null checkpoint for each independent scenario.
      await marketplaceTables(db, tenant)
        .streamCheckpoints()
        .where({ connection_id: conn.connection_id, source_id: srcAlpha.source_id })
        .update({ checkpoint: null });

      const res = await runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: srcAlpha.source_id,
        registry: makeRegistry({ 'acct-alpha': alphaOmittingX }, scenario.faults),
        pageSize: 2,
        maxPages: scenario.maxPages ?? 10,
        now: () => scenario.time,
        sleep: noopSleep,
        resolveSecret,
      });
      expect(res.status, scenario.label).toBe('completed');
      expect(res.inferredRemovals, scenario.label).toBe(0);

      const idX = await findMarketplaceExternalIdentity(db, tenant, {
        connectionId: conn.connection_id,
        accountScope: 'acct-alpha',
        providerNamespace: ns,
        entityFamily: 'subscription_term',
        externalId: 'sub-remove-x',
      });
      expect(idX?.status, scenario.label).toBe('active');

      const health = await getMarketplaceScopeHealth(
        db,
        tenant,
        conn.connection_id,
        srcAlpha.source_id,
        { asOfNow: scenario.time }
      );
      expect(health?.latestRunId, scenario.label).toBe(res.runId);
      expect(health?.latestCompleteness, scenario.label).toBe(scenario.expectedLatestCompleteness);
      expect(health?.latestAuthoritative, scenario.label).toBe(
        scenario.expectedLatestAuthoritative
      );
      // CRITICAL: lastCompleteRunId and lastCompleteAt remain preserved from runAlpha1!
      expect(health?.lastCompleteRunId, scenario.label).toBe(runAlpha1.runId);
      expect(health?.lastCompleteAt, scenario.label).toBe(t1.toISOString());
    }

    // Failed run must also never erase lastCompleteRunId / lastCompleteAt.
    const tFail = new Date('2026-12-06T12:00:00.000Z');
    const failedRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcAlpha.source_id,
      registry: makeRegistry(
        { 'acct-alpha': alphaOmittingX },
        {
          errorsByCheckpoint: {
            '*': { code: 'invalid_credentials', message: 'Expired token' },
          },
        }
      ),
      pageSize: 2,
      now: () => tFail,
      sleep: noopSleep,
      resolveSecret,
    });
    expect(failedRun.status).toBe('failed_auth');
    const healthAfterFail = await getMarketplaceScopeHealth(
      db,
      tenant,
      conn.connection_id,
      srcAlpha.source_id,
      { asOfNow: tFail }
    );
    expect(healthAfterFail?.latestRunStatus).toBe('failed_auth');
    expect(healthAfterFail?.latestFailureCode).toBe('invalid_credentials');
    expect(healthAfterFail?.lastCompleteRunId).toBe(runAlpha1.runId);
    expect(healthAfterFail?.lastCompleteAt).toBe(t1.toISOString());

    // 3. Delta (explicit_event) and snapshot (explicit_only) never infer absence removals;
    //    explicit valueStatus: 'removed' IS recorded and retains prior observations.
    const srcDelta = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-explicit',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_DELTA_STREAM,
      feedMode: 'delta',
      removalSemantics: 'explicit_event',
    });
    const srcExplicitOnly = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-explicit-only',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'explicit_only',
    });

    const expInit = buildAccountRecords(
      'acct-explicit',
      ['sub-exp-1', 'sub-exp-2'],
      '2026-12-01T08:00:00.000Z',
      'exp-1'
    );
    await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcDelta.source_id,
      registry: makeRegistry({ 'acct-explicit': expInit }),
      pageSize: 5,
      now: () => new Date('2026-12-01T08:00:00.000Z'),
      sleep: noopSleep,
      resolveSecret,
    });
    // Reset delta checkpoint & omit sub-exp-2 -> delta never infers removal.
    await marketplaceTables(db, tenant)
      .streamCheckpoints()
      .where({ connection_id: conn.connection_id, source_id: srcDelta.source_id })
      .update({ checkpoint: null });
    const deltaOmit = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcDelta.source_id,
      registry: makeRegistry({ 'acct-explicit': [expInit[0]] }),
      pageSize: 5,
      now: () => new Date('2026-12-02T08:00:00.000Z'),
      sleep: noopSleep,
      resolveSecret,
    });
    expect(deltaOmit.inferredRemovals).toBe(0);

    // explicit_only snapshot omitting a subject -> zero absence removals.
    const expOnlyInit = buildAccountRecords(
      'acct-explicit-only',
      ['sub-eo-1', 'sub-eo-2'],
      '2026-12-01T08:00:00.000Z',
      'eo-1'
    );
    await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcExplicitOnly.source_id,
      registry: makeRegistry({ 'acct-explicit-only': expOnlyInit }),
      pageSize: 5,
      now: () => new Date('2026-12-01T08:00:00.000Z'),
      sleep: noopSleep,
      resolveSecret,
    });
    const eoOmit = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcExplicitOnly.source_id,
      registry: makeRegistry({ 'acct-explicit-only': [expOnlyInit[0]] }),
      pageSize: 5,
      now: () => new Date('2026-12-02T08:00:00.000Z'),
      sleep: noopSleep,
      resolveSecret,
    });
    expect(eoOmit.inferredRemovals).toBe(0);

    // Now send an EXPLICIT removal event on delta stream for sub-exp-2.
    await marketplaceTables(db, tenant)
      .streamCheckpoints()
      .where({ connection_id: conn.connection_id, source_id: srcDelta.source_id })
      .update({ checkpoint: null });
    const explicitRemovalRec = makeSubSeatRecord({
      accountScope: 'acct-explicit',
      providerNamespace: ns,
      externalId: 'sub-exp-2',
      quantityValue: null,
      effectiveAt: '2026-12-03T00:00:00.000Z',
      observedAt: '2026-12-03T08:00:00.000Z',
      sourceEvidenceRef: 'acct-explicit:sub-exp-2:removed',
      sourceRevision: 'exp-2-removed',
      valueStatus: 'removed',
    });
    await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcDelta.source_id,
      registry: makeRegistry({ 'acct-explicit': [explicitRemovalRec] }),
      pageSize: 5,
      now: () => new Date('2026-12-03T08:00:00.000Z'),
      sleep: noopSleep,
      resolveSecret,
    });
    const exp2Identity = await findMarketplaceExternalIdentity(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-explicit',
      providerNamespace: ns,
      entityFamily: 'subscription_term',
      externalId: 'sub-exp-2',
    });
    expect(exp2Identity?.status).toBe('removed');
    const exp2Latest = await readLatestMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: exp2Identity!.identity_id,
      measure: 'purchased_seats',
      asOfNow: '2026-12-04T00:00:00.000Z',
    });
    expect(exp2Latest).toMatchObject({
      found: true,
      observedStatus: 'removed',
      effectiveStatus: 'removed',
      removalProvenance: 'explicit_event',
    });
    const exp2History = await readMarketplaceObservationHistory(db, tenant, {
      connectionId: conn.connection_id,
      identityId: exp2Identity!.identity_id,
      measure: 'purchased_seats',
    });
    expect(exp2History.map((h) => h.observation.value_status)).toEqual(['present', 'removed']);

    // 4. Eligible complete authoritative multi-page snapshot on acct-alpha omitting sub-remove-x,
    //    WITH CRASH between page 1 and page 2 + RESUME, AND unchanged deduplicated records!
    await marketplaceTables(db, tenant)
      .streamCheckpoints()
      .where({ connection_id: conn.connection_id, source_id: srcAlpha.source_id })
      .update({ checkpoint: null });

    const tCrash = new Date('2026-12-07T08:00:00.000Z');
    const regOmitX = makeRegistry({ 'acct-alpha': alphaOmittingX });

    // Run A: commits page 1 (2 deduplicated records: sub-keep-p1, sub-keep-p2a), then crashes before page 2 commits!
    await expect(
      runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: srcAlpha.source_id,
        registry: regOmitX,
        pageSize: 2,
        leaseTtlMs: 200,
        now: () => tCrash,
        sleep: noopSleep,
        resolveSecret,
        hooks: {
          beforePageCommit: async ({ pageSequence }) => {
            if (pageSequence === 2) {
              throw new MarketplaceSimulatedProcessLossError('Crash after page 1');
            }
          },
        },
      })
    ).rejects.toThrowError(MarketplaceSimulatedProcessLossError);

    // Run B: resumes after lease expiry from offset:2, commits page 2 (1 deduplicated record: sub-keep-p2b),
    // reaches terminal completion (`nextCheckpoint: null`, `completeness: 'complete'`).
    const tResume = new Date('2026-12-07T08:05:00.000Z');
    const resumedComplete = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcAlpha.source_id,
      registry: regOmitX,
      pageSize: 2,
      now: () => tResume,
      sleep: noopSleep,
      resolveSecret,
    });
    expect(resumedComplete).toMatchObject({
      status: 'completed',
      pagesProcessed: 1,
      recordsAccepted: 0, // page 2 record was unchanged -> deduplicated!
      recordsDeduplicated: 1,
      inferredRemovals: 1, // ONLY sub-remove-x removed!
    });

    // Verify acct-alpha identities: ONLY sub-remove-x is removed; all 3 unchanged deduplicated subjects stay active!
    const alphaStates = await readLatestMarketplaceScopeEvidence(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-alpha',
      providerNamespace: ns,
      asOfNow: '2026-12-08T00:00:00.000Z',
    });
    const alphaByExt = new Map(alphaStates.map((s) => [s.identity!.external_id, s] as const));
    expect(alphaByExt.get('sub-keep-p1')?.effectiveStatus).toBe('present');
    expect(alphaByExt.get('sub-keep-p1')?.identity?.status).toBe('active');
    expect(alphaByExt.get('sub-keep-p2a')?.effectiveStatus).toBe('present');
    expect(alphaByExt.get('sub-keep-p2a')?.identity?.status).toBe('active');
    expect(alphaByExt.get('sub-keep-p2b')?.effectiveStatus).toBe('present');
    expect(alphaByExt.get('sub-keep-p2b')?.identity?.status).toBe('active');
    expect(alphaByExt.get('sub-remove-x')).toMatchObject({
      effectiveStatus: 'removed',
      observedStatus: 'removed',
      removalProvenance: 'inferred_complete_snapshot_absence',
      effectiveDateBasis: 'first_observed',
    });
    expect(alphaByExt.get('sub-remove-x')?.identity?.status).toBe('removed');

    // Verify dual-account isolation: ALL subjects in acct-beta (including sub-remove-x!) are untouched!
    const betaStates = await readLatestMarketplaceScopeEvidence(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-beta',
      providerNamespace: ns,
      asOfNow: '2026-12-08T00:00:00.000Z',
    });
    expect(betaStates).toHaveLength(3);
    for (const st of betaStates) {
      expect(st.effectiveStatus).toBe('present');
      expect(st.identity?.status).toBe('active');
    }

    // Verify scope health updated lastCompleteRunId to the resumed complete run!
    const healthAfterComplete = await getMarketplaceScopeHealth(
      db,
      tenant,
      conn.connection_id,
      srcAlpha.source_id,
      { asOfNow: tResume }
    );
    expect(healthAfterComplete).toMatchObject({
      lastCompleteRunId: resumedComplete.runId,
      lastCompleteAt: tResume.toISOString(),
      lastInferredRemovalCount: 1,
    });

    // Idempotent replay of the exact same complete snapshot -> 0 duplicate removal observations!
    const tReplay = new Date('2026-12-08T08:00:00.000Z');
    const idempotentReplay = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcAlpha.source_id,
      registry: regOmitX,
      pageSize: 2,
      now: () => tReplay,
      sleep: noopSleep,
      resolveSecret,
    });
    expect(idempotentReplay).toMatchObject({
      status: 'completed',
      recordsAccepted: 0,
      recordsDeduplicated: 3,
      inferredRemovals: 0,
    });

    // 5. Re-introduce sub-remove-x in a later snapshot -> reactivates to 'active' with full history!
    const tReactivate = new Date('2026-12-09T08:00:00.000Z');
    const alphaReactivated = [
      ...alphaOmittingX,
      makeSubSeatRecord({
        accountScope: 'acct-alpha',
        providerNamespace: ns,
        externalId: 'sub-remove-x',
        quantityValue: '25',
        effectiveAt: '2026-12-09T00:00:00.000Z',
        observedAt: tReactivate.toISOString(),
        sourceEvidenceRef: 'acct-alpha:sub-remove-x:rev-reactivated',
        sourceRevision: 'rev-reactivated',
      }),
    ];
    const reactivateRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: srcAlpha.source_id,
      registry: makeRegistry({ 'acct-alpha': alphaReactivated }),
      pageSize: 2,
      now: () => tReactivate,
      sleep: noopSleep,
      resolveSecret,
    });
    expect(reactivateRun).toMatchObject({
      status: 'completed',
      recordsAccepted: 1,
      recordsDeduplicated: 3,
      inferredRemovals: 0,
    });

    const xIdentityAfter = await findMarketplaceExternalIdentity(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-alpha',
      providerNamespace: ns,
      entityFamily: 'subscription_term',
      externalId: 'sub-remove-x',
    });
    expect(xIdentityAfter?.status).toBe('active');

    const xHistory = await readMarketplaceObservationHistory(db, tenant, {
      connectionId: conn.connection_id,
      identityId: xIdentityAfter!.identity_id,
      measure: 'purchased_seats',
    });
    expect(xHistory.map((h) => h.observation.value_status)).toEqual([
      'present',
      'removed',
      'present',
    ]);
    expect(xHistory[1].removalProvenance).toBe('inferred_complete_snapshot_absence');
  });

  it('persists and reads all six distinct value statuses and evaluates staleness while retaining lastGoodObservation (F007)', async () => {
    const tenant = await createTenant(db, `S3 States Tenant ${randomUUID().slice(0, 6)}`);
    const resolveSecret = makeMemorySecretResolver({ 'ref-states': 'SYNTHETIC_STATES_KEY' });

    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Distinct States Distributor',
      credentialSecretRefs: { distributor_api_key: 'ref-states' },
    });
    const ns = 'dist.states';
    const source = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-states',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'explicit_only',
    });

    const t1 = new Date('2026-12-01T08:00:00.000Z');
    const records1: MarketplaceNormalizedRecord[] = [
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-present',
        unitAmount: '80',
        currencyCode: 'USD',
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:present:1',
        sourceRevision: 'v1',
        valueStatus: 'present',
      }),
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-zero',
        unitAmount: '0',
        currencyCode: 'USD',
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:zero:1',
        sourceRevision: 'v1',
        valueStatus: 'explicit_zero',
      }),
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-missing',
        unitAmount: null,
        currencyCode: null,
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:missing:1',
        sourceRevision: 'v1',
        valueStatus: 'missing',
      }),
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-unsupported',
        unitAmount: null,
        currencyCode: null,
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:unsupported:1',
        sourceRevision: 'v1',
        valueStatus: 'unsupported',
      }),
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-will-stale',
        unitAmount: '95',
        currencyCode: 'USD',
        effectiveAt: '2026-11-27T00:00:00.000Z',
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:will-stale:1',
        sourceRevision: 'v1',
        valueStatus: 'present',
      }),
      makeOfferCostRecord({
        accountScope: 'acct-states',
        providerNamespace: ns,
        externalId: 'offer-removed',
        unitAmount: null,
        currencyCode: null,
        observedAt: t1.toISOString(),
        sourceEvidenceRef: 'st:removed:1',
        sourceRevision: 'v1',
        valueStatus: 'removed',
      }),
    ];

    const reg1 = createMarketplaceProviderRegistry();
    reg1.register(
      createProcurementFixtureProvider({
        customRecordsByStream: { [FIXTURE_PROCUREMENT_SNAPSHOT_STREAM]: records1 },
      })
    );
    const run1 = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: source.source_id,
      registry: reg1,
      pageSize: 10,
      now: () => t1,
      sleep: noopSleep,
      resolveSecret,
    });
    expect(run1).toMatchObject({ status: 'completed', recordsAccepted: 6, recordsRejected: 0 });

    // Second snapshot emits an explicit `valueStatus: 'stale'` for offer-will-stale.
    const t2 = new Date('2026-12-05T08:00:00.000Z');
    const reg2 = createMarketplaceProviderRegistry();
    reg2.register(
      createProcurementFixtureProvider({
        customRecordsByStream: {
          [FIXTURE_PROCUREMENT_SNAPSHOT_STREAM]: [
            makeOfferCostRecord({
              accountScope: 'acct-states',
              providerNamespace: ns,
              externalId: 'offer-will-stale',
              unitAmount: null,
              currencyCode: null,
              effectiveAt: '2026-12-05T00:00:00.000Z',
              observedAt: t2.toISOString(),
              sourceEvidenceRef: 'st:will-stale:2',
              sourceRevision: 'v2',
              valueStatus: 'stale',
            }),
          ],
        },
      })
    );
    await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: source.source_id,
      registry: reg2,
      pageSize: 10,
      now: () => t2,
      sleep: noopSleep,
      resolveSecret,
    });

    const latest = await readLatestMarketplaceScopeEvidence(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-states',
      providerNamespace: ns,
      asOfNow: '2026-12-05T09:00:00.000Z',
      staleAfterMs: 86_400_000,
    });
    const byExt = new Map(latest.map((item) => [item.identity!.external_id, item] as const));

    expect(byExt.get('offer-present')).toMatchObject({
      observedStatus: 'present',
      effectiveStatus: 'present',
      isStale: false,
      observation: { unit_amount: '80.000000', currency_code: 'USD' },
    });
    expect(byExt.get('offer-zero')).toMatchObject({
      observedStatus: 'explicit_zero',
      effectiveStatus: 'explicit_zero',
      isStale: false,
      observation: { unit_amount: '0.000000', currency_code: 'USD' },
    });
    expect(byExt.get('offer-missing')).toMatchObject({
      observedStatus: 'missing',
      effectiveStatus: 'missing',
      isStale: false,
      observation: { unit_amount: null, currency_code: null },
    });
    expect(byExt.get('offer-unsupported')).toMatchObject({
      observedStatus: 'unsupported',
      effectiveStatus: 'unsupported',
      isStale: false,
      observation: { unit_amount: null, currency_code: null },
    });
    expect(byExt.get('offer-will-stale')).toMatchObject({
      observedStatus: 'stale',
      effectiveStatus: 'stale',
      isStale: true,
      stalenessReasons: ['explicit_stale_observation'],
      lastGoodObservation: { unit_amount: '95.000000', currency_code: 'USD' },
    });
    expect(byExt.get('offer-removed')).toMatchObject({
      observedStatus: 'removed',
      effectiveStatus: 'removed',
      removalProvenance: 'explicit_event',
    });

    // Expired freshness window surfaces effectiveStatus 'stale' while preserving lastGoodObservation.
    const expiredRead = await readLatestMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: byExt.get('offer-present')!.identityId,
      measure: 'unit_wholesale_cost',
      asOfNow: '2026-12-20T00:00:00.000Z',
      staleAfterMs: 3_600_000, // 1h < 15 days
    });
    expect(expiredRead).toMatchObject({
      observedStatus: 'present',
      effectiveStatus: 'stale',
      isStale: true,
      stalenessReasons: ['stale_window_exceeded'],
      lastGoodObservation: { unit_amount: '80.000000', currency_code: 'USD' },
    });

    // Disabling the source also surfaces stale alongside retained lastGoodObservation.
    await marketplaceTables(db, tenant)
      .sources()
      .where({ connection_id: conn.connection_id, source_id: source.source_id })
      .update({ status: 'disabled' });
    const disabledRead = await readLatestMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: byExt.get('offer-present')!.identityId,
      measure: 'unit_wholesale_cost',
      asOfNow: '2026-12-05T09:00:00.000Z',
    });
    expect(disabledRead).toMatchObject({
      observedStatus: 'present',
      effectiveStatus: 'stale',
      isStale: true,
      stalenessReasons: ['source_inactive'],
      lastGoodObservation: { unit_amount: '80.000000', currency_code: 'USD' },
    });
  });

  it('retains superseded, late, out-of-order, and non-backdated first_observed evidence with exact bitemporal as-of and latest reads (F008)', async () => {
    const tenant = await createTenant(db, `S3 Temporal Tenant ${randomUUID().slice(0, 6)}`);
    const resolveSecret = makeMemorySecretResolver({ 'ref-temp': 'SYNTHETIC_TEMP_KEY' });

    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Temporal Distributor',
      credentialSecretRefs: { distributor_api_key: 'ref-temp' },
    });
    const ns = 'dist.temporal';
    const source = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-temporal',
      providerNamespace: ns,
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'explicit_only',
    });

    const ingestRecords = async (
      records: readonly MarketplaceNormalizedRecord[],
      now: Date
    ) => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        createProcurementFixtureProvider({
          customRecordsByStream: { [FIXTURE_PROCUREMENT_SNAPSHOT_STREAM]: records },
          faults: {
            windowByCheckpoint: {
              '*': {
                windowStart: '2026-11-27T00:00:00.000Z',
                windowEnd: '2026-12-27T00:00:00.000Z',
              },
            },
          },
        })
      );
      return runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: source.source_id,
        registry: reg,
        pageSize: 10,
        now: () => now,
        sleep: noopSleep,
        resolveSecret,
      });
    };

    // A. first_observed with no source effective date -> anchored to observedAt (NOT windowStart!).
    const firstObservedAt = '2026-12-10T09:00:00.000Z';
    const firstObsRun = await ingestRecords(
      [
        makeSubSeatRecord({
          accountScope: 'acct-temporal',
          providerNamespace: ns,
          externalId: 'sub-first-observed',
          quantityValue: '15',
          effectiveAt: null,
          effectiveDateBasis: 'first_observed',
          observedAt: firstObservedAt,
          sourceEvidenceRef: 'temp:first-obs:1',
          sourceRevision: 'fo-1',
        }),
      ],
      new Date(firstObservedAt)
    );
    expect(firstObsRun).toMatchObject({ status: 'completed', recordsAccepted: 1 });

    const firstObsId = await findMarketplaceExternalIdentity(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-temporal',
      providerNamespace: ns,
      entityFamily: 'subscription_term',
      externalId: 'sub-first-observed',
    });

    // As-of BEFORE firstObservedAt (even inside coverage.windowStart!) returns unobserved.
    const beforeFirstObs = await readAsOfMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: firstObsId!.identity_id,
      measure: 'purchased_seats',
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
    });
    expect(beforeFirstObs).toMatchObject({
      found: false,
      effectiveStatus: 'unobserved',
      observation: null,
    });

    // As-of AT firstObservedAt returns the anchored record with effectiveDateBasis: 'first_observed'.
    const atFirstObs = await readAsOfMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: firstObsId!.identity_id,
      measure: 'purchased_seats',
      asOfEffectiveAt: firstObservedAt,
    });
    expect(atFirstObs).toMatchObject({
      found: true,
      effectiveStatus: 'present',
      effectiveDateBasis: 'first_observed',
      effectiveAt: firstObservedAt,
      observedAt: firstObservedAt,
      observation: { quantity_value: '15.000000' },
    });

    // B. Late historical arrival, late correction, and out-of-order observedAt on sub-bitemporal.
    const o0 = '2026-12-10T08:00:00.000Z';
    const o1 = '2026-12-12T08:00:00.000Z';
    const o2 = '2026-12-13T08:00:00.000Z';
    const o3 = '2026-12-14T08:00:00.000Z';

    // Step 1: T2 (Dec 12) arrives at O1 (qty 42).
    await ingestRecords(
      [
        makeSubSeatRecord({
          accountScope: 'acct-temporal',
          providerNamespace: ns,
          externalId: 'sub-bitemporal',
          quantityValue: '42',
          effectiveAt: '2026-12-12T00:00:00.000Z',
          observedAt: o1,
          sourceEvidenceRef: 'temp:bi:t2',
          sourceRevision: 'bi-t2-v1',
        }),
      ],
      new Date(o1)
    );

    // Step 2: Late historical T1 (Dec 01) arrives at O2 > O1 (qty 40).
    await ingestRecords(
      [
        makeSubSeatRecord({
          accountScope: 'acct-temporal',
          providerNamespace: ns,
          externalId: 'sub-bitemporal',
          quantityValue: '40',
          effectiveAt: '2026-12-01T00:00:00.000Z',
          observedAt: o2,
          sourceEvidenceRef: 'temp:bi:t1-late',
          sourceRevision: 'bi-t1-v1',
        }),
      ],
      new Date(o2)
    );

    // Step 3: Late correction for T1 (Dec 01) arrives at O3 > O2 (qty 38).
    await ingestRecords(
      [
        makeSubSeatRecord({
          accountScope: 'acct-temporal',
          providerNamespace: ns,
          externalId: 'sub-bitemporal',
          quantityValue: '38',
          effectiveAt: '2026-12-01T00:00:00.000Z',
          observedAt: o3,
          sourceEvidenceRef: 'temp:bi:t1-correction',
          sourceRevision: 'bi-t1-v2',
        }),
      ],
      new Date(o3)
    );

    // Step 4: Out-of-order observation for T0 (Nov 27) arrives later in wall time with earlier observedAt O0 < O1 (qty 35).
    await ingestRecords(
      [
        makeSubSeatRecord({
          accountScope: 'acct-temporal',
          providerNamespace: ns,
          externalId: 'sub-bitemporal',
          quantityValue: '35',
          effectiveAt: '2026-11-27T00:00:00.000Z',
          observedAt: o0,
          sourceEvidenceRef: 'temp:bi:t0-ooo',
          sourceRevision: 'bi-t0-v1',
        }),
      ],
      new Date('2026-12-15T08:00:00.000Z')
    );

    // Verify monotonic first_observed_at (O0) and last_observed_at (O3 — never regressed to O0!).
    const biIdentity = await findMarketplaceExternalIdentity(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-temporal',
      providerNamespace: ns,
      entityFamily: 'subscription_term',
      externalId: 'sub-bitemporal',
    });
    expect(new Date(biIdentity!.first_observed_at).toISOString()).toBe(o0);
    expect(new Date(biIdentity!.last_observed_at).toISOString()).toBe(o3);

    // All 4 observations are retained in append-only audit history.
    const biHistory = await readMarketplaceObservationHistory(db, tenant, {
      connectionId: conn.connection_id,
      identityId: biIdentity!.identity_id,
      measure: 'purchased_seats',
    });
    expect(biHistory).toHaveLength(4);
    const byRev = new Map(
      biHistory.map((item) => [item.observation.source_revision!, item] as const)
    );
    expect(byRev.get('bi-t1-v1')?.isSuperseded).toBe(true);
    expect(byRev.get('bi-t1-v1')?.supersededByObservationId).toBe(
      byRev.get('bi-t1-v2')?.observation.observation_id
    );
    expect(byRev.get('bi-t1-v1')?.isLateArrival).toBe(true);
    expect(byRev.get('bi-t1-v2')?.isLateArrival).toBe(true);
    expect(byRev.get('bi-t0-v1')?.isOutOfOrderObservedAt).toBe(true);

    // Bitemporal as-of reads:
    // 1. Best current knowledge for T1 (Dec 01) -> late correction 38 wins.
    const t1Current = await readAsOfMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: biIdentity!.identity_id,
      measure: 'purchased_seats',
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
    });
    expect(t1Current).toMatchObject({
      found: true,
      effectiveStatus: 'present',
      effectiveDateBasis: 'source_effective',
      observedAt: o3,
      arrivedLate: true,
      supersededEarlierCount: 1,
      observation: { quantity_value: '38.000000' },
    });

    // 2. What was known about T1 as of O2 -> 40 (before O3 correction).
    const t1AtO2 = await readAsOfMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: biIdentity!.identity_id,
      measure: 'purchased_seats',
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
      asOfObservedAt: o2,
    });
    expect(t1AtO2.observation?.quantity_value).toBe('40.000000');

    // 3. What was known about T1 as of O1 -> 35 (T0 observed at O0).
    const t1AtO1 = await readAsOfMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: biIdentity!.identity_id,
      measure: 'purchased_seats',
      asOfEffectiveAt: '2026-12-01T00:00:00.000Z',
      asOfObservedAt: o1,
    });
    expect(t1AtO1.observation?.quantity_value).toBe('35.000000');

    // 4. Latest read at Dec 20 -> T2 (42) wins (NOT overridden by late T1 correction).
    const latestBi = await readLatestMarketplaceEvidence(db, tenant, {
      connectionId: conn.connection_id,
      identityId: biIdentity!.identity_id,
      measure: 'purchased_seats',
      asOfNow: '2026-12-20T00:00:00.000Z',
    });
    expect(latestBi.observation?.quantity_value).toBe('42.000000');
    expect(latestBi.effectiveAt).toBe('2026-12-12T00:00:00.000Z');

    // 5. Scope batch as-of read returns both identities cleanly at Dec 10 09:00.
    const scopeAsOf = await readAsOfMarketplaceScopeEvidence(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-temporal',
      providerNamespace: ns,
      asOfEffectiveAt: firstObservedAt,
    });
    const scopeByExt = new Map(scopeAsOf.map((s) => [s.identity!.external_id, s] as const));
    expect(scopeByExt.get('sub-first-observed')?.observation?.quantity_value).toBe('15.000000');
    expect(scopeByExt.get('sub-bitemporal')?.observation?.quantity_value).toBe('38.000000');
  });

  it('passes reusable S3 coverage & temporal conformance assertions for procurement and consumption fixtures without registering default providers', async () => {
    const tenant = await createTenant(db, `S3 Conf Tenant ${randomUUID().slice(0, 6)}`);

    const procReport = await runMarketplaceCoverageTemporalConformance({
      conn: db,
      tenant,
      provider: createProcurementFixtureProvider(),
      pageSize: 2,
    });
    expect(procReport.passed).toBe(true);
    expect(procReport.checks.every((c) => c.passed)).toBe(true);

    const consReport = await runMarketplaceCoverageTemporalConformance({
      conn: db,
      tenant,
      provider: createConsumptionFixtureProvider(),
      pageSize: 2,
    });
    expect(consReport.passed).toBe(true);
    expect(consReport.checks.every((c) => c.passed)).toBe(true);

    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
  });
});
