/**
 * The job-creation endpoint, driven through the route with the upload-session
 * table stubbed.
 *
 * Two kinds of claim: the refusals — a file id that is not a completed
 * migration-source upload in the caller's tenant, and a file set that does not
 * satisfy the connector's rules, both refused before any job row exists — and
 * the hand-off, that a created job schedules `migration_prepare` and that a
 * failure to schedule leaves no job waiting for a conversion that will never
 * come.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  heldFor: null as string | null,
  /** A hold that begins after the first check. */
  heldWhenSaved: null as string | null,
  /** Rows the upload-session lookup will find, keyed by file id. */
  sessions: new Map<string, { file_id: string; file_name: string; declared_size: number; purpose?: string; status?: string }>(),
  inserted: [] as Record<string, unknown>[],
  updates: [] as Array<{ where: Record<string, unknown>; update: Record<string, unknown> }>,
  tenantDb: vi.fn(),
  scheduleJob: vi.fn(async () => ({ jobId: 'runner-job-1' })),
}));

vi.mock('@/lib/migrations/migrationActions', () => ({ saveMigrationMappingProfile: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: vi.fn(async () => null) })),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => {
    const knex = { fn: { now: () => 'now()' }, transaction: async (work: (trx: unknown) => unknown) => work(knex) };
    return { knex };
  }),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: (...args: unknown[]) => {
    hoisted.tenantDb(...args);
    return {
      table: (name: string) => {
        if (name === 'document_upload_sessions') {
          let ids: string[] = [];
          // The real lookup filters on purpose and status as well as the ids,
          // so the stub does too: a session that is not a completed
          // migration-source upload must not come back from it.
          let filter: Record<string, unknown> = {};
          const builder: Record<string, unknown> = {
            whereIn: (_column: string, values: string[]) => { ids = values; return builder; },
            andWhere: (criteria: Record<string, unknown>) => { filter = { ...filter, ...criteria }; return builder; },
            select: async () => ids.flatMap((id) => {
              const row = hoisted.sessions.get(id);
              if (!row) return [];
              const purpose = row.purpose ?? 'migration-source';
              const status = row.status ?? 'completed';
              if (filter.purpose !== undefined && filter.purpose !== purpose) return [];
              if (filter.status !== undefined && filter.status !== status) return [];
              return [row];
            }),
          };
          return builder;
        }
        if (name === 'tenants') {
          return {
            where: (criteria: Record<string, unknown>) => ({ first: async () => (hoisted.heldFor === criteria.suspended_reason ? { tenant: 'tenant-1' } : undefined) }),
            forShare: () => ({ first: async () => ({ suspended_reason: hoisted.heldWhenSaved ?? hoisted.heldFor }) }),
          };
        }
        let where: Record<string, unknown> = {};
        return {
          insert: (row: Record<string, unknown>) => {
            hoisted.inserted.push(row);
            return { returning: async () => [{ migration_job_id: 'job-new' }] };
          },
          where: (criteria: Record<string, unknown>) => {
            where = criteria;
            return {
              update: async (update: Record<string, unknown>) => {
                hoisted.updates.push({ where, update });
                return 1;
              },
            };
          },
        };
      },
    };
  },
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: vi.fn(async () => ({ scheduleJob: hoisted.scheduleJob })),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => ({ tenant: 'tenant-1', user_id: 'user-1' })),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: vi.fn(async () => true) }));

const FILE_IDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
];

