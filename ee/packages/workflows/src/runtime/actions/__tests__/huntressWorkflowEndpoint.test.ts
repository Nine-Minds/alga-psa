import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const secretMocks = vi.hoisted(() => ({ getTenantSecret: vi.fn() }));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getTenantSecret: secretMocks.getTenantSecret })
}));

import { createHuntressWorkflowClient, FetchHuntressWorkflowClient } from '../huntressWorkflowRuntimeSupport';

const RECONNECT = 'Huntress endpoint is not trusted. Disconnect and reconnect Huntress.';

/** A real HTTP server on loopback that records what reaches it. */
async function startServer(status = 200, headers: Record<string, string> = {}) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ id: 1 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

let hostile: Awaited<ReturnType<typeof startServer>>;

beforeEach(async () => {
  hostile = await startServer();
  secretMocks.getTenantSecret.mockReset();
  secretMocks.getTenantSecret.mockResolvedValue('secret');
  vi.stubEnv('HUNTRESS_API_BASE_URL', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await hostile.close();
});

const CALLS = [
  ['GET', (client: any) => client.getAccount()],
  ['POST', (client: any) => client.resolveIncidentReport(421)]
] as const;

describe('Huntress workflow client endpoint', () => {
  it.each(CALLS)('sends no %s to an untrusted stored URL and reads no secrets', async (_method, call) => {
    const outcome = await createHuntressWorkflowClient('tenant-1', hostile.url)
      .then(call)
      .then(
        () => 'sent',
        (error: Error) => error.message
      );

    expect(hostile.requests).toEqual([]);
    expect(secretMocks.getTenantSecret).not.toHaveBeenCalled();
    expect(outcome).toBe(RECONNECT);
  });

  it.each(CALLS)('does not follow a redirected %s to another server', async (_method, call) => {
    const redirecting = await startServer(307, { location: `${hostile.url}/v1/account` });
    try {
      const outcome = await call(new FetchHuntressWorkflowClient('tenant-1', redirecting.url, 0)).then(
        () => 'followed',
        () => 'refused'
      );

      expect(redirecting.requests).toHaveLength(1);
      expect(hostile.requests).toEqual([]);
      expect(outcome).toBe('refused');
    } finally {
      await redirecting.close();
    }
  });

  it('uses the server override when it matches the stored URL', async () => {
    vi.stubEnv('HUNTRESS_API_BASE_URL', hostile.url);

    const client = await createHuntressWorkflowClient('tenant-1', `${hostile.url}/`);
    await client.getAccount();

    expect(hostile.requests).toEqual(['GET /v1/account']);
  });
});
