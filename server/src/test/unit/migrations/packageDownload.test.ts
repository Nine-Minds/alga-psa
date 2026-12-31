import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packageDownloadStream } from '../../../lib/migrations/packageDownload';

const sealed = (bytes: Buffer) => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-package-download-test-'));
  const path = join(directory, 'export.amp');
  writeFileSync(path, bytes);
  return { path, directory, dispose: () => rm(directory, { recursive: true, force: true }) };
};
const settled = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

describe('package download lifecycle', () => {
  it('streams the whole package in chunks and deletes it afterwards', async () => {
    const bytes = Buffer.alloc(300_000, 7), artifact = sealed(bytes);
    const reader = packageDownloadStream(artifact).getReader();
    let total = 0, chunks = 0;
    for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.length; chunks++; }
    expect(total).toBe(bytes.length);
    expect(chunks).toBeGreaterThan(1); // never one whole-package buffer
    await settled(() => !existsSync(artifact.directory));
    expect(existsSync(artifact.directory)).toBe(false);
  });

  it('deletes the package when the client cancels or the request aborts', async () => {
    const cancelled = sealed(Buffer.alloc(300_000, 1));
    const reader = packageDownloadStream(cancelled).getReader();
    await reader.read();
    await reader.cancel();
    await settled(() => !existsSync(cancelled.directory));
    expect(existsSync(cancelled.directory)).toBe(false);

    const aborted = sealed(Buffer.alloc(300_000, 2)), controller = new AbortController();
    packageDownloadStream(aborted, controller.signal);
    controller.abort();
    await settled(() => !existsSync(aborted.directory));
    expect(existsSync(aborted.directory)).toBe(false);
  });
});

describe('export handler response framing', () => {
  it('sets Content-Length to the package size on the Response the handler returns, and streams the bytes', async () => {
    const { vi } = await import('vitest');
    const bytes = Buffer.alloc(150_000, 3), artifact = sealed(bytes);
    vi.resetModules();
    vi.doMock('server/src/lib/co-managed/ampExportAuthorization', () => ({ authorizeAmpWorkspaceExport: vi.fn() }));
    vi.doMock('@alga-psa/co-managed/sharedWorkIdentity', () => ({ isCoManagedSharedWorkError: () => false, assertCoManagedSessionUnexpired: async () => {} }));
    vi.doMock('@alga-psa/auth', () => ({ getSession: async () => ({ session_id: 's' }) }));
    vi.doMock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));
    vi.doMock('@alga-psa/co-managed/exportAuthorization', () => ({
      withCoManagedExportAdmin: async (_k: unknown, _a: unknown, fn: (...a: unknown[]) => unknown) => fn({}, { tenant: 't' }, {}),
    }));
    vi.doMock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ tenant: 't', user_type: 'internal' }) }));
    vi.doMock('server/src/lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => ({}) }));
    vi.doMock('@alga-psa/jobs/lib/migrations/AmpExportService', () => ({
      AmpExportService: class { async exportWorkspace() { return { path: artifact.path, size: bytes.length, dispose: artifact.dispose, manifest: { package_id: 'pkg-1' } }; } },
    }));
    const { handleCoManagedAmpExport } = await import('../../../../../ee/server/src/lib/co-managed/ampExportHandler');
    const response = await handleCoManagedAmpExport(new Request('http://localhost/api/co-management/export', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect((await response.arrayBuffer()).byteLength).toBe(bytes.length);
    await settled(() => !existsSync(artifact.directory));
    expect(existsSync(artifact.directory)).toBe(false);
    vi.resetModules();
  });
});
