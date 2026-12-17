import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), permission: vi.fn(), get: vi.fn(), audit: vi.fn(), stream: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }), runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.user }));
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: class { getTenantExportArtifactReadStream = mocks.stream; },
}));
vi.mock('@alga-psa/jobs/lib/migrations/tenantExportJob', () => ({
  TenantExportJobRepository: class { get = mocks.get; recordDownload = mocks.audit; },
}));

const { GET } = await import('@/app/api/migrations/exports/[exportJobId]/download/route');
const record = () => ({
  state: 'completed', expiresAt: '2099-01-01T00:00:00.000Z',
  artifacts: [{ kind: 'amp', fileId: 'file-1', fileName: 'export.amp', size: 7, sha256: 'digest' }],
});
const request = (site = 'same-origin') => GET(
  new Request('https://destination.example/api/migrations/exports/export-1/download?artifact=amp', {
    headers: { 'sec-fetch-site': site },
  }),
  { params: Promise.resolve({ exportJobId: 'export-1' }) },
);
const requestId = 'e0d9c2aa-7586-4ab1-8796-622a760ecaa0';
const framedRequest = (id = requestId) => GET(
  new Request(`https://destination.example/api/migrations/exports/export-1/download?artifact=amp&downloadRequest=${encodeURIComponent(id)}`, {
    headers: { 'sec-fetch-site': 'same-origin' },
  }),
  { params: Promise.resolve({ exportJobId: 'export-1' }) },
);

describe('tenant export download authorization', () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset());
    mocks.user.mockResolvedValue({ tenant: 'tenant-a', user_id: 'operator', user_type: 'internal' });
    mocks.permission.mockResolvedValue(true);
    mocks.get.mockResolvedValue(record());
    mocks.stream.mockImplementation(async () => Readable.from([Buffer.from('package')]));
    vi.stubEnv('NEXTAUTH_URL', 'https://destination.example');
  });

  it('binds the stream to the authorized job and audits before returning bytes', async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(mocks.permission).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'operator' }), 'import_export', 'manage');
    expect(mocks.stream).toHaveBeenCalledExactlyOnceWith('file-1', 'export-1', 'amp');
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith('export-1', 'amp', 'operator');
    expect(await response.text()).toBe('package');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toContain('attachment');
  });

  it.each([
    ['anonymous', null, true, 401],
    ['portal', { tenant: 'tenant-a', user_id: 'portal', user_type: 'client' }, true, 401],
    ['read-only', { tenant: 'tenant-a', user_id: 'reader', user_type: 'internal' }, false, 403],
  ])('refuses %s users before looking up an artifact', async (_name, user, permission, status) => {
    mocks.user.mockResolvedValue(user);
    mocks.permission.mockResolvedValue(permission);
    expect((await request()).status).toBe(status);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['queued', 409], ['running', 409], ['cancelled', 409], ['failed', 409], ['expired', 410],
  ])('refuses %s exports', async (state, status) => {
    mocks.get.mockResolvedValue({ ...record(), state });
    expect((await request()).status).toBe(status);
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('enforces expiry even before retention has swept the file', async () => {
    mocks.get.mockResolvedValue({ ...record(), expiresAt: '2000-01-01T00:00:00.000Z' });
    expect((await request()).status).toBe(410);
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('refuses missing and other-tenant jobs', async () => {
    mocks.get.mockResolvedValue(null);
    expect((await request()).status).toBe(404);
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('refuses cross-origin requests', async () => {
    expect((await request('cross-site')).status).toBe(403);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('closes the stream without returning bytes if the audit cannot be recorded', async () => {
    const stream = Readable.from([Buffer.from('package')]);
    mocks.stream.mockResolvedValue(stream);
    mocks.audit.mockRejectedValue(new Error('audit unavailable'));
    const response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'EXPORT_DOWNLOAD_FAILED' });
    expect(stream.destroyed).toBe(true);
  });

  it.each([
    ['expiry before retention', () => mocks.get.mockResolvedValue({ ...record(), expiresAt: '2000-01-01T00:00:00Z' }), 410, 'EXPORT_EXPIRED'],
    ['revoked permission', () => mocks.permission.mockResolvedValue(false), 403, 'IMPORT_EXPORT_PERMISSION_DENIED'],
    ['missing artifact', () => mocks.get.mockResolvedValue({ ...record(), artifacts: [] }), 404, 'EXPORT_ARTIFACT_NOT_FOUND'],
    ['missing storage', () => mocks.stream.mockRejectedValue(new Error('provider secret')), 410, 'EXPORT_ARTIFACT_UNAVAILABLE'],
    ['database failure', () => mocks.get.mockRejectedValue(new Error('database secret')), 500, 'EXPORT_DOWNLOAD_FAILED'],
  ])('reports %s to the requesting Settings frame without leaking diagnostics', async (_name, setup, status, code) => {
    setup();
    const response = await framedRequest();
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain('sandbox allow-scripts;');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(response.headers.get('cache-control')).toContain('no-store');
    const html = await response.text();
    expect(html).not.toContain('secret');
    const script = html.match(/<script nonce="([^"]+)">(.+)<\/script>/)!;
    expect(csp).toContain(`script-src 'nonce-${script[1]}'`);
    const postMessage = vi.fn();
    runInNewContext(script[2], { parent: { postMessage } });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'tenant-export-download-error', requestId, error: code }, 'https://destination.example');
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('does not interpolate an invalid request ID into HTML', async () => {
    mocks.permission.mockResolvedValue(false);
    const response = await framedRequest('</script><script>alert(1)</script>');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
  });

  it('streams a framed download and audits exactly once', async () => {
    const response = await framedRequest();
    expect(response.headers.get('content-type')).toBe('application/vnd.alga.amp+zip');
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(response.headers.get('content-security-policy')).toBe("sandbox allow-downloads; default-src 'none'; frame-ancestors 'self'");
    expect(await response.text()).toBe('package');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });
});
