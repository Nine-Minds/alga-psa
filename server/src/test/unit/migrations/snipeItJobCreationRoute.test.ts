/**
 * Unit tests for `POST /api/migrations/jobs/snipeit` and `createSnipeItApiMigrationJob`.
 *
 * Verifies permission enforcement, URL/SSRF validation, missing token, auth (401)
 * and rate-limit (429) status mapping, zero credential persistence in uploaded
 * feeds/job rows, and scheduling failure recovery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Readable } from 'node:stream';

const hoisted = vi.hoisted(() => ({
  /** Whether a full import holds the tenant: when the request arrives, and when the job is saved. */
  held: { first: false, saved: false },
  deleted: [] as string[],
  knex: { fn: { now: () => 'now()' }, transaction: async (work: (trx: unknown) => unknown) => work(hoisted.knex) } as any,
  inserted: [] as Record<string, unknown>[],
  updates: [] as Array<{ where: Record<string, unknown>; update: Record<string, unknown> }>,
  uploadedFeeds: [] as Array<{ tenant: string; name: string; content: string; meta: Record<string, unknown> }>,
  scheduleJob: vi.fn(async () => ({ jobId: 'runner-job-snipeit-1' })),
  assertPublicUrl: vi.fn(async (rawUrl: string) => ({
    url: new URL(rawUrl),
    address: '93.184.216.34',
    family: 4 as const,
  })),
  undiciFetch: vi.fn(),
  hasPermission: vi.fn(async () => true),
  getCurrentUser: vi.fn(async () => ({ tenant: 'tenant-snipeit', user_id: 'user-snipeit' })),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/core/net/safeFetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/net/safeFetch')>();
  return {
    ...actual,
    assertPublicUrl: hoisted.assertPublicUrl,
  };
});

vi.mock('undici', () => ({
  Agent: class MockAgent {
    close = vi.fn(async () => undefined);
  },
  fetch: hoisted.undiciFetch,
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    uploadStream: vi.fn(async (tenant: string, stream: Readable, name: string, meta: Record<string, unknown>) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const content = Buffer.concat(chunks).toString('utf8');
      const index = hoisted.uploadedFeeds.length + 1;
      hoisted.uploadedFeeds.push({ tenant, name, content, meta });
      return { file_id: `snipeit-file-${index}` };
    }),
    deleteSystemArtifact: vi.fn(async (_tenant: string, fileId: string) => { hoisted.deleted.push(fileId); }),
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: hoisted.knex })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: () => ({
    table: (name: string) => {
      if (name === 'tenants') {
        return {
          where: () => ({ first: async () => (hoisted.held.first ? { tenant: 'tenant-snipeit' } : undefined) }),
          forShare: () => ({ first: async () => ({ suspended_reason: hoisted.held.saved ? 'amp_tenant_import' : null }) }),
        };
      }
      let where: Record<string, unknown> = {};
      return {
        insert: (row: Record<string, unknown>) => {
          hoisted.inserted.push(row);
          return { returning: async () => [{ migration_job_id: 'job-snipeit-1' }] };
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
  }),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: vi.fn(async () => ({ scheduleJob: hoisted.scheduleJob })),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: hoisted.getCurrentUser,
}));
vi.mock('@alga-psa/auth', () => ({
  hasPermission: hoisted.hasPermission,
}));

const SECRET_TOKEN = 'snipeit-api-secret-do-not-persist-xyz987';

