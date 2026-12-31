/**
 * `GET /api/migrations/export` — the download half of Settings > Migrations.
 *
 * This route did not change when upload moved to a background job, but its
 * coverage lived in the route-behaviour suite that went with the body-carrying
 * upload routes. What it promises is here again: the response is an AMP 2 ZIP
 * with the length and filename a browser needs, the temporary package is
 * deleted once the download ends, and an export — the whole book of business —
 * needs `import_export:manage`, not read access to any one entity.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { tenant: 't-1', user_id: 'u-1' } as Record<string, unknown> | null,
  allowed: true,
  exported: undefined as unknown,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => mocks.user }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => mocks.allowed }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
}));
vi.mock('@alga-psa/jobs/lib/migrations/AmpExportService', () => ({
  AmpExportService: class { async exportTenant() { return mocks.exported; } },
}));

const get = () => new Request('http://localhost/api/migrations/export');

beforeEach(() => {
  mocks.allowed = true;
  mocks.user = { tenant: 't-1', user_id: 'u-1' };
});

describe('GET /api/migrations/export', () => {
  it('returns the tenant export as an AMP 2.0 ZIP with its length, and deletes the temp package afterwards', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'amp-migrations-export-test-'));
    const path = join(directory, 'export.amp');
    const bytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1000, 1)]);
    writeFileSync(path, bytes);
    mocks.exported = {
      path,
      size: bytes.length,
      dispose: () => rm(directory, { recursive: true, force: true }),
      manifest: { package_id: 'pkg-9' },
      rowCounts: { tickets: 2 },
    };

    const { GET } = await import('@/app/api/migrations/export/route');
    const response = await GET(get());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/vnd.alga.amp+zip');
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="alga-export-pkg-9.amp"');
    expect(response.headers.get('x-amp-row-counts')).toBe('{"tickets":2}');
    const body = Buffer.from(await response.arrayBuffer());
    // A ZIP container, not the bare SQLite file AMP 1.x used to be.
    expect(body.subarray(0, 4).toString('hex')).toBe('504b0304');
    for (let attempt = 0; attempt < 100 && existsSync(directory); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(directory)).toBe(false);
  });

  it('answers 403 without import_export:manage, and without exporting anything', async () => {
    mocks.allowed = false;
    mocks.exported = undefined;
    const { GET } = await import('@/app/api/migrations/export/route');
    const response = await GET(get());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
  });

  it('answers 403 when there is no session at all', async () => {
    mocks.user = null;
    const { GET } = await import('@/app/api/migrations/export/route');
    expect((await GET(get())).status).toBe(403);
  });
});
