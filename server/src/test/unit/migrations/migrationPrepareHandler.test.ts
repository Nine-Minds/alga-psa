/**
 * The `migration_prepare` state machine (F014–F025).
 *
 * The thread itself is exercised for real elsewhere
 * (`conversionWorkerThread.test.ts`); what matters here is everything around
 * it: which states a job may be claimed from, what is written when a package is
 * refused or a conversion fails, that the validated package is handed to
 * staging with its digest, and that the temporary directory is gone either way.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  updates: [] as Array<{ where: Record<string, unknown>; whereIn?: [string, string[]]; update: Record<string, unknown> }>,
  reports: [] as Record<string, unknown>[],
  scheduled: [] as Array<[string, Record<string, unknown>]>,
  deferred: [] as Array<[string, Record<string, unknown>, Date]>,
  runConversionTask: vi.fn(),
  stage: vi.fn(),
  review: vi.fn(),
  uploadStream: vi.fn(async (..._args: unknown[]) => ({ file_id: 'package-file-1' })),
  workDirectories: [] as string[],
}));

vi.mock('@alga-psa/jobs/lib/migrations/MigrationStager', () => ({ MigrationStager: class {
  stage = hoisted.stage;
} }));

// A whole-tenant import against a real database is `tenantImport.db.test.ts`.
vi.mock('@alga-psa/jobs/lib/migrations/tenantImportReview', () => ({
  loadReview: vi.fn(), reviewTenantImport: hoisted.review,
  saveReport: vi.fn(async (_knex: unknown, _tenant: string, _job: string, report_type: string, summary: unknown) => { hoisted.reports.push({ report_type, summary }); }),
}));
vi.mock('@alga-psa/jobs/lib/migrations/tenantImportAdmission', () => ({ beginTenantImport: vi.fn() }));
vi.mock('@alga-psa/jobs/lib/migrations/transferTicketReferences', () => ({ configureTicketReferences: vi.fn() }));
vi.mock('@alga-psa/jobs/lib/migrations/apply/MigrationPlanner', () => ({ MigrationPlanner: class {} }));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { fn: { now: () => 'now()' } } })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: () => ({
    table: (name: string) => {
      const state: { where: Record<string, unknown>; whereIn?: [string, string[]]; raws: Array<[string, unknown[]]> } = { where: {}, raws: [] };
      const builder: Record<string, unknown> = {
        where: (criteria: Record<string, unknown>) => { state.where = { ...state.where, ...criteria }; return builder; },
        whereIn: (column: string, values: string[]) => { state.whereIn = [column, values]; return builder; },
        whereRaw: (sql: string, bindings: unknown[] = []) => { state.raws.push([sql, bindings]); return builder; },
        first: async () => (name === 'migration_jobs' ? hoisted.job : undefined),
        update: async (update: Record<string, unknown>) => {
          if (name !== 'migration_jobs') return 1;
          // The claim only succeeds from a claimable state, exactly as the
          // conditional UPDATE in Postgres does.
          if (state.whereIn && !state.whereIn[1].includes(String(hoisted.job.state))) return 0;
          if (state.where.state && state.where.state !== hoisted.job.state) return 0;
          // ... and only when the liveness clause holds: a `converting` job
          // stamped inside the stale window belongs to a live attempt.
          for (const [sql, bindings] of state.raws) {
            if (!sql.includes("state NOT IN")) continue;
            const stamp = hoisted.job.updated_at;
            const live = ['converting', 'inspecting'].includes(String(hoisted.job.state))
              && !(stamp instanceof Date && stamp.getTime() <= (bindings[0] as Date).getTime());
            if (live) return 0;
          }
          hoisted.updates.push({ where: state.where, whereIn: state.whereIn, update });
          Object.assign(hoisted.job, update);
          return 1;
        },
        delete: async () => 1,
        insert: async (row: Record<string, unknown>) => {
          if (name === 'migration_reports') hoisted.reports.push(row);
          return [row];
        },
      };
      return builder;
    },
  }),
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    getFileMetadata: vi.fn(async (fileId: string) => ({ original_name: NAME_BY_ID[fileId] ?? 'unknown.csv', file_size: 1024 })),
    uploadStream: hoisted.uploadStream,
  },
}));
vi.mock('@alga-psa/storage/config/storage', () => ({ validateSystemArtifact: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: vi.fn(async () => 'USD') }));
vi.mock('@alga-psa/jobs/runner', () => ({
  getJobRunner: vi.fn(async () => ({
    scheduleJob: vi.fn(async (name: string, data: Record<string, unknown>) => {
      hoisted.scheduled.push([name, data]);
      return { jobId: 'stage-job-1' };
    }),
    scheduleJobAt: vi.fn(async (name: string, data: Record<string, unknown>, runAt: Date) => {
      hoisted.deferred.push([name, data, runAt]);
      return { jobId: 'prepare-job-2' };
    }),
  })),
}));

vi.mock('@alga-psa/jobs/lib/migrations/migrationSourceFiles', () => ({
  downloadMigrationSources: vi.fn(async (files: Array<{ fileId: string; name: string }>, directory: string) => {
    hoisted.workDirectories.push(directory);
    return files.map((file) => ({ ...file, path: `${directory}/${file.name}`, size: 1024, sha256: `sha-${file.fileId}` }));
  }),
}));

vi.mock('@alga-psa/jobs/lib/migrations/conversionWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/jobs/lib/migrations/conversionWorker')>()),
  runConversionTask: hoisted.runConversionTask,
}));

const CONNECTWISE_IDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
];
const CONNECTWISE_NAMES = [
  'companies.csv', 'sites.csv', 'contacts.csv', 'service_tickets.csv', 'ticket_notes.csv', 'configurations.csv',
];
const NAME_BY_ID: Record<string, string> = Object.fromEntries(
  CONNECTWISE_IDS.map((id, index) => [id, CONNECTWISE_NAMES[index]]),
);

const VALID_VALIDATION = {
  valid: true,
  diagnostics: [],
  diagnosticCount: 0,
  manifest: { package_id: 'pkg-1', format_version: '2.0.0', producer_name: 'p', producer_version: '1', source_system: 'connectwise-psa', created_at: '2026-12-08T00:00:00Z' },
  rowCounts: { organizations: 2, tickets: 5 },
};

function connectWiseJob(state: string): Record<string, unknown> {
  return {
    migration_job_id: 'job-1',
    state,
    owner_user_id: 'user-1',
    source_file_id: null,
    source_file_name: 'ConnectWise-PSA',
    source_file_ids: JSON.stringify(CONNECTWISE_IDS),
    source_type: 'connectwise-psa-csv',
    source_account_key: 'default',
    entity_type: null,
  };
}

/** The thread's stand-in: writes the package the handler is about to stat. */
function conversionProducing(validation: unknown, notes?: { diagnostics: unknown[]; count: number }) {
  return vi.fn(async (task: { outputPath?: string }) => {
    if (task.outputPath) writeFileSync(task.outputPath, 'PKpackage');
    return {
      validation,
      ...(notes ? { conversionDiagnostics: notes.diagnostics, conversionDiagnosticCount: notes.count } : {}),
    };
  });
}

