import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import {
  FIXTURE_CONSUMPTION_DELTA_STREAM,
  FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
  FIXTURE_INITIAL_CHECKPOINT_KEY,
  FIXTURE_PROCUREMENT_DELTA_STREAM,
  FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceSimulatedProcessLossError,
  createCombinedFixtureProvider,
  createConsumptionFixtureProvider,
  createMarketplaceProviderRegistry,
  createProcurementFixtureProvider,
  defaultMarketplaceProviderRegistry,
  getMarketplaceIngestionRun,
  getMarketplaceStreamCheckpoint,
  insertMarketplaceConnection,
  insertMarketplaceExternalIdentity,
  insertMarketplaceObservation,
  insertMarketplaceSource,
  listMarketplaceIngestionRuns,
  listMarketplaceRowRejections,
  listMarketplaceStagedPages,
  marketplaceTables,
  runMarketplaceReader,
  runMarketplaceReaderConformance,
  type MarketplaceSecretResolver,
} from '@ee/lib/integrations/marketplace';
import {
  MARKETPLACE_READER_INGEST_JOB,
  marketplaceReaderIngestHandler,
} from '../../lib/jobs/handlers/marketplaceReaderIngestHandler';
import { JobHandlerRegistry } from '../../lib/jobs/jobHandlerRegistry';
import { registerAllJobHandlers } from '../../lib/jobs/registerAllHandlers';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T002 — Marketplace reader runner, atomic checkpoints, crash recovery,
 * competing workers CAS race, bounded credentials, and fixture conformance
 * (plan pl-1c2265e9, slice S2, features F005, F006, F009).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server src/test/integration/marketplaceReaderRunner.integration.test.ts
 */

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const S2_MIGRATION_FILENAME = '20261218030000_create_marketplace_ingestion_runtime.cjs';
const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const sqlstate = (code: string) => ({ code });

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s2_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s2-migrations-'));
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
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

function makeMemorySecretResolver(
  map: Record<string, string>
): MarketplaceSecretResolver {
  return async (_tenant, refs, key) => {
    const ref = refs[key];
    if (!ref || !(ref in map)) {
      throw new Error(`Secret ref "${String(ref)}" not found for key "${key}".`);
    }
    return map[ref];
  };
}

function createBarrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) {
      release();
    }
    await gate;
  };
}