function post(body: unknown): Request {
  return new Request('http://localhost/api/migrations/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function connectWiseSet(): Promise<string[]> {
  const { CONNECTWISE_REQUIRED_FILES } = await import('@alga-psa/jobs/lib/migrations/connectWiseUpload');
  CONNECTWISE_REQUIRED_FILES.forEach((name, index) => {
    hoisted.sessions.set(FILE_IDS[index], { file_id: FILE_IDS[index], file_name: name, declared_size: 2048 });
  });
  return FILE_IDS.slice(0, CONNECTWISE_REQUIRED_FILES.length);
}

describe('migration job creation endpoint', () => {
  beforeEach(() => {
    hoisted.sessions.clear();
    hoisted.inserted.length = 0;
    hoisted.updates.length = 0;
    hoisted.tenantDb.mockClear();
    hoisted.scheduleJob.mockClear();
    hoisted.scheduleJob.mockResolvedValue({ jobId: 'runner-job-1' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a job from a complete ConnectWise set and returns immediately', async () => {
    const fileIds = await connectWiseSet();
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv', sourceAccountKey: 'Primary' }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ migrationJobId: 'job-new', state: 'uploaded' });
    expect(hoisted.inserted).toHaveLength(1);
    expect(hoisted.inserted[0]).toMatchObject({
      tenant: 'tenant-1',
      owner_user_id: 'user-1',
      source_type: 'connectwise-psa-csv',
      source_account_key: 'Primary',
      source_file_name: 'ConnectWise-PSA',
      entity_type: null,
      state: 'uploaded',
    });
    // The ids are recorded as they were given.
    expect(JSON.parse(hoisted.inserted[0].source_file_ids as string)).toEqual(fileIds);
    // Every read is tenant-scoped; the request never names a tenant.
    for (const call of hoisted.tenantDb.mock.calls) expect(call[1]).toBe('tenant-1');
  });

  it('stores upload exclusions and permits the corresponding files to be absent', async () => {
    const fileIds = (await connectWiseSet()).slice(0, -1);
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const create = (excludeRecordTypes: unknown) => POST(post({ fileIds, sourceType: 'connectwise-psa-csv', excludeRecordTypes }));
    for (const invalid of ['assets', ['unknown'], [null]]) {
      expect((await (await create(invalid)).json()).error).toBe('AMP_PULL_RECORD_TYPE_INVALID');
    }
    expect((await (await create(['tickets'])).json()).error).toBe('AMP_PULL_RECORD_TYPE_REQUIRED');
    expect((await create(['contracts', 'assets'])).status).toBe(201);
    expect(hoisted.inserted).toHaveLength(1);
    expect(JSON.parse(String(hoisted.inserted[0].pull_options))).toEqual({ excludeRecordTypes: ['assets', 'contracts'] });
    expect(hoisted.inserted[0].source_origin).not.toBe('pull');
  });

  it('schedules migration_prepare for the job it created', async () => {
    const fileIds = await connectWiseSet();
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(201);
    // Nothing converts in the request: the row exists and a background job owns
    // the rest (FR8).
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
    expect(hoisted.scheduleJob.mock.calls[0]).toEqual([
      'migration_prepare',
      expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', migrationJobId: 'job-new' }),
    ]);
  });

  it('fails the job when preparation cannot be scheduled, rather than leaving it uploaded', async () => {
    const fileIds = await connectWiseSet();
    hoisted.scheduleJob.mockRejectedValueOnce(new Error('no runner'));
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(400);
    expect(hoisted.updates).toEqual([{
      where: { migration_job_id: 'job-new', state: 'uploaded' },
      update: expect.objectContaining({ state: 'failed', failure_code: 'scheduling_failed' }),
    }]);
  });

  it('ignores an upload session that is not a completed migration source', async () => {
    const fileIds = await connectWiseSet();
    // Same tenant, same file id, but the session is still receiving chunks —
    // and a document session is not a migration source at all.
    hoisted.sessions.set(fileIds[2], { ...hoisted.sessions.get(fileIds[2])!, status: 'active' });
    hoisted.sessions.set(fileIds[3], { ...hoisted.sessions.get(fileIds[3])!, purpose: 'document' });
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_SOURCE_FILES_UNKNOWN', files: [fileIds[2], fileIds[3]] });
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.scheduleJob).not.toHaveBeenCalled();
  });

  it('starts nothing beside a full import that holds the tenant', async () => {
    const { POST } = await import('@/app/api/migrations/jobs/route');
    hoisted.heldFor = 'amp_tenant_import';
    try {
      const response = await POST(post({ sourceType: 'amp', fileIds: [FILE_IDS[0]] }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    } finally { hoisted.heldFor = null; }
  });

  it('starts nothing when that import takes the tenant while the request is checked', async () => {
    const fileIds = await connectWiseSet();
    const { POST } = await import('@/app/api/migrations/jobs/route');
    hoisted.heldWhenSaved = 'amp_tenant_import';
    try {
      const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));
      expect(await response.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
      expect(hoisted.inserted).toHaveLength(0);
      expect(hoisted.scheduleJob).not.toHaveBeenCalled();
    } finally { hoisted.heldWhenSaved = null; }
  });

  it('rejects a file id that is not a completed migration-source upload in this tenant', async () => {
    const fileIds = await connectWiseSet();
    // The second file belongs to another tenant, so the tenant-scoped lookup
    // simply does not see it.
    hoisted.sessions.delete(fileIds[1]);
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_SOURCE_FILES_UNKNOWN', files: [fileIds[1]] });
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('rejects an incomplete ConnectWise set, naming what is missing', async () => {
    const fileIds = await connectWiseSet();
    const { CONNECTWISE_REQUIRED_FILES } = await import('@alga-psa/jobs/lib/migrations/connectWiseUpload');
    const dropped = CONNECTWISE_REQUIRED_FILES[4];
    hoisted.sessions.delete(fileIds[4]);
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds: fileIds.filter((_, index) => index !== 4), sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_CW_FEED_MISSING', files: [dropped] });
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('refuses a duplicate file id and an unknown source type', async () => {
    const fileIds = await connectWiseSet();
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const duplicated = await POST(post({ fileIds: [fileIds[0], fileIds[0]], sourceType: 'connectwise-psa-csv' }));
    expect(duplicated.status).toBe(400);
    expect((await duplicated.json()).error).toBe('AMP_SPREADSHEET_INVALID');

    const unknownSource = await POST(post({ fileIds: [fileIds[0]], sourceType: 'kaseya-csv' }));
    expect(unknownSource.status).toBe(400);
    expect((await unknownSource.json()).error).toBe('AMP_SPREADSHEET_INVALID');
    expect(hoisted.inserted).toHaveLength(0);
  });

  describe('with the mapping the user confirmed', () => {
    const create = async (body: Record<string, unknown>) => {
      hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'kunden.csv', declared_size: 512 });
      const { POST } = await import('@/app/api/migrations/jobs/route');
      return POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'generic', entityType: 'contacts', ...body }));
    };

    it('stores it with the job, and stores none when the request has none', async () => {
      const columnMapping = { 'Spalte 1': 'full_name', 'Spalte 2': 'email' };
      expect((await create({ columnMapping })).status).toBe(201);
      expect(JSON.parse(hoisted.inserted[0].column_mapping as string)).toEqual(columnMapping);
      expect((await create({})).status).toBe(201);
      expect(hoisted.inserted[1]).not.toHaveProperty('column_mapping');
    });

    it('accepts older display-only confirmations without saving an ambiguous profile', async () => {
      const { saveMigrationMappingProfile } = await import('@/lib/migrations/migrationActions');
      vi.mocked(saveMigrationMappingProfile).mockClear();
      const response = await create({
        columnMapping: { Name: 'full_name', Email: 'email' },
        spreadsheetHeaders: ['Name', 'Email'],
      });
      expect(response.status).toBe(201);
      expect(saveMigrationMappingProfile).not.toHaveBeenCalled();
    });

    it('rejects source labels that cannot align with the display headers', async () => {
      const response = await create({
        columnMapping: { Name: 'full_name', Email: 'email' },
        spreadsheetHeaders: ['Name', 'Email'],
        spreadsheetSourceHeaders: ['Name', ''],
      });
      expect(response.status).toBe(400);
      expect(hoisted.inserted).toHaveLength(0);
    });

    it('does not remember a mapping for a job that could not be scheduled', async () => {
      const { saveMigrationMappingProfile } = await import('@/lib/migrations/migrationActions');
      vi.mocked(saveMigrationMappingProfile).mockClear();
      hoisted.scheduleJob.mockRejectedValueOnce(new Error('runner unavailable'));
      const response = await create({
        columnMapping: { Name: 'full_name', Email: 'email' },
        spreadsheetHeaders: ['Name', 'Email', 'Unused'],
        spreadsheetSourceHeaders: ['Name', '', 'Email', 'Unused'],
      });
      expect(response.status).toBe(400);
      expect(saveMigrationMappingProfile).not.toHaveBeenCalled();
    });

    it.each([
      ['a field of another record type', { A: 'full_name', B: 'email', C: 'serial_number' }],
      ['a field the converter fills', { A: 'full_name', B: 'email', C: 'package_record_id' }],
      ['a missing required field', { A: 'full_name' }],
      ['none of the names', { B: 'email' }],
      ['no columns at all', {}],
      ['a target that is not text', { A: 'full_name', B: 'email', C: 1 }],
      ['a list', ['full_name', 'email']],
      ['null', null],
    ])('refuses %s before it creates a job', async (_case, columnMapping) => {
      const response = await create({ columnMapping });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_MAPPING_INVALID' });
      expect(hoisted.inserted).toHaveLength(0);
      expect(hoisted.scheduleJob).not.toHaveBeenCalled();
    });

    it('refuses it on an import that has its own columns', async () => {
      const fileIds = await connectWiseSet();
      const { POST } = await import('@/app/api/migrations/jobs/route');
      const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv', columnMapping: { A: 'name' } }));
      expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_MAPPING_INVALID' });
      expect(hoisted.inserted).toHaveLength(0);
    });
  });

  it('requires a recognized entity type for a generic spreadsheet and none for an .amp package', async () => {
    hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'contacts.csv', declared_size: 64 });
    hoisted.sessions.set(FILE_IDS[1], { file_id: FILE_IDS[1], file_name: 'export.amp', declared_size: 64 });
    const { POST } = await import('@/app/api/migrations/jobs/route');

    const noEntity = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'generic' }));
    expect(noEntity.status).toBe(400);
    expect((await noEntity.json()).error).toBe('AMP_SPREADSHEET_INVALID');

    const spreadsheet = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'generic', entityType: 'contacts' }));
    expect(spreadsheet.status).toBe(201);
    expect(hoisted.inserted.at(-1)).toMatchObject({ entity_type: 'contacts', source_file_name: 'contacts.csv', source_file_id: null });

    const amp = await POST(post({ fileIds: [FILE_IDS[1]], sourceType: 'amp' }));
    expect(amp.status).toBe(201);
    // An .amp package is already the job's source artifact.
    expect(hoisted.inserted.at(-1)).toMatchObject({ source_file_id: FILE_IDS[1], entity_type: null, source_account_key: null });

    const notAmp = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'amp' }));
    expect(notAmp.status).toBe(400);
    expect((await notAmp.json()).error).toBe('AMP_NOT_SQLITE');
  });

  it('accepts the body the upload dialog builds for a prebuilt .amp package', async () => {
    // The dialog's selector has no `amp` option of its own: the source type for
    // its first option is derived from the file, and this is that derivation
    // driven through the endpoint, so the two halves cannot drift apart again.
    hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'Customer.amp', declared_size: 4096 });
    const { migrationSourceTypeForSelection } = await import('@/lib/migrations/types');
    const sourceType = migrationSourceTypeForSelection('generic', ['Customer.amp']);
    expect(sourceType).toBe('amp');

    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds: [FILE_IDS[0]], sourceType }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted.at(-1)).toMatchObject({
      source_type: 'amp', source_file_id: FILE_IDS[0], source_file_name: 'Customer.amp', entity_type: null,
    });
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('creates an MSP Manager job from one workbook holding every feed', async () => {
    // The Excel route out of N-able saves all eight feeds as worksheets of one
    // file with a name of its own, which the deleted single-request route
    // accepted. The job path accepts the same selection.
    hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'MSPManager-Export.xlsx', declared_size: 2_000_000 });
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'mspmanager-odata', sourceAccountKey: 'Primary' }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted.at(-1)).toMatchObject({
      source_type: 'mspmanager-odata', source_file_name: 'MSP-Manager', source_account_key: 'Primary', entity_type: null,
    });
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('refuses an invalid source-account key before any job row exists', async () => {
    const fileIds = await connectWiseSet();
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv', sourceAccountKey: 'bad account!' }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('AMP_MSP_ACCOUNT_INVALID');
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('refuses a caller without import_export:manage', async () => {
    const { hasPermission } = await import('@alga-psa/auth');
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'amp' }));

    expect(response.status).toBe(403);
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('accepts a package far larger than a single request could ever have carried', async () => {
    // The file was bounded by the storage upload limit when its session was
    // created. The old single-request path truncated anything over 100 MB, and
    // a prebuilt package is not converted, so nothing else bounds it here.
    hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'big.amp', declared_size: 400 * 1024 * 1024 });
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds: [FILE_IDS[0]], sourceType: 'amp' }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted).toHaveLength(1);
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('accepts a streamed selection beyond the old conversion ceiling', async () => {
    const fileIds = await connectWiseSet();
    // Each file is within storage policy; their total exceeds the old 64 MiB cap.
    for (const id of fileIds) {
      hoisted.sessions.set(id, { ...hoisted.sessions.get(id)!, declared_size: Math.ceil((64 * 1024 * 1024) / 4) });
    }
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted).toHaveLength(1);
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('accepts a convertible selection at the former conversion ceiling', async () => {
    const fileIds = await connectWiseSet();
    // The incident's own 57 MB export is inside this, which is the point of the
    // number: the shape this whole change exists to import still imports.
    const each = Math.floor((64 * 1024 * 1024) / fileIds.length);
    for (const id of fileIds) {
      hoisted.sessions.set(id, { ...hoisted.sessions.get(id)!, declared_size: each });
    }
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted).toHaveLength(1);
  });

  it('creates a HaloPSA job from the files of a pull, and names the missing ones', async () => {
    const { HALOPSA_REQUIRED_UPLOAD_FILES } = await import('@alga-psa/jobs/lib/migrations/haloPsaUpload');
    const fileIds = HALOPSA_REQUIRED_UPLOAD_FILES.map((name, index) => {
      const id = `${index}aaaaaaa-1111-4111-8111-111111111111`;
      hoisted.sessions.set(id, { file_id: id, file_name: name, declared_size: 2048 });
      return id;
    });
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'halopsa-rest', sourceAccountKey: 'Primary' }));
    expect(response.status).toBe(201);
    expect(hoisted.inserted.at(-1)).toMatchObject({
      source_type: 'halopsa-rest', source_file_name: 'HaloPSA', source_account_key: 'Primary', entity_type: null, state: 'uploaded',
    });

    const incomplete = await POST(post({ fileIds: fileIds.slice(0, -1), sourceType: 'halopsa-rest' }));
    expect(incomplete.status).toBe(400);
    expect(await incomplete.json()).toEqual({ error: 'AMP_HALO_FEED_MISSING', files: ['Assets.csv'] });
  });

  it('creates a Snipe-IT job from uploaded JSON feeds and refuses missing hardware.json or unknown filenames', async () => {
    hoisted.sessions.set(FILE_IDS[0], { file_id: FILE_IDS[0], file_name: 'hardware.json', declared_size: 2048 });
    hoisted.sessions.set(FILE_IDS[1], { file_id: FILE_IDS[1], file_name: 'companies.json', declared_size: 512 });
    hoisted.sessions.set(FILE_IDS[2], { file_id: FILE_IDS[2], file_name: 'activity.json', declared_size: 1024 });
    const { POST } = await import('@/app/api/migrations/jobs/route');

    const ok = await POST(post({
      fileIds: [FILE_IDS[0], FILE_IDS[1], FILE_IDS[2]],
      sourceType: 'snipeit',
      sourceAccountKey: 'snipe-main',
    }));
    expect(ok.status).toBe(201);
    expect(hoisted.inserted.at(-1)).toMatchObject({
      source_type: 'snipeit',
      source_file_name: 'Snipe-IT',
      source_account_key: 'snipe-main',
      entity_type: null,
      state: 'uploaded',
    });
    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);

    const missingHardware = await POST(post({
      fileIds: [FILE_IDS[1]],
      sourceType: 'snipeit',
    }));
    expect(missingHardware.status).toBe(400);
    expect(await missingHardware.json()).toEqual({ error: 'AMP_SNIPEIT_FEED_MISSING', files: ['hardware.json'] });

    hoisted.sessions.set(FILE_IDS[3], { file_id: FILE_IDS[3], file_name: 'secrets.json', declared_size: 128 });
    const unknownFile = await POST(post({
      fileIds: [FILE_IDS[0], FILE_IDS[3]],
      sourceType: 'snipeit',
    }));
    expect(unknownFile.status).toBe(400);
    expect(await unknownFile.json()).toEqual({ error: 'AMP_SNIPEIT_FEED_UNKNOWN', files: ['secrets.json'] });
  });
});