async function runPrepare(data?: Partial<Record<string, unknown>>): Promise<void> {
  const { handleMigrationPrepareJob } = await import('@alga-psa/jobs/handlers/migrationPrepareHandler');
  await handleMigrationPrepareJob('runner-job-1', {
    tenantId: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', ...data,
  } as never);
}

describe('migration_prepare', () => {
  beforeEach(() => {
    hoisted.updates.length = 0;
    hoisted.reports.length = 0;
    hoisted.scheduled.length = 0;
    hoisted.deferred.length = 0;
    hoisted.workDirectories.length = 0;
    hoisted.uploadStream.mockClear();
    hoisted.runConversionTask.mockReset();
    hoisted.stage.mockReset().mockResolvedValue({ rejected: false, stagedCounts: { organizations: 2, tickets: 5 } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('revalidates a narrowed upload and passes its exclusions to the worker', async () => {
    hoisted.job = {
      ...connectWiseJob('uploaded'), source_file_ids: JSON.stringify(CONNECTWISE_IDS.slice(0, -1)),
      pull_options: { excludeRecordTypes: ['assets'] },
    };
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    await runPrepare();
    expect(hoisted.runConversionTask.mock.calls[0][0]).toMatchObject({ kind: 'connector', excludeRecordTypes: ['assets'] });
    expect(hoisted.stage).toHaveBeenCalledOnce();
  });

  it('converts, stores and stages natively from the same local package', async () => {
    hoisted.job = connectWiseJob('uploaded');
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();

    // uploaded -> converting -> inspecting, and the connector ran over the six
    // allowlisted names in one temporary directory.
    expect(hoisted.updates.map((entry) => entry.update.state)).toEqual(['converting', 'inspecting']);
    const task = hoisted.runConversionTask.mock.calls[0][0];
    expect(task).toMatchObject({ kind: 'connector', connector: 'connectwise-psa-csv' });
    expect(hoisted.workDirectories[0]).toBe(dirname(task.outputPath));
    expect(hoisted.uploadStream).toHaveBeenCalledTimes(1);
    // The MIME is ours, stated in code, and the package is a system artifact
    // rather than a document.
    expect(hoisted.uploadStream.mock.calls[0][2]).toBe('ConnectWise-PSA.amp');
    expect(hoisted.uploadStream.mock.calls[0][3]).toMatchObject({
      origin: 'system-artifact', mime_type: 'application/vnd.alga.amp+zip', uploaded_by_id: 'user-1',
    });
    // The connector's identities are namespaced by the source account.
    expect(task.namespace).toContain('account:default');

    expect(hoisted.scheduled).toEqual([]);
    expect(hoisted.stage).toHaveBeenCalledWith('job-1', task.outputPath, expect.objectContaining({ valid: true, rowCounts: VALID_VALIDATION.rowCounts }), undefined);
    expect(String(hoisted.updates[1].update.package_sha256)).toHaveLength(64);
    expect(hoisted.updates[1].update.source_file_id).toBe('package-file-1');
    // FR14: nothing is left behind.
    expect(existsSync(hoisted.workDirectories[0])).toBe(false);
  });

  it('T018 records package_too_large when storage policy refuses the converted artifact', async () => {
    hoisted.job = connectWiseJob('uploaded');
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    const { validateSystemArtifact } = await import('@alga-psa/storage/config/storage');
    vi.mocked(validateSystemArtifact).mockRejectedValueOnce(new Error('Storage size limit exceeded'));
    await runPrepare();
    expect(hoisted.job).toMatchObject({ state: 'failed', failure_code: 'package_too_large' });
    expect(hoisted.uploadStream).not.toHaveBeenCalled();
    expect(hoisted.scheduled).toEqual([]);
  });

  it.each(['converting', 'inspecting'])('reclaims a stale %s preparation for native staging', async state => {
    hoisted.job = { ...connectWiseJob(state), updated_at: new Date(Date.now() - 6 * 60_000) };
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    await runPrepare();
    expect(hoisted.stage).toHaveBeenCalledTimes(1);
    expect(hoisted.scheduled).toEqual([]);
  });

  it('leaves a live inspecting attempt alone', async () => {
    hoisted.job = { ...connectWiseJob('inspecting'), updated_at: new Date() };
    await runPrepare();
    expect(hoisted.runConversionTask).not.toHaveBeenCalled();
    expect(hoisted.stage).not.toHaveBeenCalled();
  });

  it('persists the conversion notes of an accepted package, bounded, with their true count', async () => {
    hoisted.job = connectWiseJob('uploaded');
    const notes = Array.from({ length: 250 }, (_, index) => ({
      severity: 'warning', code: 'CSV_UNRESOLVED_REFERENCE', entityType: 'tickets',
      message: `tickets.csv row ${index}: company "ACME" was not found`, sourceRow: index,
      params: { feed: 'tickets.csv', column: 'company' },
    }));
    hoisted.runConversionTask.mockImplementation(
      conversionProducing(VALID_VALIDATION, { diagnostics: notes.slice(0, 200), count: 900 }),
    );

    await runPrepare();

    // The package is good and goes on to staging; the notes travel with the job
    // so the operator reads them before anything is applied.
    expect(hoisted.updates.at(-1)!.update.state).toBe('inspecting');
    expect(hoisted.stage).toHaveBeenCalledTimes(1);
    const report = hoisted.reports.find((row) => row.report_type === 'conversion');
    expect(report).toBeDefined();
    const summary = JSON.parse(String(report!.summary));
    expect(summary.diagnostics).toHaveLength(200);
    expect(summary.diagnostics[0]).toMatchObject({ code: 'CSV_UNRESOLVED_REFERENCE', sourceRow: 0 });
    expect(summary.diagnosticCount).toBe(900);
  });

  it('writes no conversion report when the converter had nothing to report', async () => {
    hoisted.job = connectWiseJob('uploaded');
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();

    expect(hoisted.reports.filter((row) => row.report_type === 'conversion')).toEqual([]);
  });

  it('does nothing for a job that already staged', async () => {
    hoisted.job = { ...connectWiseJob('needs_configuration'), source_file_id: 'package-file-1' };

    await runPrepare();

    expect(hoisted.updates).toEqual([]);
    expect(hoisted.runConversionTask).not.toHaveBeenCalled();
    expect(hoisted.scheduled).toEqual([]);
  });

  it('leaves a conversion that is still stamping its claim alone', async () => {
    // pg-boss re-queues a job that outlives its expiry, and a second CE replica
    // would otherwise convert the same sources beside the first. Two attempts
    // produce differently-stamped packages, so the first one's staging would
    // re-hash the second one's bytes and fail an import that converted fine.
    hoisted.job = connectWiseJob('converting');
    hoisted.job.updated_at = new Date();

    await runPrepare();

    expect(hoisted.updates).toEqual([]);
    expect(hoisted.runConversionTask).not.toHaveBeenCalled();
    expect(hoisted.scheduled).toEqual([]);
  });

  it('takes over a conversion whose host stopped stamping it', async () => {
    hoisted.job = connectWiseJob('converting');
    hoisted.job.updated_at = new Date(Date.now() - 30 * 60 * 1000);
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();

    expect(hoisted.updates[0].update).toMatchObject({ state: 'converting' });
    expect(hoisted.updates.at(-1)?.update.state).toBe('inspecting');
    expect(hoisted.stage).toHaveBeenCalledTimes(1);
  });

  it('restarts a crashed attempt from the stored source files', async () => {
    hoisted.job = connectWiseJob('failed');
    hoisted.job.failure_code = 'conversion_timeout';
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();

    expect(hoisted.updates[0].update).toMatchObject({ state: 'converting', failure_code: null, failure_diagnostics: null });
    expect(hoisted.updates.at(-1)?.update.state).toBe('inspecting');
    expect(hoisted.stage).toHaveBeenCalledTimes(1);
  });

  it('rejects a package the validator refuses, persisting its findings', async () => {
    hoisted.job = connectWiseJob('uploaded');
    const diagnostics = Array.from({ length: 250 }, (_, index) => ({
      code: 'AMP_LIMIT_EXCEEDED', message: `row ${index} exceeds a limit`, table: 'tickets',
    }));
    hoisted.runConversionTask.mockImplementation(conversionProducing({
      valid: false, diagnostics, diagnosticCount: 900, manifest: null, rowCounts: {},
    }));

    await runPrepare();

    const rejection = hoisted.updates.at(-1)!.update;
    expect(rejection.state).toBe('rejected');
    expect(rejection.failure_code).toBe('package_rejected');
    // Bounded (F022), and the count behind the bound is still visible.
    expect(JSON.parse(String(rejection.failure_diagnostics))).toHaveLength(200);
    expect(String(rejection.error)).toContain('+895 more');
    expect(hoisted.reports).toHaveLength(1);
    expect(hoisted.scheduled).toEqual([]);
    expect(existsSync(hoisted.workDirectories[0])).toBe(false);
  });

  it('rejects a package the connector itself refused, in the same state as a returned refusal', async () => {
    // A connector validates its own output and raises `AmpConnectorValidationError`
    // instead of returning an invalid validation, but the operator's outcome is
    // identical: the package does not conform and nothing was staged. An
    // over-limit ConnectWise export must not read as "Failed" while an
    // over-limit spreadsheet reads as "Rejected".
    hoisted.job = connectWiseJob('uploaded');
    const { ConversionWorkerError } = await import('@alga-psa/jobs/lib/migrations/conversionWorker');
    hoisted.runConversionTask.mockRejectedValue(new ConversionWorkerError(
      'package_rejected',
      'The produced package does not conform to AMP 2.0',
      [{ code: 'AMP_LIMIT_EXCEEDED', message: 'tickets exceeds rows-per-entity' } as never],
      640,
    ));

    await expect(runPrepare()).resolves.toBeUndefined();

    const refusal = hoisted.updates.at(-1)!.update;
    expect(refusal.state).toBe('rejected');
    expect(refusal.failure_code).toBe('package_rejected');
    expect(JSON.parse(String(refusal.failure_diagnostics))).toHaveLength(1);
    // The count behind the thread's bound survives the raise.
    expect(String(refusal.error)).toContain('+639 more');
    // The findings are readable on the job, and nothing was handed to staging.
    expect(hoisted.reports.filter((row) => row.report_type === 'inspection')).toHaveLength(1);
    expect(hoisted.scheduled).toEqual([]);
    expect(existsSync(hoisted.workDirectories[0])).toBe(false);
  });

  it('fails the job with the memory reason and does not ask for another attempt', async () => {
    hoisted.job = connectWiseJob('uploaded');
    const { ConversionWorkerError } = await import('@alga-psa/jobs/lib/migrations/conversionWorker');
    hoisted.runConversionTask.mockRejectedValue(
      new ConversionWorkerError('memory_limit', 'Conversion needed more than the 768 MB this job may use'),
    );

    // A terminal failure is recorded, not rethrown: converting it twice more
    // would exhaust the same ceiling twice more.
    await expect(runPrepare()).resolves.toBeUndefined();

    expect(hoisted.updates.at(-1)!.update).toMatchObject({ state: 'failed', failure_code: 'memory_limit' });
    expect(hoisted.scheduled).toEqual([]);
    expect(existsSync(hoisted.workDirectories[0])).toBe(false);
  });

  it('asks for another attempt when the sources could not be read', async () => {
    hoisted.job = connectWiseJob('uploaded');
    const { ConversionWorkerError } = await import('@alga-psa/jobs/lib/migrations/conversionWorker');
    hoisted.runConversionTask.mockRejectedValue(new ConversionWorkerError('source_missing', 'storage was unreachable'));

    await expect(runPrepare()).rejects.toThrow('storage was unreachable');
    expect(hoisted.updates.at(-1)!.update).toMatchObject({ state: 'failed', failure_code: 'source_missing' });
  });

  it('rejects a substituted workspace package without overwriting its admitted digest', async () => {
    const admitted = 'b'.repeat(64);
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: CONNECTWISE_IDS[0], source_file_name: 'export.amp', source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'amp', created_target: true, package_sha256: admitted,
      target_policies: { createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true },
    };
    const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
    vi.mocked(downloadMigrationSources).mockImplementationOnce(async (files, directory) => {
      hoisted.workDirectories.push(directory);
      const path = `${directory}/package.amp`;
      writeFileSync(path, 'PK\u0003\u0004package');
      return files.map(file => ({ ...file, path, size: 1024, sha256: 'a'.repeat(64) }));
    });
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    await runPrepare();
    expect(hoisted.job).toMatchObject({ state: 'failed', error: expect.stringContaining('original downloaded AMP package') });
    expect(hoisted.job.package_sha256).toBe(admitted);
    expect(hoisted.updates.some(row => row.update.package_sha256 !== undefined)).toBe(false);
    expect(hoisted.stage).not.toHaveBeenCalled();
  });

  it('validates an uploaded .amp package without converting it', async () => {
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: CONNECTWISE_IDS[0], source_file_name: 'export.amp',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'amp', source_account_key: null, entity_type: null,
    };
    // The .amp path reads the real file it downloaded, so write one.
    const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
    vi.mocked(downloadMigrationSources).mockImplementationOnce(async (files, directory) => {
      hoisted.workDirectories.push(directory);
      const path = `${directory}/package.amp`;
      writeFileSync(path, 'PKpackage');
      return files.map((file) => ({ ...file, path, size: 1024, sha256: 'a'.repeat(64) }));
    });
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();

    expect(hoisted.runConversionTask.mock.calls[0][0]).toMatchObject({ kind: 'validate' });
    // The operator's package is already the job's artifact: nothing is stored.
    expect(hoisted.uploadStream).not.toHaveBeenCalled();
    expect(hoisted.updates.at(-1)!.update).toMatchObject({
      state: 'inspecting', source_file_id: CONNECTWISE_IDS[0], package_sha256: 'a'.repeat(64),
    });
  });

  it.each([['ready', 'transfer_review'], ['not_fresh', 'transfer_review'], ['blocked', 'blocked']])('leaves a whole tenant whose review is %s to its admin, unstaged and never as a failure', async (state, jobState) => {
    hoisted.review.mockResolvedValue({ state, gaps: [], counts: {} });
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: CONNECTWISE_IDS[0], source_file_name: 'export.amp',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'amp', source_account_key: null, entity_type: null,
    };
    // The .amp path reads the real file it downloaded, so write one.
    const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
    vi.mocked(downloadMigrationSources).mockImplementationOnce(async (files, directory) => {
      hoisted.workDirectories.push(directory);
      const path = `${directory}/package.amp`;
      writeFileSync(path, 'PK\u0003\u0004package');
      return files.map((file) => ({ ...file, path, size: 1024, sha256: 'a'.repeat(64) }));
    });
    hoisted.runConversionTask.mockImplementation(conversionProducing({
      ...VALID_VALIDATION, manifest: { ...VALID_VALIDATION.manifest, source_system: 'alga-psa' },
      rowCounts: { ...VALID_VALIDATION.rowCounts, workspaces: 1 },
    }));
    await runPrepare();
    expect(hoisted.job).toMatchObject({ state: jobState, failure_code: null, entity_type: 'workspaces', package_sha256: 'a'.repeat(64) });
    expect(hoisted.reports).toContainEqual({ report_type: 'transfer_review', summary: expect.objectContaining({ state }) });
    expect(hoisted.stage).not.toHaveBeenCalled();
  });

  it('refuses an uploaded .amp package that carries no importable record', async () => {
    // Valid, and empty: it would stage nothing and apply nothing, so it is
    // refused here rather than landing in Configure with zero rows. The upload
    // route used to make this refusal before conversion became a job.
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: CONNECTWISE_IDS[0], source_file_name: 'export.amp',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'amp', source_account_key: null, entity_type: null,
    };
    const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
    vi.mocked(downloadMigrationSources).mockImplementationOnce(async (files, directory) => {
      hoisted.workDirectories.push(directory);
      const path = `${directory}/package.amp`;
      writeFileSync(path, 'PK\u0003\u0004package');
      return files.map((file) => ({ ...file, path, size: 1024, sha256: 'a'.repeat(64) }));
    });
    hoisted.runConversionTask.mockImplementation(
      conversionProducing({ ...VALID_VALIDATION, rowCounts: { package_diagnostics: 3 } }),
    );

    await expect(runPrepare()).resolves.toBeUndefined();

    expect(hoisted.updates.at(-1)!.update).toMatchObject({ state: 'failed', failure_code: 'no_importable_records' });
    expect(hoisted.scheduled).toEqual([]);
    expect(existsSync(hoisted.workDirectories[0])).toBe(false);
  });

  it('logs the spreadsheet exception and persists only a preparation failure code', async () => {
    hoisted.job = {
      ...connectWiseJob('uploaded'), source_type: 'generic', entity_type: 'contacts',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]), source_file_name: 'contacts.csv',
    };
    const raw = "ENOENT: no such file or directory, open '/tmp/amp-prepare-test/source.csv'";
    const { ConversionWorkerError } = await import('@alga-psa/jobs/lib/migrations/conversionWorker');
    hoisted.runConversionTask.mockRejectedValueOnce(new ConversionWorkerError('conversion_failed', raw, [
      { code: 'AMP_NOT_SQLITE', message: raw },
    ]));
    const { default: logger } = await import('@alga-psa/core/logger');

    await expect(runPrepare()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith('[migration_prepare] failed', expect.objectContaining({
      tenant: 'tenant-1', migrationJobId: 'job-1', failureCode: 'conversion_failed', error: raw,
    }));
    expect(hoisted.updates.at(-1)!.update).toMatchObject({
      state: 'failed', failure_code: 'conversion_failed', error: null, failure_diagnostics: null,
    });
    expect(JSON.stringify(hoisted.reports)).not.toContain('/tmp/amp-prepare-test');
  });

  it('persists five distinct localized reasons from a real all-skipped conversion', async () => {
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: null, source_file_name: 'comments.csv',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'generic', source_account_key: null, entity_type: 'ticket_comments',
      column_mapping: {
        Body: 'body', Ticket: 'ticket_package_record_id', Scheduled: 'scheduled_at',
        Published: 'published_at', Internal: 'is_internal',
      },
    };
    const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
    vi.mocked(downloadMigrationSources).mockImplementationOnce(async (files, directory) => {
      hoisted.workDirectories.push(directory);
      const path = `${directory}/source.csv`;
      // The later missing-field reason is beyond both diagnostic sample caps.
      const rows = Array.from({ length: 260 }, (_, index) => `Comment;;bad-${index};;`);
      const csv = [
        'Body;Ticket;Scheduled;Published;Internal', ...rows,
        ';;bad-late;;', 'Comment;;;bad-published;', 'Comment;;;;bad-flag',
        `${'x'.repeat(65_537)};;;;`,
      ].join('\n');
      writeFileSync(path, csv);
      return files.map((file) => ({ ...file, path, size: Buffer.byteLength(csv), sha256: 'a'.repeat(64) }));
    });
    const { runConversionTask } = await vi.importActual<typeof import('@alga-psa/jobs/lib/migrations/conversionWorker')>(
      '@alga-psa/jobs/lib/migrations/conversionWorker',
    );
    hoisted.runConversionTask.mockImplementation(runConversionTask);

    await expect(runPrepare()).resolves.toBeUndefined();

    expect(hoisted.updates.at(-1)!.update).toMatchObject({ state: 'failed', failure_code: 'no_importable_records', error: null });
    const report = hoisted.reports.find((entry) => entry.report_type === 'conversion');
    const persisted = JSON.parse(String(report?.summary));
    expect(persisted.diagnosticCount).toBe(5);
    expect(persisted.diagnostics.map(({ code, severity, params, sourceRow }: import('@alga-psa/jobs/lib/migrations/conversionWorker').ConversionNote) =>
      ({ code, severity, params, ...(sourceRow === undefined ? {} : { sourceRow }) }))).toEqual([
      { code: 'CSV_INVALID_TIMESTAMP', severity: 'warning', params: { column: 'Scheduled' } },
      { code: 'CSV_MISSING_REQUIRED', severity: 'warning', params: { columns: 'ticket_package_record_id' } },
      { code: 'CSV_MISSING_REQUIRED', severity: 'warning', params: { columns: 'body, ticket_package_record_id' } },
      { code: 'CSV_INVALID_TIMESTAMP', severity: 'warning', params: { column: 'Published' } },
      { code: 'CSV_INVALID_FLAG', severity: 'warning', params: { column: 'Internal' } },
    ]);
    const { translateConversionDiagnostic } = await import('@/components/settings/migrations/migrationConversionMessages');
    const { createInstance } = await import('i18next');
    for (const locale of ['en', 'de']) {
      const { default: settings } = locale === 'en' ? await import('../../../../public/locales/en/msp/settings.json')
        : await import('../../../../public/locales/de/msp/settings.json');
      const i18n = createInstance();
      await i18n.init({ lng: locale, resources: { [locale]: { translation: settings } } });
      const t = i18n.t.bind(i18n);
      const translated = persisted.diagnostics.map((note: Parameters<typeof translateConversionDiagnostic>[0]) =>
        translateConversionDiagnostic(note, t));
      const key = 'importExport.migration.conversion.';
      expect(translated).toEqual([
        t(key + 'invalidValue', { column: 'Scheduled' }),
        t(key + 'missingRequired', { columns: 'ticket_package_record_id' }),
        t(key + 'missingRequired', { columns: 'body, ticket_package_record_id' }),
        t(key + 'invalidValue', { column: 'Published' }),
        t(key + 'invalidValue', { column: 'Internal' }),
      ]);
      expect(new Set(translated).size).toBe(5);
    }
    expect(hoisted.uploadStream).not.toHaveBeenCalled();
    expect(hoisted.stage).not.toHaveBeenCalled();
  }, 30_000);

  it('hands the job back to the runner while this host is already converting', async () => {
    const {
      CONVERSION_DEFER_MS,
      tryAcquireConversionSlot,
    } = await import('@alga-psa/jobs/lib/migrations/conversionSlots');
    hoisted.job = connectWiseJob('uploaded');
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    // Another conversion holds this host's only slot. Two memory ceilings do
    // not fit in the worker's 2 GiB, and waiting here would hold an activity
    // slot that every other job needs.
    const held = tryAcquireConversionSlot()!;
    expect(held).toBeTypeOf('function');

    const before = Date.now();
    await runPrepare();

    // Nothing was claimed, nothing converted, and the job is scheduled again
    // rather than failed: it is still `uploaded`, which both screens poll.
    expect(hoisted.updates).toEqual([]);
    expect(hoisted.job.state).toBe('uploaded');
    expect(hoisted.runConversionTask).not.toHaveBeenCalled();
    expect(hoisted.deferred).toHaveLength(1);
    const [name, payload, runAt] = hoisted.deferred[0];
    expect(name).toBe('migration_prepare');
    expect(payload).toMatchObject({ tenantId: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1' });
    expect(runAt.getTime()).toBeGreaterThanOrEqual(before + CONVERSION_DEFER_MS);

    // Once the slot is free the same delivery converts.
    held();
    await runPrepare();
    expect(hoisted.updates.map((entry) => entry.update.state)).toEqual(['converting', 'inspecting']);
    expect(hoisted.deferred).toHaveLength(1);
  });

  it('namespaces a spreadsheet conversion by the uploaded bytes, so a retry keeps its identities', async () => {
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: null, source_file_name: 'people.csv',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'generic', source_account_key: null, entity_type: 'contacts',
    };
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));

    await runPrepare();
    const first = hoisted.runConversionTask.mock.calls[0][0];
    expect(first).toMatchObject({ kind: 'spreadsheet', entityType: 'contacts', sourceSystem: 'csv-upload', defaultCurrency: 'USD' });
    // The digest comes from the stored bytes, so the same upload prepared twice
    // produces the same namespace — and a different tenant never collides.
    expect(first.namespace).toContain(`sha-${CONNECTWISE_IDS[0]}`.slice(0, 8));

    hoisted.job.state = 'failed';
    await runPrepare();
    expect(hoisted.runConversionTask.mock.calls[1][0].namespace).toBe(first.namespace);
  });

  it('converts by the mapping stored with the job, on every attempt', async () => {
    const columnMapping = { 'Spalte 1': 'full_name', 'Spalte 2': 'email' };
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: null, source_file_name: 'people.csv',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'generic', source_account_key: null, entity_type: 'contacts', column_mapping: columnMapping,
    };
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    await runPrepare();
    hoisted.job.state = 'failed';
    await runPrepare();
    // A job without one leaves the columns to the converter.
    hoisted.job.state = 'failed';
    hoisted.job.column_mapping = null;
    await runPrepare();
    const tasks = hoisted.runConversionTask.mock.calls.map(([task]) => task);
    expect(tasks.slice(0, 2).map((task) => task.mapping)).toEqual([columnMapping, columnMapping]);
    expect(tasks[2]).not.toHaveProperty('mapping');
  });

  it('still reads a workbook as one when the attempt after the conversion failed', async () => {
    hoisted.job = {
      migration_job_id: 'job-1', state: 'uploaded', owner_user_id: 'user-1',
      source_file_id: null, source_file_name: 'people.xlsx',
      source_file_ids: JSON.stringify([CONNECTWISE_IDS[0]]),
      source_type: 'generic', source_account_key: null, entity_type: 'contacts', column_mapping: { Firma: 'client_name' },
    };
    hoisted.runConversionTask.mockImplementation(conversionProducing(VALID_VALIDATION));
    for (const name of ['people.xlsx', 'people.xlsx.amp', 'people.xlsx.amp.amp']) {
      // A finished conversion leaves the name of its package on the job.
      Object.assign(hoisted.job, { state: 'failed', source_file_name: name });
      await runPrepare();
    }
    expect(hoisted.runConversionTask.mock.calls.map(([task]) => task.inputPath.split('/').at(-1)))
      .toEqual(['source.xlsx', 'source.xlsx', 'source.xlsx']);
  });

  it('converts an uploaded Snipe-IT feed set with tenant defaultCurrency and uploads Snipe-IT.amp', async () => {
    const SNIPE_IDS = [
      '77777777-7777-4777-8777-777777777771',
      '77777777-7777-4777-8777-777777777772',
    ];
    NAME_BY_ID[SNIPE_IDS[0]] = 'hardware.json';
    NAME_BY_ID[SNIPE_IDS[1]] = 'activity.json';

    hoisted.job = {
      migration_job_id: 'job-1',
      state: 'uploaded',
      owner_user_id: 'user-1',
      source_file_id: null,
      source_file_name: 'Snipe-IT',
      source_file_ids: JSON.stringify(SNIPE_IDS),
      source_type: 'snipeit',
      source_account_key: 'snipe-prod',
      entity_type: null,
    };
    hoisted.runConversionTask.mockImplementation(conversionProducing({
      ...VALID_VALIDATION,
      manifest: { ...VALID_VALIDATION.manifest, source_system: 'snipe-it' },
      rowCounts: { assets: 4, checkouts: 2 },
    }));

    await runPrepare();

    expect(hoisted.updates.map((entry) => entry.update.state)).toEqual(['converting', 'inspecting']);
    const task = hoisted.runConversionTask.mock.calls[0][0];
    expect(task).toMatchObject({
      kind: 'connector',
      connector: 'snipeit',
      defaultCurrency: 'USD',
    });
    expect(task.namespace).toContain('account:snipe-prod');
    expect(hoisted.uploadStream.mock.calls[0][2]).toBe('Snipe-IT.amp');
    expect(hoisted.scheduled).toEqual([]);
    expect(hoisted.stage).toHaveBeenCalledWith(
      'job-1',
      task.outputPath,
      expect.objectContaining({ valid: true, rowCounts: { assets: 4, checkouts: 2 } }),
      undefined,
    );
  });
});