describeDb('Marketplace reader runner S2 (T002, real PostgreSQL)', () => {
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

  it('runs S2 migration down -> up -> down -> up cleanly and enforces composite FKs (23503) and partial unique dedupe indexes (23505)', async () => {
    const admin = await createAdminKnex(databaseName);
    try {
      // Roll back any newer EE migrations depending on S2 tables in reverse order before
      // exercising S2's isolated down -> up -> down -> up roundtrip, then restore to latest.
      const newerEeMigrations = fs
        .readdirSync(path.join(repoRoot, 'ee/server/migrations'))
        // Only marketplace migrations can depend on S2; unrelated ones may be irreversible.
        .filter((name) => /^\d+_.*marketplace/.test(name) && name > S2_MIGRATION_FILENAME)
        .sort()
        .reverse();
      for (const newer of newerEeMigrations) {
        await admin.migrate.down({ name: newer });
      }

      await admin.migrate.down({ name: S2_MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_stream_checkpoints')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_ingestion_runs')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_ingestion_staged_pages')).toBe(false);
      expect(await admin.schema.hasTable('marketplace_ingestion_row_rejections')).toBe(false);
      // S1 tables remain intact.
      expect(await admin.schema.hasTable('marketplace_observations')).toBe(true);

      await admin.migrate.up({ name: S2_MIGRATION_FILENAME });
      expect(await admin.schema.hasTable('marketplace_stream_checkpoints')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_ingestion_runs')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_ingestion_staged_pages')).toBe(true);
      expect(await admin.schema.hasTable('marketplace_ingestion_row_rejections')).toBe(true);

      await admin.migrate.down({ name: S2_MIGRATION_FILENAME });
      await admin.migrate.up({ name: S2_MIGRATION_FILENAME });
      await admin.migrate.latest();
    } finally {
      await admin.destroy();
    }

    const tenantA = await createTenant(db, `S2 Mig Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `S2 Mig Tenant B ${randomUUID().slice(0, 6)}`);

    const connA = await insertMarketplaceConnection(db, tenantA, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Tenant A Conn',
    });
    const srcA = await insertMarketplaceSource(db, tenantA, {
      connectionId: connA.connection_id,
      accountScope: 'acct-mig',
      providerNamespace: 'ns-mig',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const idA = await insertMarketplaceExternalIdentity(db, tenantA, {
      connectionId: connA.connection_id,
      accountScope: 'acct-mig',
      providerNamespace: 'ns-mig',
      entityFamily: 'offer',
      externalId: 'offer-dedupe-1',
    });

    // Cross-tenant FK rejected on S2 runtime tables (23503)
    await expect(
      db('marketplace_stream_checkpoints').insert({
        tenant: tenantB,
        connection_id: connA.connection_id,
        source_id: srcA.source_id,
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    await expect(
      db('marketplace_ingestion_runs').insert({
        tenant: tenantB,
        connection_id: connA.connection_id,
        source_id: srcA.source_id,
        worker_id: 'w-cross',
        status: 'running',
        feed_mode: 'snapshot',
      })
    ).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // Partial unique index #1: source_revision IS NOT NULL
    await insertMarketplaceObservation(db, tenantA, {
      connectionId: connA.connection_id,
      sourceId: srcA.source_id,
      identityId: idA.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '80.000000',
      currencyCode: 'USD',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-18T08:00:00.000Z',
      sourceEvidenceRef: 'ref-1',
      sourceRevision: 'rev-1',
      contentFingerprint: 'fp-rev-1',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await expect(
      insertMarketplaceObservation(db, tenantA, {
        connectionId: connA.connection_id,
        sourceId: srcA.source_id,
        identityId: idA.identity_id,
        entityFamily: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        unitAmount: '80.000000',
        currencyCode: 'USD',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T09:00:00.000Z',
        sourceEvidenceRef: 'ref-1-dup',
        sourceRevision: 'rev-1',
        contentFingerprint: 'fp-different-but-same-rev',
        valueStatus: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    // Partial unique index #2: source_revision IS NULL -> dedupe on content_fingerprint
    await insertMarketplaceObservation(db, tenantA, {
      connectionId: connA.connection_id,
      sourceId: srcA.source_id,
      identityId: idA.identity_id,
      entityFamily: 'offer',
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '82.000000',
      currencyCode: 'USD',
      effectiveDateBasis: 'source_effective',
      observedAt: '2026-12-18T08:00:00.000Z',
      sourceEvidenceRef: 'ref-2',
      sourceRevision: null,
      contentFingerprint: 'fp-null-rev-1',
      valueStatus: 'present',
      completeness: 'complete',
    });
    await expect(
      insertMarketplaceObservation(db, tenantA, {
        connectionId: connA.connection_id,
        sourceId: srcA.source_id,
        identityId: idA.identity_id,
        entityFamily: 'offer',
        measure: 'unit_wholesale_cost',
        unit: 'seat_month',
        unitAmount: '82.000000',
        currencyCode: 'USD',
        effectiveDateBasis: 'source_effective',
        observedAt: '2026-12-18T09:00:00.000Z',
        sourceEvidenceRef: 'ref-2-dup',
        sourceRevision: null,
        contentFingerprint: 'fp-null-rev-1',
        valueStatus: 'present',
        completeness: 'complete',
      })
    ).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
  });

  it('ingests multi-page snapshot & delta feeds for procurement and consumption fixtures and invokes via the EE job handler (F005, F006, F009)', async () => {
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);

    const tenant = await createTenant(db, `S2 Ingest MSP ${randomUUID().slice(0, 6)}`);
    const registry = createMarketplaceProviderRegistry();
    const procProvider = createProcurementFixtureProvider();
    const consProvider = createConsumptionFixtureProvider();
    registry.register(procProvider);
    registry.register(consProvider);

    const resolveSecret = makeMemorySecretResolver({
      'ref-proc': 'proc-secret-val',
      'ref-cons': 'cons-secret-val',
    });

    const procConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: procProvider.providerKey,
      contractVersion: procProvider.contractVersion,
      displayName: 'Distributor Conn',
      credentialSecretRefs: { distributor_api_key: 'ref-proc' },
    });
    const procSnapSource = await insertMarketplaceSource(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-msp-1',
      providerNamespace: 'dist.synthetic',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });
    const procDeltaSource = await insertMarketplaceSource(db, tenant, {
      connectionId: procConn.connection_id,
      accountScope: 'acct-msp-1',
      providerNamespace: 'dist.synthetic',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_DELTA_STREAM,
      feedMode: 'delta',
      removalSemantics: 'explicit_event',
    });

    const consConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: consProvider.providerKey,
      contractVersion: consProvider.contractVersion,
      displayName: 'Directory Conn',
      credentialSecretRefs: { directory_read_token: 'ref-cons' },
    });
    const consSnapSource = await insertMarketplaceSource(db, tenant, {
      connectionId: consConn.connection_id,
      accountScope: 'acct-msp-1',
      providerNamespace: 'dir.synthetic',
      readerKind: 'consumption',
      streamKey: FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });
    const consDeltaSource = await insertMarketplaceSource(db, tenant, {
      connectionId: consConn.connection_id,
      accountScope: 'acct-msp-1',
      providerNamespace: 'dir.synthetic',
      readerKind: 'consumption',
      streamKey: FIXTURE_CONSUMPTION_DELTA_STREAM,
      feedMode: 'delta',
      removalSemantics: 'explicit_event',
    });

    // Multi-page procurement snapshot (4 records / pageSize 2 -> 2 pages)
    const procSnapRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: procConn.connection_id,
      sourceId: procSnapSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });
    expect(procSnapRun).toMatchObject({
      status: 'completed',
      pagesProcessed: 2,
      recordsAccepted: 4,
      recordsDeduplicated: 0,
      recordsRejected: 0,
      committedCheckpoint: null,
      committedCheckpointVersion: '2',
    });

    // Replay procurement snapshot -> 0 accepted, 4 deduplicated, checkpoint advances cleanly
    const procReplayRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: procConn.connection_id,
      sourceId: procSnapSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });
    expect(procReplayRun).toMatchObject({
      status: 'completed',
      pagesProcessed: 2,
      recordsAccepted: 0,
      recordsDeduplicated: 4,
      committedCheckpointVersion: '4',
    });

    // Multi-page procurement delta (3 records / pageSize 2 -> 2 data pages + 1 steady-cursor confirmation)
    const procDeltaRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: procConn.connection_id,
      sourceId: procDeltaSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });
    expect(procDeltaRun).toMatchObject({
      status: 'completed',
      pagesProcessed: 3,
      recordsAccepted: 3,
      committedCheckpoint: `${FIXTURE_PROCUREMENT_DELTA_STREAM}:cursor:end`,
      committedCheckpointVersion: '3',
    });

    // Polling again at the steady delta cursor confirms zero new records in 1 page
    const procDeltaCaughtUp = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: procConn.connection_id,
      sourceId: procDeltaSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });
    expect(procDeltaCaughtUp).toMatchObject({
      status: 'completed',
      pagesProcessed: 1,
      recordsAccepted: 0,
      recordsDeduplicated: 0,
      committedCheckpoint: `${FIXTURE_PROCUREMENT_DELTA_STREAM}:cursor:end`,
      committedCheckpointVersion: '4',
    });

    // Verify EE job handler registration (enterprise only) + invocation via handler
    const prevEdition = process.env.EDITION;
    try {
      process.env.EDITION = 'enterprise';
      await registerAllJobHandlers({
        includeEnterprise: true,
        force: true,
        jobService: {} as never,
        storageService: {} as never,
      });
      expect(JobHandlerRegistry.has(MARKETPLACE_READER_INGEST_JOB)).toBe(true);

      const jobId = `job-cons-snap-${randomUUID().slice(0, 8)}`;
      const consSnapViaJob = await marketplaceReaderIngestHandler(
        jobId,
        {
          tenantId: tenant,
          connectionId: consConn.connection_id,
          sourceId: consSnapSource.source_id,
          pageSize: 2,
        },
        {
          conn: db,
          registry,
          resolveSecret,
          runReader: runMarketplaceReader,
          sleep: async () => {},
        }
      );
      expect(consSnapViaJob).toMatchObject({
        status: 'completed',
        pagesProcessed: 2,
        recordsAccepted: 4,
        recordsDeduplicated: 0,
      });
      const jobRunRow = await getMarketplaceIngestionRun(
        db,
        tenant,
        consConn.connection_id,
        consSnapViaJob!.runId
      );
      expect(jobRunRow?.job_id).toBe(jobId);

      // Consumption delta run (3 records / pageSize 2 -> 2 data pages + 1 steady-cursor confirmation)
      const consDeltaRun = await runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: consConn.connection_id,
        sourceId: consDeltaSource.source_id,
        registry,
        pageSize: 2,
        sleep: async () => {},
        resolveSecret,
      });
      expect(consDeltaRun).toMatchObject({
        status: 'completed',
        pagesProcessed: 3,
        recordsAccepted: 3,
        committedCheckpoint: `${FIXTURE_CONSUMPTION_DELTA_STREAM}:cursor:end`,
      });

      // Verify fractional usage precision persisted intact
      const consObs = await marketplaceTables(db, tenant)
        .observations()
        .where({ connection_id: consConn.connection_id, measure: 'metered_storage' })
        .orderBy('quantity_value', 'asc');
      expect(consObs.map((o) => o.quantity_value)).toEqual(['42.125500', '123.456789']);
    } finally {
      if (prevEdition === undefined) delete process.env.EDITION;
      else process.env.EDITION = prevEdition;
    }
  });

  it('recovers cleanly after a simulated process crash between pages with zero duplicate observations (T002, F006)', async () => {
    const tenant = await createTenant(db, `S2 Crash MSP ${randomUUID().slice(0, 6)}`);
    const registry = createMarketplaceProviderRegistry();
    const procProvider = createProcurementFixtureProvider();
    registry.register(procProvider);
    const resolveSecret = makeMemorySecretResolver({ 'ref-crash': 'crash-secret-val' });

    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: procProvider.providerKey,
      contractVersion: procProvider.contractVersion,
      displayName: 'Crash Recovery Conn',
      credentialSecretRefs: { distributor_api_key: 'ref-crash' },
    });
    const source = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-crash',
      providerNamespace: 'dist.crash',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });

    const t0 = new Date('2026-12-18T10:00:00.000Z');
    let crashedRunId = '';

    // Worker 1 commits page 1 (2 records), stages page 2, then suffers abrupt process loss (SIGKILL).
    await expect(
      runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: source.source_id,
        registry,
        workerId: 'worker-crashed',
        pageSize: 2,
        leaseTtlMs: 30_000,
        now: () => t0,
        sleep: async () => {},
        resolveSecret,
        hooks: {
          afterPageStaged: ({ runId, pageSequence }) => {
            if (pageSequence === 2) {
              crashedRunId = runId;
              throw new MarketplaceSimulatedProcessLossError('SIGKILL after staging page 2');
            }
          },
        },
      })
    ).rejects.toBeInstanceOf(MarketplaceSimulatedProcessLossError);

    // Assert exact intermediate crash state in PostgreSQL.
    const checkpointAfterCrash = await getMarketplaceStreamCheckpoint(
      db,
      tenant,
      conn.connection_id,
      source.source_id
    );
    expect(checkpointAfterCrash?.checkpoint).toBe(`${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`);
    expect(String(checkpointAfterCrash?.checkpoint_version)).toBe('1');
    expect(checkpointAfterCrash?.active_run_id).toBe(crashedRunId);

    const crashedRunRow = await getMarketplaceIngestionRun(
      db,
      tenant,
      conn.connection_id,
      crashedRunId
    );
    expect(crashedRunRow?.status).toBe('running');
    expect(crashedRunRow?.pages_processed).toBe(1);
    expect(crashedRunRow?.records_accepted).toBe(2);

    const crashedStagedPages = await listMarketplaceStagedPages(
      db,
      tenant,
      conn.connection_id,
      crashedRunId
    );
    expect(crashedStagedPages.map((p) => p.status)).toEqual(['committed', 'staged']);

    const obsAfterCrash = await marketplaceTables(db, tenant)
      .observations()
      .where({ connection_id: conn.connection_id, source_id: source.source_id });
    expect(obsAfterCrash).toHaveLength(2);

    // Worker 2 starts after the abandoned lease expires, marks run 1 interrupted, aborts
    // uncommitted page 2, and resumes from page 1's committed checkpoint.
    const tRecovery = new Date(t0.getTime() + 60_000);
    const resumedRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: source.source_id,
      registry,
      workerId: 'worker-recovery',
      pageSize: 2,
      leaseTtlMs: 30_000,
      now: () => tRecovery,
      sleep: async () => {},
      resolveSecret,
    });

    expect(resumedRun).toMatchObject({
      status: 'completed',
      startingCheckpoint: `${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`,
      startingCheckpointVersion: '1',
      committedCheckpoint: null,
      committedCheckpointVersion: '2',
      pagesProcessed: 1,
      recordsAccepted: 2,
      recordsDeduplicated: 0,
      supersededRunIds: [crashedRunId],
    });

    // Run 1 is now interrupted and its uncommitted page 2 is aborted.
    const interruptedRunRow = await getMarketplaceIngestionRun(
      db,
      tenant,
      conn.connection_id,
      crashedRunId
    );
    expect(interruptedRunRow?.status).toBe('interrupted');
    expect(interruptedRunRow?.superseded_by_run_id).toBe(resumedRun.runId);

    const postRecoveryStagedPages = await listMarketplaceStagedPages(
      db,
      tenant,
      conn.connection_id,
      crashedRunId
    );
    expect(postRecoveryStagedPages.map((p) => p.status)).toEqual(['committed', 'aborted']);
    expect(postRecoveryStagedPages[1].abort_reason).toBe('superseded_after_process_loss');

    // Exact 4 observations exist in DB with zero duplicates.
    const allObs = await marketplaceTables(db, tenant)
      .observations()
      .where({ connection_id: conn.connection_id, source_id: source.source_id });
    expect(allObs).toHaveLength(4);

    const finalCheckpoint = await getMarketplaceStreamCheckpoint(
      db,
      tenant,
      conn.connection_id,
      source.source_id
    );
    expect(finalCheckpoint?.checkpoint).toBeNull();
    expect(String(finalCheckpoint?.checkpoint_version)).toBe('2');
    expect(finalCheckpoint?.active_run_id).toBeNull();
  });

  it('handles retryable recovery, exhausted retries, invalid_credentials with zero secret leakage, unsupported_measure, and persisted row_rejections (T002, F006)', async () => {
    const tenant = await createTenant(db, `S2 Faults MSP ${randomUUID().slice(0, 6)}`);
    const SECRET_SENTINEL = 'SUPER_SECRET_DISTRIBUTOR_TOKEN_987654321';
    const resolveSecret = makeMemorySecretResolver({ 'ref-secret': SECRET_SENTINEL });

    // (a) Transient retryable recovery (2 failures -> succeeds on 3rd attempt)
    const retryReg = createMarketplaceProviderRegistry();
    retryReg.register(
      createProcurementFixtureProvider({
        faults: {
          transientFailuresByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: { remaining: 2, retryAfterMs: 0, causeCode: '503' },
          },
        },
      })
    );
    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Faults Conn',
      credentialSecretRefs: { distributor_api_key: 'ref-secret' },
    });
    const retrySrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-retry-ok',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const retryOk = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: retrySrc.source_id,
      registry: retryReg,
      pageSize: 2,
      maxRetries: 3,
      retryBaseDelayMs: 0,
      sleep: async () => {},
      resolveSecret,
    });
    expect(retryOk.status).toBe('completed');
    expect(retryOk.attemptCount).toBe(4); // 2 failed + 1 ok on page 1 + 1 ok on page 2
    expect(retryOk.recordsAccepted).toBe(4);

    // (b) Exhausted retryable on page 2 leaves checkpoint at page 1, then subsequent run resumes
    const exhaustedFault = { remaining: 2, retryAfterMs: 0, causeCode: '429' };
    const exhaustedReg = createMarketplaceProviderRegistry();
    exhaustedReg.register(
      createProcurementFixtureProvider({
        faults: {
          transientFailuresByCheckpoint: {
            [`${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`]: exhaustedFault,
          },
        },
      })
    );
    const exhaustedSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-retry-exhaust',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const exhaustedRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: exhaustedSrc.source_id,
      registry: exhaustedReg,
      pageSize: 2,
      maxRetries: 1, // 2 total attempts on page 2 -> both fail!
      retryBaseDelayMs: 0,
      sleep: async () => {},
      resolveSecret,
    });
    expect(exhaustedRun).toMatchObject({
      status: 'failed_retryable',
      failureCode: 'retryable',
      pagesProcessed: 1,
      recordsAccepted: 2,
      committedCheckpoint: `${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`,
      committedCheckpointVersion: '1',
    });
    // Subsequent run resumes from page 1 checkpoint and finishes page 2!
    const afterExhaustRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: exhaustedSrc.source_id,
      registry: exhaustedReg,
      pageSize: 2,
      maxRetries: 1,
      retryBaseDelayMs: 0,
      sleep: async () => {},
      resolveSecret,
    });
    expect(afterExhaustRun).toMatchObject({
      status: 'completed',
      startingCheckpoint: `${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`,
      pagesProcessed: 1,
      recordsAccepted: 2,
      committedCheckpoint: null,
      committedCheckpointVersion: '2',
    });

    // (c) invalid_credentials: missing ref, undeclared ref, and reader 401 leaking secret
    const missingRefConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Missing Ref Conn',
      credentialSecretRefs: {},
    });
    const missingRefSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: missingRefConn.connection_id,
      accountScope: 'acct-missing-ref',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const missingRefRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: missingRefConn.connection_id,
      sourceId: missingRefSrc.source_id,
      registry: retryReg,
      resolveSecret,
    });
    expect(missingRefRun).toMatchObject({
      status: 'failed_auth',
      failureCode: 'invalid_credentials',
      pagesProcessed: 0,
    });

    const undeclaredRefConn = await insertMarketplaceConnection(db, tenant, {
      providerKey: 'fixture-procurement',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Undeclared Ref Conn',
      credentialSecretRefs: {
        distributor_api_key: 'ref-secret',
        sneaky_extra_slot: 'ref-secret',
      },
    });
    const undeclaredRefSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: undeclaredRefConn.connection_id,
      accountScope: 'acct-undeclared-ref',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const undeclaredRefRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: undeclaredRefConn.connection_id,
      sourceId: undeclaredRefSrc.source_id,
      registry: retryReg,
      resolveSecret,
    });
    expect(undeclaredRefRun).toMatchObject({
      status: 'failed_auth',
      failureCode: 'invalid_credentials',
      pagesProcessed: 0,
    });

    const authLeakReg = createMarketplaceProviderRegistry();
    authLeakReg.register(
      createProcurementFixtureProvider({
        faults: {
          errorsByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: {
              code: 'invalid_credentials',
              message: `Upstream 401 rejected token ${SECRET_SENTINEL}`,
              credentialKey: 'distributor_api_key',
            },
          },
        },
      })
    );
    const authLeakSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-auth-leak',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const authLeakRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: authLeakSrc.source_id,
      registry: authLeakReg,
      resolveSecret,
    });
    expect(authLeakRun).toMatchObject({
      status: 'failed_auth',
      failureCode: 'invalid_credentials',
      attemptCount: 1,
    });
    expect(authLeakRun.failureMessage).toContain('[REDACTED]');
    expect(authLeakRun.failureMessage).not.toContain(SECRET_SENTINEL);

    // (d) unsupported_measure -> failed_validation, checkpoint untouched
    const badMeasureReg = createMarketplaceProviderRegistry();
    badMeasureReg.register(
      createProcurementFixtureProvider({
        faults: {
          errorsByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: {
              code: 'unsupported_measure',
              message: 'Unsupported measure gpu_seconds',
              measure: 'gpu_seconds',
              streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
            },
          },
        },
      })
    );
    const badMeasureSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-bad-measure',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const badMeasureRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: badMeasureSrc.source_id,
      registry: badMeasureReg,
      resolveSecret,
    });
    expect(badMeasureRun).toMatchObject({
      status: 'failed_validation',
      failureCode: 'unsupported_measure',
      pagesProcessed: 0,
    });

    // (e) row_rejection (both reader-supplied and runner-detected) persisted alongside committed sibling rows
    const rowRejReg = createMarketplaceProviderRegistry();
    rowRejReg.register(
      createProcurementFixtureProvider({
        faults: {
          rowRejectionsByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: [
              {
                code: 'row_rejection',
                sourceEvidenceRef: 'reader-bad-row:1',
                externalId: 'offer-bad-1',
                entityFamily: 'offer',
                reason: `Reader rejected malformed line containing ${SECRET_SENTINEL}`,
                field: 'unitAmount',
              },
            ],
          },
          extraRecordsByCheckpoint: {
            [FIXTURE_INITIAL_CHECKPOINT_KEY]: [
              {
                entityFamily: 'subscription_term',
                subject: {
                  accountScope: 'acct-row-rej',
                  providerNamespace: 'dist.faults',
                  entityFamily: 'subscription_term',
                  externalId: 'sub-negative-seats',
                },
                measure: 'purchased_seats',
                unit: 'seat',
                quantityValue: '-5',
                currencyCode: null,
                effective: {
                  effectiveAt: '2026-11-27T00:00:00.000Z',
                  effectiveDateBasis: 'source_effective',
                },
                observedAt: '2026-12-18T08:00:00.000Z',
                sourceEvidenceRef: 'runner-bad-row:2',
                sourceRevision: 'rev-bad',
                contentFingerprint: 'fp-bad',
                valueStatus: 'present',
              },
            ],
          },
        },
      })
    );
    const rowRejSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-row-rej',
      providerNamespace: 'dist.faults',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const rowRejRun = await runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: rowRejSrc.source_id,
      registry: rowRejReg,
      pageSize: 3, // 2 valid base records + 1 invalid extra record on page 1
      resolveSecret,
    });
    expect(rowRejRun).toMatchObject({
      status: 'completed',
      recordsAccepted: 4, // All 4 valid fixture rows committed across pages
      recordsRejected: 2, // 1 reader-supplied + 1 runner-rejected invalid sibling
    });
    const persistedRejections = await listMarketplaceRowRejections(
      db,
      tenant,
      conn.connection_id,
      rowRejRun.runId
    );
    expect(persistedRejections).toHaveLength(2);
    expect(persistedRejections.map((r) => r.source_evidence_ref)).toEqual([
      'reader-bad-row:1',
      'runner-bad-row:2',
    ]);
    expect(persistedRejections[0].reason).not.toContain(SECRET_SENTINEL);

    // Verify ZERO occurrences of SECRET_SENTINEL across ALL 8 marketplace tables for this tenant.
    const tables = marketplaceTables(db, tenant);
    const allTenantData = await Promise.all([
      tables.connections().select('*'),
      tables.sources().select('*'),
      tables.externalIdentities().select('*'),
      tables.observations().select('*'),
      tables.streamCheckpoints().select('*'),
      tables.ingestionRuns().select('*'),
      tables.stagedPages().select('*'),
      tables.rowRejections().select('*'),
    ]);
    expect(JSON.stringify(allTenantData)).not.toContain(SECRET_SENTINEL);
  });

  it('serializes competing workers and guarantees exactly one CAS stream advance with zero duplicates (T002, F006)', async () => {
    const tenant = await createTenant(db, `S2 Race MSP ${randomUUID().slice(0, 6)}`);
    const registry = createMarketplaceProviderRegistry();
    const procProvider = createProcurementFixtureProvider();
    registry.register(procProvider);
    const resolveSecret = makeMemorySecretResolver({ 'ref-race': 'race-secret-val' });

    const conn = await insertMarketplaceConnection(db, tenant, {
      providerKey: procProvider.providerKey,
      contractVersion: procProvider.contractVersion,
      displayName: 'Race Test Conn',
      credentialSecretRefs: { distributor_api_key: 'ref-race' },
    });

    // (a) Simultaneous startup race: both start at identical timestamp -> 1 wins lease, 1 gets failed_conflict
    const leaseRaceSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-lease-race',
      providerNamespace: 'dist.race',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });
    const tLease = new Date('2026-12-18T11:00:00.000Z');
    const [leaseRes1, leaseRes2] = await Promise.all([
      runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: leaseRaceSrc.source_id,
        registry,
        workerId: 'lease-worker-1',
        pageSize: 2,
        now: () => tLease,
        sleep: async () => {},
        resolveSecret,
      }),
      runMarketplaceReader({
        conn: db,
        tenant,
        connectionId: conn.connection_id,
        sourceId: leaseRaceSrc.source_id,
        registry,
        workerId: 'lease-worker-2',
        pageSize: 2,
        now: () => tLease,
        sleep: async () => {},
        resolveSecret,
      }),
    ]);

    const leaseStatuses = [leaseRes1.status, leaseRes2.status].sort();
    expect(leaseStatuses).toEqual(['completed', 'failed_conflict']);
    const leaseWinner = leaseRes1.status === 'completed' ? leaseRes1 : leaseRes2;
    const leaseLoser = leaseRes1.status === 'failed_conflict' ? leaseRes1 : leaseRes2;
    expect(leaseWinner.recordsAccepted).toBe(4);
    expect(leaseLoser.failureCode).toBe('stream_lease_conflict');

    // (b) True commit-time CAS race: Worker 1 pauses right before committing page 1 at version 0,
    // lease expires, Worker 2 takes over at version 0 and reaches the exact same beforePageCommit
    // barrier, then both race their page-commit transactions simultaneously against PostgreSQL.
    const casRaceSrc = await insertMarketplaceSource(db, tenant, {
      connectionId: conn.connection_id,
      accountScope: 'acct-cas-race',
      providerNamespace: 'dist.race',
      readerKind: 'procurement',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
    });

    const tStart = new Date('2026-12-18T12:00:00.000Z');
    const tTakeover = new Date(tStart.getTime() + 5_000);
    let worker1StagedResolve!: () => void;
    const worker1Staged = new Promise<void>((resolve) => {
      worker1StagedResolve = resolve;
    });
    const commitBarrier = createBarrier(2);

    const worker1Promise = runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: casRaceSrc.source_id,
      registry,
      workerId: 'cas-zombie-worker-1',
      pageSize: 4,
      leaseTtlMs: 1_000,
      now: () => tStart,
      sleep: async () => {},
      resolveSecret,
      hooks: {
        afterPageStaged: () => {
          worker1StagedResolve();
        },
        beforePageCommit: async () => {
          await commitBarrier();
        },
      },
    });

    // Wait until Worker 1 has acquired lease, fetched page 1, and staged page 1 at version 0.
    await worker1Staged;

    // Now launch Worker 2 after Worker 1's lease TTL has expired; both synchronize at commitBarrier!
    const worker2Promise = runMarketplaceReader({
      conn: db,
      tenant,
      connectionId: conn.connection_id,
      sourceId: casRaceSrc.source_id,
      registry,
      workerId: 'cas-takeover-worker-2',
      pageSize: 4,
      leaseTtlMs: 30_000,
      now: () => tTakeover,
      sleep: async () => {},
      resolveSecret,
      hooks: {
        beforePageCommit: async () => {
          await commitBarrier();
        },
      },
    });

    const [casRes1, casRes2] = await Promise.all([worker1Promise, worker2Promise]);

    // Exactly one committed stream advance (version 0 -> 1); loser rolled back cleanly with checkpoint_conflict.
    expect(casRes1).toMatchObject({
      status: 'failed_conflict',
      failureCode: 'checkpoint_conflict',
      pagesProcessed: 0,
      recordsAccepted: 0,
    });
    expect(casRes2).toMatchObject({
      status: 'completed',
      pagesProcessed: 1,
      recordsAccepted: 4,
      recordsDeduplicated: 0,
      committedCheckpointVersion: '1',
      supersededRunIds: [casRes1.runId],
    });

    const casCheckpoint = await getMarketplaceStreamCheckpoint(
      db,
      tenant,
      conn.connection_id,
      casRaceSrc.source_id
    );
    expect(String(casCheckpoint?.checkpoint_version)).toBe('1');
    expect(casCheckpoint?.last_run_id).toBe(casRes2.runId);
    expect(casCheckpoint?.active_run_id).toBeNull();

    const casObs = await marketplaceTables(db, tenant)
      .observations()
      .where({ connection_id: conn.connection_id, source_id: casRaceSrc.source_id });
    expect(casObs).toHaveLength(4);

    const loserStaged = await listMarketplaceStagedPages(
      db,
      tenant,
      conn.connection_id,
      casRes1.runId
    );
    expect(loserStaged).toHaveLength(1);
    expect(loserStaged[0].status).toBe('aborted');
    expect(loserStaged[0].abort_reason).toBe('checkpoint_cas_conflict');

    const runHistory = await listMarketplaceIngestionRuns(
      db,
      tenant,
      conn.connection_id,
      casRaceSrc.source_id
    );
    expect(runHistory).toHaveLength(2);
    expect(runHistory.map((r) => r.status).sort()).toEqual(['completed', 'failed_conflict']);
  });

  it('passes the reusable conformance suite for procurement-only, consumption-only, and combined fixture providers (F009)', async () => {
    const tenantA = await createTenant(db, `S2 Conf Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `S2 Conf Tenant B ${randomUUID().slice(0, 6)}`);

    const procReport = await runMarketplaceReaderConformance({
      conn: db,
      tenantA,
      tenantB,
      provider: createProcurementFixtureProvider(),
      pageSize: 2,
    });
    expect(procReport.passed).toBe(true);
    expect(procReport.readerKinds).toEqual(['procurement']);
    expect(procReport.checks).toHaveLength(6);
    expect(procReport.checks.every((c) => c.passed)).toBe(true);

    const consReport = await runMarketplaceReaderConformance({
      conn: db,
      tenantA,
      tenantB,
      provider: createConsumptionFixtureProvider(),
      pageSize: 2,
    });
    expect(consReport.passed).toBe(true);
    expect(consReport.readerKinds).toEqual(['consumption']);
    expect(consReport.checks).toHaveLength(6);
    expect(consReport.checks.every((c) => c.passed)).toBe(true);

    const combinedReport = await runMarketplaceReaderConformance({
      conn: db,
      tenantA,
      tenantB,
      provider: createCombinedFixtureProvider(),
      pageSize: 2,
    });
    expect(combinedReport.passed).toBe(true);
    expect(combinedReport.readerKinds).toEqual(['procurement', 'consumption']);
    expect(combinedReport.checks).toHaveLength(6);
    expect(combinedReport.checks.every((c) => c.passed)).toBe(true);

    // Default global registry must still be completely empty after all conformance runs.
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
  });
});
