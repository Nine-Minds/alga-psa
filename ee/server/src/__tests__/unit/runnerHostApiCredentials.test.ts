import * as fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleInternalClientsInstallRequest } from '@ee/lib/extensions/clientsInternalApi';
import { handleInternalInvoicingInstallRequest } from '@ee/lib/extensions/invoicingInternalApi';
import { handleInternalServicesInstallRequest } from '@ee/lib/extensions/servicesInternalApi';

vi.mock('node:fs', async (importOriginal: () => Promise<typeof import('node:fs')>) => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});
vi.mock('@ee/lib/extensions/installConfig', () => ({
  getInstallConfigByInstallId: vi.fn().mockResolvedValue(null),
}));
vi.mock('@ee/lib/extensions/clientReadService', () => ({}));
vi.mock('@ee/lib/extensions/serviceReadService', () => ({}));
vi.mock('@ee/lib/extensions/invoicingHostApi', () => ({}));

describe('runner host API credentials', () => {
  afterEach(() => {
    vi.mocked(fs.readFileSync).mockClear();
    vi.unstubAllEnvs();
  });

  it.each([
    ['clients', handleInternalClientsInstallRequest, 'list'],
    ['services', handleInternalServicesInstallRequest, 'list'],
    ['invoicing', handleInternalInvoicingInstallRequest, 'createManualInvoice'],
  ] as const)('accepts a file-only runner token for %s and honors higher-priority credentials', async (_name, handle, operation) => {
    vi.stubEnv('RUNNER_SERVICE_TOKEN', undefined);
    vi.stubEnv('RUNNER_STORAGE_API_TOKEN', undefined);
    const readFile = vi.mocked(fs.readFileSync).mockReturnValueOnce('file-runner-token\n');
    const status = async (token: string) => (await handle({
      installId: 'missing-install',
      headers: new Headers({ 'x-runner-auth': token }),
      body: { operation },
    })).status;

    expect(await status('file-runner-token')).toBe(404);
    expect(readFile).toHaveBeenCalledWith('/run/secrets/runner_service_token', 'utf8');

    readFile.mockClear();
    vi.stubEnv('RUNNER_SERVICE_TOKEN', 'env-runner-token');
    expect(await status('env-runner-token')).toBe(404);
    expect(await status('file-runner-token')).toBe(401);
    vi.stubEnv('RUNNER_STORAGE_API_TOKEN', 'storage-test-token');
    expect(await status('storage-test-token')).toBe(404);
    expect(await status('env-runner-token')).toBe(401);
    expect(readFile).not.toHaveBeenCalled();
  });
});
