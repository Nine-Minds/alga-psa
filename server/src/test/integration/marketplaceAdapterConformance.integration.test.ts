import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import knex, { type Knex } from 'knex';
import {
  createMarketplaceProviderRegistry,
  defaultMarketplaceProviderRegistry,
  insertMarketplaceConnection,
  insertMarketplaceSource,
  marketplaceTables,
  runMarketplaceCoverageTemporalConformance,
  runMarketplaceReader,
  runMarketplaceReaderConformance,
  type MarketplaceSecretResolver,
} from '@ee/lib/integrations/marketplace';
import {
  INDEPENDENT_COMBINED_PROVIDER_KEY,
  INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
  INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM,
  INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
  INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM,
  createIndependentCombinedProvider,
  createIndependentConsumptionProvider,
  createIndependentProcurementProvider,
} from '../../../../ee/docs/examples/marketplace-adapter/independentFixtureAdapter';
import type { ConformanceCliJsonReport } from '../../../../ee/scripts/marketplace-conformance';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * T019 — Independently implemented marketplace fixture adapter conformance
 * across procurement-only, consumption-only, combined, and complementary modes,
 * plus end-to-end runnable CLI validation (`npm run marketplace:conformance`)
 * against real migrated PostgreSQL (plan pl-1c2265e9, slice S19, feature F037).
 *
 * Run:
 *   REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
 *     npx vitest run --root server \
 *     src/test/integration/marketplaceAdapterConformance.integration.test.ts \
 *     --coverage.enabled=false
 */

const execFileAsync = promisify(execFile);

if (!process.env.CI && !process.env.TEST_DB_PORT) {
  process.env.TEST_DB_PORT = '5432';
}
wireLocalTestDbEnv();
const describeDb = await describeWithDb();

