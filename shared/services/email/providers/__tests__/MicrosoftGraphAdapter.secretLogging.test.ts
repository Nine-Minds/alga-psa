import { format } from 'node:util';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('../../../../db/admin', () => ({ getAdminConnection: vi.fn() }));

import { MicrosoftGraphAdapter } from '../MicrosoftGraphAdapter';

const ACCESS_TOKEN = 'dummy-graph-access-token-52ab10';
const REFRESH_TOKEN = 'dummy-graph-refresh-token-8cf3d7';
const CLIENT_SECRET = 'dummy-graph-client-secret-0d9e44';

let server: Server;
let authorizationHeaders: (string | undefined)[] = [];
let previousBaseUrl: string | undefined;
let lines: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    authorizationHeaders.push(req.headers.authorization);
    res.writeHead(403, { 'Content-Type': 'application/json', 'request-id': 'graph-request-1' });
    res.end(JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  previousBaseUrl = process.env.MICROSOFT_GRAPH_BASE_URL;
  process.env.MICROSOFT_GRAPH_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1.0`;
});

afterAll(async () => {
  if (previousBaseUrl === undefined) delete process.env.MICROSOFT_GRAPH_BASE_URL;
  else process.env.MICROSOFT_GRAPH_BASE_URL = previousBaseUrl;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  lines = [];
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function') continue;
    vi.spyOn(console, method as 'log').mockImplementation((...args: unknown[]) => {
      lines.push(format(...args));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Microsoft Graph adapter secret logging', () => {
  it('T4: a 403 from getMessageDetails keeps diagnostics and drops the request', async () => {
    const adapter = new MicrosoftGraphAdapter({
      id: 'provider-graph-logging',
      tenant: 'tenant-graph-logging',
      name: 'Graph logging',
      provider_type: 'microsoft',
      mailbox: 'inbox@example.com',
      folder_to_monitor: 'Inbox',
      active: true,
      webhook_notification_url: '',
      connection_status: 'connected',
      provider_config: {
        client_id: 'dummy-client-id',
        client_secret: CLIENT_SECRET,
        access_token: ACCESS_TOKEN,
        refresh_token: REFRESH_TOKEN,
        token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    } as any);
    (adapter as any).accessToken = ACCESS_TOKEN;
    (adapter as any).tokenExpiresAt = new Date(Date.now() + 3_600_000);

    const failure: any = await adapter.getMessageDetails('message-1').then(
      () => undefined,
      (error) => error,
    );

    expect(authorizationHeaders).toContain(`Bearer ${ACCESS_TOKEN}`);
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('ErrorAccessDenied');
    expect(failure.requestId).toBe('graph-request-1');
    expect(failure.responseBody.error.code).toBe('ErrorAccessDenied');
    const output = lines.join('\n');
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET]) expect(output).not.toContain(secret);
    expect(output).toContain('getMessageDetails');
    expect(output).toContain('ErrorAccessDenied');
    expect(output).toContain('graph-request-1');
    expect(output).toContain('Request failed with status code 403');
    expect(output).toMatch(/status: 403/);
  });
});
