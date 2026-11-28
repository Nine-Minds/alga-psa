import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Settings > Migrations behaviour that applies to every tenant, whatever its co-managed capability:
// these routes check only the session user and import_export:manage, never the co-managed capability.
const mocks = vi.hoisted(() => ({
  user: { tenant: 't-1', user_id: 'u-1' } as any,
  allowed: true,
  exported: undefined as any,
  upload: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => mocks.user }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => mocks.allowed }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: async (_t: string, fn: () => unknown) => fn(),
  tenantDb: () => ({ table: () => ({ insert: () => ({ returning: async () => [{ migration_job_id: 'job' }] }) }) }),
}));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { uploadStream: mocks.upload } }));
vi.mock('@/lib/migrations/AmpExportService', () => ({ AmpExportService: class { async exportTenant() { return mocks.exported; } } }));

const upload = (name: string, bytes: Buffer) => new Request('http://localhost/api/migrations/upload', {
  method: 'POST',
  headers: { 'x-amp-file-name': encodeURIComponent(name), 'x-amp-file-size': String(bytes.length) },
  body: bytes,
  duplex: 'half',
} as RequestInit);

beforeEach(() => { vi.clearAllMocks(); mocks.allowed = true; mocks.user = { tenant: 't-1', user_id: 'u-1' }; });

describe('POST /api/migrations/upload', () => {
  it('rejects a .sqlite file by extension with 400 AMP_NOT_SQLITE, before storage or a job exist', async () => {
    const { POST } = await import('../../../app/api/migrations/upload/route');
    const response = await POST(upload('old-export.sqlite', Buffer.from('SQLite format 3\0')));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_NOT_SQLITE' });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('rejects an AMP 1 bare SQLite file named .amp (not a ZIP) with 400 AMP_UPLOAD_FAILED, before storage', async () => {
    const { POST } = await import('../../../app/api/migrations/upload/route');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The route calls storageInput.destroy(error) on a PassThrough that has no 'error' listener yet, which
    // Node reports as an uncaught exception (observed while writing this test; reported, behaviour unchanged).
    // Destroy without the error here so the test can pin the HTTP result.
    const destroy = PassThrough.prototype.destroy;
    const destroySpy = vi.spyOn(PassThrough.prototype, 'destroy').mockImplementation(function (this: PassThrough) { return destroy.call(this); });
    const response = await POST(upload('legacy.amp', Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(200)])));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_UPLOAD_FAILED' });
    expect(mocks.upload).not.toHaveBeenCalled();
    spy.mockRestore(); destroySpy.mockRestore();
  });

  it('answers 403 without import_export:manage', async () => {
    mocks.allowed = false;
    const { POST } = await import('../../../app/api/migrations/upload/route');
    const response = await POST(upload('x.amp', Buffer.from('abcd')));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
  });
});

describe('GET /api/migrations/export', () => {
  it('returns the tenant export as an AMP 2.0 ZIP with its length, and deletes the temp package afterwards', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'amp-migrations-export-test-'));
    const path = join(directory, 'export.amp');
    const bytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1000, 1)]);
    writeFileSync(path, bytes);
    mocks.exported = { path, size: bytes.length, dispose: () => rm(directory, { recursive: true, force: true }), manifest: { package_id: 'pkg-9' }, rowCounts: { tickets: 2 } };
    const { GET } = await import('../../../app/api/migrations/export/route');
    const response = await GET(new Request('http://localhost/api/migrations/export'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/vnd.alga.amp+zip');
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="alga-export-pkg-9.amp"');
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.subarray(0, 4).toString('hex')).toBe('504b0304'); // ZIP, not a bare SQLite file
    for (let i = 0; i < 100 && existsSync(directory); i++) await new Promise(r => setTimeout(r, 10));
    expect(existsSync(directory)).toBe(false);
  });

  it('answers 403 without import_export:manage', async () => {
    mocks.allowed = false;
    const { GET } = await import('../../../app/api/migrations/export/route');
    expect((await GET(new Request('http://localhost/api/migrations/export'))).status).toBe(403);
  });
});
