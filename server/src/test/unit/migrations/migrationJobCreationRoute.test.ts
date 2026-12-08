/**
 * The job-creation endpoint's refusals, driven through the route with the
 * upload-session table stubbed: a file id that is not a completed
 * migration-source upload in the caller's tenant, and a file set that does not
 * satisfy the connector's rules. Both must be refused before any job row
 * exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  /** Rows the upload-session lookup will find, keyed by file id. */
  sessions: new Map<string, { file_id: string; file_name: string; declared_size: number }>(),
  inserted: [] as Record<string, unknown>[],
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: vi.fn(async () => null) })),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: (...args: unknown[]) => {
    hoisted.tenantDb(...args);
    return {
      table: (name: string) => {
        if (name === 'document_upload_sessions') {
          let ids: string[] = [];
          const builder: Record<string, unknown> = {
            whereIn: (_column: string, values: string[]) => { ids = values; return builder; },
            andWhere: () => builder,
            select: async () => ids.flatMap((id) => {
              const row = hoisted.sessions.get(id);
              return row ? [row] : [];
            }),
          };
          return builder;
        }
        return {
          insert: (row: Record<string, unknown>) => {
            hoisted.inserted.push(row);
            return { returning: async () => [{ migration_job_id: 'job-new' }] };
          },
        };
      },
    };
  },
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
  const { CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
  CONNECTWISE_EXPORT_FILES.forEach((name, index) => {
    hoisted.sessions.set(FILE_IDS[index], { file_id: FILE_IDS[index], file_name: name, declared_size: 2048 });
  });
  return FILE_IDS.slice(0, CONNECTWISE_EXPORT_FILES.length);
}

describe('migration job creation endpoint', () => {
  beforeEach(() => {
    hoisted.sessions.clear();
    hoisted.inserted.length = 0;
    hoisted.tenantDb.mockClear();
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
    // The ids are recorded in the order the connector expects them.
    expect(JSON.parse(hoisted.inserted[0].source_file_ids as string)).toEqual(fileIds);
    // Every read is tenant-scoped; the request never names a tenant.
    for (const call of hoisted.tenantDb.mock.calls) expect(call[1]).toBe('tenant-1');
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
    const { CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
    const dropped = CONNECTWISE_EXPORT_FILES[4];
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

  it('does not apply the single-request body cap to a chunk-uploaded set', async () => {
    const { MAX_MIGRATION_UPLOAD_BYTES } = await import('@/lib/migrations/types');
    const fileIds = await connectWiseSet();
    // Each file was bounded by the storage upload limit when its session was
    // created; the proxy's body cap is not a second, smaller ceiling here.
    for (const id of fileIds) {
      const row = hoisted.sessions.get(id)!;
      hoisted.sessions.set(id, { ...row, declared_size: MAX_MIGRATION_UPLOAD_BYTES });
    }
    const { POST } = await import('@/app/api/migrations/jobs/route');
    const response = await POST(post({ fileIds, sourceType: 'connectwise-psa-csv' }));

    expect(response.status).toBe(201);
    expect(hoisted.inserted).toHaveLength(1);
  });
});