const repoRoot = path.resolve(__dirname, '../../../..');
const databaseName = `marketplace_s19_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

let mergedMigrationsDir: string;
let db: Knex;

function buildMergedCeEeMigrationsDir(): string {
  const tempDir = fs.mkdtempSync(path.join(repoRoot, 'server/.ee-marketplace-s19-migrations-'));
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
    pool: { min: 0, max: 2 },
  });
}

async function runConformanceCliSubprocess(
  cliArgs: readonly string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'npm',
      ['run', '-s', 'marketplace:conformance', '--', ...cliArgs],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          DB_HOST: process.env.DB_HOST || '127.0.0.1',
          DB_PORT: process.env.DB_PORT || '5432',
          DB_USER_ADMIN: process.env.DB_USER_ADMIN || 'postgres',
        },
        maxBuffer: 10 * 1024 * 1024,
      }
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

describeDb('Marketplace adapter conformance S19 (T019, real PostgreSQL)', () => {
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

  it('passes S2 and S3 conformance for the independent fixture adapter across procurement-only, consumption-only, and combined modes', async () => {
    const tenantA = await createTenant(db, `S19 Tenant A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `S19 Tenant B ${randomUUID().slice(0, 6)}`);

    const modes = [
      {
        label: 'procurement',
        provider: createIndependentProcurementProvider(),
        expectedKey: INDEPENDENT_PROCUREMENT_PROVIDER_KEY,
      },
      {
        label: 'consumption',
        provider: createIndependentConsumptionProvider(),
        expectedKey: INDEPENDENT_CONSUMPTION_PROVIDER_KEY,
      },
      {
        label: 'combined',
        provider: createIndependentCombinedProvider(),
        expectedKey: INDEPENDENT_COMBINED_PROVIDER_KEY,
      },
    ] as const;

    for (const mode of modes) {
      const s2Report = await runMarketplaceReaderConformance({
        conn: db,
        tenantA,
        tenantB,
        provider: mode.provider,
        pageSize: 2,
      });
      expect(s2Report.passed).toBe(true);
      expect(s2Report.providerKey).toBe(mode.expectedKey);
      expect(s2Report.checks).toHaveLength(6);
      expect(s2Report.checks.every((c) => c.passed)).toBe(true);

      const s3Report = await runMarketplaceCoverageTemporalConformance({
        conn: db,
        tenant: tenantA,
        provider: mode.provider,
        pageSize: 2,
      });
      expect(s3Report.passed).toBe(true);
      expect(s3Report.providerKey).toBe(mode.expectedKey);
      expect(s3Report.checks).toHaveLength(3);
      expect(s3Report.checks.every((c) => c.passed)).toBe(true);
    }

    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
  }, 60_000);

  it('supports complementary procurement + consumption providers in the same tenant with strict tenant isolation and zero secret leakage', async () => {
    const tenantPrimary = await createTenant(db, `S19 Comp Primary ${randomUUID().slice(0, 6)}`);
    const tenantOther = await createTenant(db, `S19 Comp Other ${randomUUID().slice(0, 6)}`);

    const procProvider = createIndependentProcurementProvider();
    const consProvider = createIndependentConsumptionProvider();
    const registry = createMarketplaceProviderRegistry();
    registry.register(procProvider);
    registry.register(consProvider);

    const secretSentinelProc = `SYNTH_PROC_SECRET_${randomUUID()}`;
    const secretSentinelCons = `SYNTH_CONS_SECRET_${randomUUID()}`;
    const resolveSecret: MarketplaceSecretResolver = async (_tenant, refs, key) => {
      if (refs[key] === 'ref-proc-token') return secretSentinelProc;
      if (refs[key] === 'ref-cons-secret') return secretSentinelCons;
      throw new Error(`Unexpected secret ref ${String(refs[key])}`);
    };

    const procConn = await insertMarketplaceConnection(db, tenantPrimary, {
      providerKey: procProvider.providerKey,
      contractVersion: procProvider.contractVersion,
      displayName: 'Complementary Procurement Source',
      credentialSecretRefs: { supplier_api_token: 'ref-proc-token' },
    });
    const consConn = await insertMarketplaceConnection(db, tenantPrimary, {
      providerKey: consProvider.providerKey,
      contractVersion: consProvider.contractVersion,
      displayName: 'Complementary Consumption Source',
      credentialSecretRefs: { directory_client_secret: 'ref-cons-secret' },
    });

    const procSource = await insertMarketplaceSource(db, tenantPrimary, {
      connectionId: procConn.connection_id,
      accountScope: 'shared-account-01',
      providerNamespace: 'dist.example',
      readerKind: 'procurement',
      streamKey: INDEPENDENT_PROCUREMENT_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });
    const consSource = await insertMarketplaceSource(db, tenantPrimary, {
      connectionId: consConn.connection_id,
      accountScope: 'shared-account-01',
      providerNamespace: 'dir.example',
      readerKind: 'consumption',
      streamKey: INDEPENDENT_CONSUMPTION_SNAPSHOT_STREAM,
      feedMode: 'snapshot',
      removalSemantics: 'complete_snapshot_absence',
    });

    const procRun = await runMarketplaceReader({
      conn: db,
      tenant: tenantPrimary,
      connectionId: procConn.connection_id,
      sourceId: procSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });
    const consRun = await runMarketplaceReader({
      conn: db,
      tenant: tenantPrimary,
      connectionId: consConn.connection_id,
      sourceId: consSource.source_id,
      registry,
      pageSize: 2,
      sleep: async () => {},
      resolveSecret,
    });

    expect(procRun.status).toBe('completed');
    expect(procRun.recordsAccepted).toBe(3);
    expect(consRun.status).toBe('completed');
    expect(consRun.recordsAccepted).toBe(4);

    // Both feeds persisted independently in tenantPrimary while tenantOther sees 0 rows.
    const primaryObs = await marketplaceTables(db, tenantPrimary).observations().select('*');
    const otherObs = await marketplaceTables(db, tenantOther).observations().select('*');
    expect(primaryObs).toHaveLength(7);
    expect(otherObs).toHaveLength(0);

    const families = new Set(primaryObs.map((row) => row.entity_family));
    expect(families).toEqual(new Set(['offer', 'subscription_term', 'pool', 'assignment']));

    // Zero secret leakage across all marketplace tables.
    const dump = JSON.stringify(
      await Promise.all([
        marketplaceTables(db, tenantPrimary).connections().select('*'),
        marketplaceTables(db, tenantPrimary).ingestionRuns().select('*'),
        marketplaceTables(db, tenantPrimary).observations().select('*'),
        marketplaceTables(db, tenantPrimary).rowRejections().select('*'),
      ])
    );
    expect(dump).not.toContain(secretSentinelProc);
    expect(dump).not.toContain(secretSentinelCons);
  });

  it('executes `npm run marketplace:conformance` end-to-end across procurement, consumption, and combined modes and returns exit 0 with clean teardown', async () => {
    const helpRes = await runConformanceCliSubprocess(['--help']);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('Alga PSA Marketplace Adapter Conformance Runner');

    const res = await runConformanceCliSubprocess([
      '--adapter',
      'ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts',
      '--mode',
      'all',
      '--json',
    ]);
    expect(res.exitCode, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(0);

    const parsed = JSON.parse(res.stdout) as ConformanceCliJsonReport;
    expect(parsed.passed).toBe(true);
    expect(parsed.defaultRegistryClean).toBe(true);
    expect(parsed.targets.map((t) => t.mode)).toEqual([
      'procurement',
      'consumption',
      'combined',
    ]);
    for (const target of parsed.targets) {
      expect(target.passed).toBe(true);
      expect(target.readerChecks).toHaveLength(6);
      expect(target.coverageTemporalChecks).toHaveLength(3);
    }

    // Confirm no stray conformance temp migration dirs or ephemeral DBs remain.
    const strayDirs = fs
      .readdirSync(path.join(repoRoot, 'server'))
      .filter((name) => name.startsWith('.ee-marketplace-conformance-migrations-'));
    expect(strayDirs).toEqual([]);

    const admin = await createAdminKnex('postgres');
    try {
      const remaining = await admin.raw<{ rows: Array<{ datname: string }> }>(
        "SELECT datname FROM pg_database WHERE datname LIKE 'marketplace_conformance_%'"
      );
      expect(remaining.rows).toEqual([]);
    } finally {
      await admin.destroy();
    }
  }, 180_000);

  it('exits non-zero for a broken/non-conformant adapter and cleans up ephemeral resources', async () => {
    const tempAdapterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alga-broken-adapter-'));
    const brokenAdapterPath = path.join(tempAdapterDir, 'brokenAdapter.ts');
    fs.writeFileSync(
      brokenAdapterPath,
      [
        "import { MARKETPLACE_PROVIDER_CONTRACT_VERSION } from '@ee/lib/integrations/marketplace';",
        'export default {',
        "  providerKey: 'broken-conformance-adapter',",
        '  contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,',
        "  displayName: 'Broken Conformance Adapter',",
        "  readerKinds: ['procurement'],",
        "  feedModes: ['snapshot'],",
        "  removalSemantics: ['complete_snapshot_absence'],",
        '  measures: [{',
        "    measure: 'committed_seats',",
        "    displayName: 'Committed Seats',",
        "    entityFamilies: ['subscription_term'],",
        "    valueType: 'integer_seat',",
        "    supportedUnits: ['seat'],",
        "    currencyRequirement: 'none',",
        '  }],',
        '  streams: [{',
        "    streamKey: 'broken-stream',",
        "    readerKind: 'procurement',",
        "    displayName: 'Broken Stream',",
        "    entityFamilies: ['subscription_term'],",
        "    feedModes: ['snapshot'],",
        "    removalSemantics: 'complete_snapshot_absence',",
        "    measures: ['committed_seats'],",
        '  }],',
        '  credentialRequirements: [],',
        '  readers: {',
        '    procurement: {',
        "      kind: 'procurement',",
        '      async readPage(req) {',
        '        // Intentionally violates contract by returning 0 records and mismatched scope.',
        '        return {',
        '          records: [],',
        '          nextCheckpoint: null,',
        '          coverage: {',
        "            accountScope: 'wrong-scope',",
        '            providerNamespace: req.providerNamespace,',
        '            streamKey: req.streamKey,',
        '            authoritative: false,',
        '          },',
        "          mode: 'snapshot',",
        "          completeness: 'partial',",
        '          rowRejections: [],',
        '        };',
        '      },',
        '    },',
        '  },',
        '};',
      ].join('\n'),
      'utf8'
    );

    try {
      const res = await runConformanceCliSubprocess([
        '--adapter',
        brokenAdapterPath,
        '--mode',
        'procurement',
        '--json',
      ]);
      expect(res.exitCode).toBe(1);

      const parsed = JSON.parse(res.stdout) as ConformanceCliJsonReport;
      expect(parsed.passed).toBe(false);
      expect(parsed.targets).toHaveLength(1);
      expect(parsed.targets[0].passed).toBe(false);
      expect(
        parsed.targets[0].readerChecks.some((c) => !c.passed) ||
          parsed.targets[0].coverageTemporalChecks.some((c) => !c.passed)
      ).toBe(true);

      // Confirm cleanup ran even on failure.
      const strayDirs = fs
        .readdirSync(path.join(repoRoot, 'server'))
        .filter((name) => name.startsWith('.ee-marketplace-conformance-migrations-'));
      expect(strayDirs).toEqual([]);
    } finally {
      fs.rmSync(tempAdapterDir, { recursive: true, force: true });
    }
  }, 180_000);
});