function postSnipeIt(body: unknown): Request {
  return new Request('http://localhost/api/migrations/jobs/snipeit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/migrations/jobs/snipeit & createSnipeItApiMigrationJob', () => {
  beforeEach(() => {
    hoisted.inserted.length = 0;
    hoisted.held = { first: false, saved: false };
    hoisted.deleted.length = 0;
    hoisted.updates.length = 0;
    hoisted.uploadedFeeds.length = 0;
    hoisted.scheduleJob.mockClear();
    hoisted.scheduleJob.mockResolvedValue({ jobId: 'runner-job-snipeit-1' });
    hoisted.assertPublicUrl.mockReset();
    hoisted.assertPublicUrl.mockImplementation(async (rawUrl: string) => ({
      url: new URL(rawUrl),
      address: '93.184.216.34',
      family: 4 as const,
    }));
    hoisted.undiciFetch.mockReset();
    hoisted.hasPermission.mockReset();
    hoisted.hasPermission.mockResolvedValue(true);
    hoisted.getCurrentUser.mockReset();
    hoisted.getCurrentUser.mockResolvedValue({ tenant: 'tenant-snipeit', user_id: 'user-snipeit' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 403 when caller lacks import_export:manage permission', async () => {
    hoisted.hasPermission.mockResolvedValueOnce(false);
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');
    const response = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.uploadedFeeds).toHaveLength(0);
  });

  it('rejects missing/invalid baseUrl, SSRF-blocked URLs, and missing API token before pulling', async () => {
    const { UnsafeUrlError } = await import('@alga-psa/core/net/safeFetch');
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');

    const badUrl = await POST(postSnipeIt({ baseUrl: 'ftp://snipe.example.com', apiToken: SECRET_TOKEN }));
    expect(badUrl.status).toBe(400);
    expect(await badUrl.json()).toEqual({ error: 'AMP_SNIPEIT_URL_INVALID' });

    const missingToken = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: '   ' }));
    expect(missingToken.status).toBe(400);
    expect(await missingToken.json()).toEqual({ error: 'AMP_SNIPEIT_TOKEN_MISSING' });

    hoisted.assertPublicUrl.mockRejectedValueOnce(new UnsafeUrlError('Private IP blocked'));
    const unsafeUrl = await POST(postSnipeIt({ baseUrl: 'http://169.254.169.254', apiToken: SECRET_TOKEN }));
    expect(unsafeUrl.status).toBe(400);
    expect(await unsafeUrl.json()).toEqual({ error: 'AMP_SNIPEIT_URL_UNSAFE' });

    expect(hoisted.undiciFetch).not.toHaveBeenCalled();
    expect(hoisted.inserted).toHaveLength(0);
  });

  it('maps mid-pull UnsafeUrlError (e.g. DNS rebinding on a subsequent feed/page) to 400 AMP_SNIPEIT_URL_UNSAFE without leaking credentials', async () => {
    const { UnsafeUrlError } = await import('@alga-psa/core/net/safeFetch');
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');

    // Call 1: upfront assertPublicUrl succeeds.
    // Call 2: first feed (`companies`) assertPublicUrl + fetch succeeds.
    // Call 3: second feed (`locations`) assertPublicUrl fails due to DNS rebinding.
    hoisted.assertPublicUrl
      .mockResolvedValueOnce({
        url: new URL('https://assets.example.com/api/v1/'),
        address: '93.184.216.34',
        family: 4 as const,
      })
      .mockResolvedValueOnce({
        url: new URL('https://assets.example.com/api/v1/companies?limit=500&offset=0'),
        address: '93.184.216.34',
        family: 4 as const,
      })
      .mockRejectedValueOnce(new UnsafeUrlError('DNS rebinding resolved to private IP 127.0.0.1'));

    hoisted.undiciFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ total: 0, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const response = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'AMP_SNIPEIT_URL_UNSAFE' });
    expect(JSON.stringify(body)).not.toContain(SECRET_TOKEN);
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.uploadedFeeds).toHaveLength(0);
  });

  it('maps Snipe-IT 401 auth failure to 401 AMP_SNIPEIT_AUTH_FAILED and 429 rate limit to 429 AMP_SNIPEIT_RATE_LIMITED', async () => {
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');

    hoisted.undiciFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    const authFail = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));
    expect(authFail.status).toBe(401);
    expect(await authFail.json()).toEqual({ error: 'AMP_SNIPEIT_AUTH_FAILED' });

    const { createSnipeItApiMigrationJob } = await import('@/lib/migrations/snipeItJobCreation');
    const { MspManagerUploadError } = await import('@alga-psa/jobs/lib/migrations/mspManagerUpload');
    const rateLimitedFetch = (async () => new Response('Too many requests', { status: 429, headers: { 'retry-after': '0.001' } })) as typeof fetch;
    await expect(
      createSnipeItApiMigrationJob(
        hoisted.knex,
        'tenant-snipeit',
        'user-snipeit',
        { baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN, fetchImpl: rateLimitedFetch },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof MspManagerUploadError && err.code === 'AMP_SNIPEIT_RATE_LIMITED');

    // Also verify POST maps 429 from safe fetch cleanly when retries exhaust
    hoisted.undiciFetch.mockImplementation(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '0.001' } }));
    const rateLimitedResp = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));
    expect(rateLimitedResp.status).toBe(429);
    expect(await rateLimitedResp.json()).toEqual({ error: 'AMP_SNIPEIT_RATE_LIMITED' });
  }, 15_000);

  it('pulls every Snipe-IT feed via mocked fetchImpl, stores JSON without credentials, creates snipeit job, and schedules migration_prepare', async () => {
    const { createSnipeItApiMigrationJob } = await import('@/lib/migrations/snipeItJobCreation');
    const seenHeaders: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
      const rows = url.includes('/hardware')
        ? [{ id: 100, name: 'Laptop-01', asset_tag: 'TAG-100' }]
        : [];
      return new Response(JSON.stringify({ total: rows.length, rows }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const created = await createSnipeItApiMigrationJob(
      hoisted.knex,
      'tenant-snipeit',
      'user-snipeit',
      {
        baseUrl: 'https://snipeit.customer.example',
        apiToken: SECRET_TOKEN,
        sourceAccountKey: 'snipe-prod',
        fetchImpl: mockFetch,
      },
    );

    expect(created).toEqual({ migrationJobId: 'job-snipeit-1', state: 'uploaded' });
    // 14 top-level list requests; the per-license/accessory/consumable/component child lists
    // are only requested for parents that exist, and this instance has none.
    expect(seenHeaders).toHaveLength(14);
    expect(seenHeaders.every((h) => h === `Bearer ${SECRET_TOKEN}`)).toBe(true);

    // All 18 feeds (part 1 and part 2) stored as system-artifact JSON with ZERO credential leakage
    expect(hoisted.uploadedFeeds).toHaveLength(18);
    expect(hoisted.uploadedFeeds.map((f) => f.name)).toContain('licenses.json');
    expect(hoisted.uploadedFeeds.map((f) => f.name)).toContain('component_assets.json');
    expect(hoisted.uploadedFeeds.map((f) => f.name)).toContain('hardware.json');
    expect(hoisted.uploadedFeeds.map((f) => f.name)).toContain('activity.json');
    for (const feed of hoisted.uploadedFeeds) {
      expect(feed.meta).toMatchObject({ mime_type: 'application/json', origin: 'system-artifact', uploaded_by_id: 'user-snipeit' });
      expect(feed.content).not.toContain(SECRET_TOKEN);
    }

    expect(hoisted.inserted).toHaveLength(1);
    expect(hoisted.inserted[0]).toMatchObject({
      tenant: 'tenant-snipeit',
      owner_user_id: 'user-snipeit',
      source_file_name: 'Snipe-IT',
      source_type: 'snipeit',
      source_account_key: 'snipe-prod',
      entity_type: null,
      state: 'uploaded',
    });
    expect(JSON.stringify(hoisted.inserted[0])).not.toContain(SECRET_TOKEN);

    expect(hoisted.scheduleJob).toHaveBeenCalledTimes(1);
    expect(hoisted.scheduleJob).toHaveBeenCalledWith(
      'migration_prepare',
      expect.objectContaining({
        tenantId: 'tenant-snipeit',
        userId: 'user-snipeit',
        migrationJobId: 'job-snipeit-1',
      }),
    );
  });

  it('reads nothing and creates nothing while a full import holds the tenant', async () => {
    hoisted.held = { first: true, saved: true };
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');
    const response = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    expect(hoisted.undiciFetch).not.toHaveBeenCalled();
    expect(hoisted.uploadedFeeds).toHaveLength(0);
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.scheduleJob).not.toHaveBeenCalled();
  });

  it('keeps no copy of the source when a full import takes the tenant while it is read', async () => {
    hoisted.held = { first: false, saved: true };
    hoisted.undiciFetch.mockImplementation(async () => new Response(JSON.stringify({ total: 0, rows: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const { POST } = await import('@/app/api/migrations/jobs/snipeit/route');
    const response = await POST(postSnipeIt({ baseUrl: 'https://assets.example.com', apiToken: SECRET_TOKEN }));

    expect(await response.json()).toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    expect(hoisted.inserted).toHaveLength(0);
    expect(hoisted.scheduleJob).not.toHaveBeenCalled();
    expect(hoisted.uploadedFeeds.length).toBeGreaterThan(0);
    expect(hoisted.deleted).toEqual(hoisted.uploadedFeeds.map((_feed, index) => `snipeit-file-${index + 1}`));
  });

  it('marks the job failed if scheduling migration_prepare throws', async () => {
    const { createSnipeItApiMigrationJob } = await import('@/lib/migrations/snipeItJobCreation');
    hoisted.scheduleJob.mockRejectedValueOnce(new Error('queue down'));
    const mockFetch = (async () =>
      new Response(JSON.stringify({ total: 0, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await expect(
      createSnipeItApiMigrationJob(
        hoisted.knex,
        'tenant-snipeit',
        'user-snipeit',
        { baseUrl: 'https://snipeit.customer.example', apiToken: SECRET_TOKEN, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('queue down');

    expect(hoisted.updates).toEqual([
      {
        where: { migration_job_id: 'job-snipeit-1', state: 'uploaded' },
        update: expect.objectContaining({ state: 'failed', failure_code: 'scheduling_failed' }),
      },
    ]);
  });

  it('produces identical deterministic source_account_key and namespace across two pulls of the same Snipe-IT instance', async () => {
    const { createSnipeItApiMigrationJob } = await import('@/lib/migrations/snipeItJobCreation');
    const { mspManagerImportNamespace } = await import('@alga-psa/jobs/lib/migrations/mspManagerUpload');
    const mockFetch = (async () =>
      new Response(JSON.stringify({ total: 0, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await createSnipeItApiMigrationJob(
      hoisted.knex,
      'tenant-snipeit',
      'user-snipeit',
      { baseUrl: 'https://snipeit.customer.example', apiToken: SECRET_TOKEN, fetchImpl: mockFetch },
    );
    await createSnipeItApiMigrationJob(
      hoisted.knex,
      'tenant-snipeit',
      'user-snipeit',
      { baseUrl: 'https://snipeit.customer.example', apiToken: SECRET_TOKEN, fetchImpl: mockFetch },
    );

    expect(hoisted.inserted).toHaveLength(2);
    const key1 = String(hoisted.inserted[0].source_account_key);
    const key2 = String(hoisted.inserted[1].source_account_key);
    expect(key1).toBe('default');
    expect(key2).toBe(key1);
    expect(mspManagerImportNamespace('tenant-snipeit', key1)).toBe(
      mspManagerImportNamespace('tenant-snipeit', key2),
    );
  });
});
