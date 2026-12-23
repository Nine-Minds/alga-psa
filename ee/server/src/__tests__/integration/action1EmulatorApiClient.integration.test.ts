/**
 * Alga's real Action1ApiClient and mappers against the algasim Action1
 * emulator, over HTTP.
 *
 * The emulator package knows nothing about the product — an import of
 * ee/server from packages/emulators/action1 would make the Nx project graph
 * circular — so the consumer-side check lives here: the client-credentials
 * grant and its cache, the 401 retry, from/limit paging and the three ways the
 * client refuses an untrustworthy walk, the `fields=` gate on update and
 * vulnerability counts, software, remote sessions, the documented 429 and the
 * sanitized surface of a 5xx. The vendor wire contract itself is covered by
 * packages/emulators/action1/tests/rest.test.ts.
 *
 * Requests reach the emulator through a recording proxy, so the query strings
 * the client builds are asserted directly (the host request journal
 * deliberately omits query strings).
 */

import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import action1, { type Action1EmulatorCore } from '@alga-psa/emulator-action1';
import { Action1ApiClient } from '../../lib/integrations/action1/action1ApiClient';
import { Action1Error } from '../../lib/integrations/action1/contracts';
import { mapAction1Endpoint } from '../../lib/integrations/action1/mappers';
import { validateAction1RemoteUrl } from '../../lib/integrations/action1/assetDeviceActions';

const CLIENT_ID = 'algasim-action1-client';
const CLIENT_SECRET = 'algasim-action1-secret';
/** The client clamps to 5–30; 30 keeps the suite's wall time down while still
 * exercising the real spacing. */
const RPM = 30;
const TEST_TIMEOUT = 120_000;

let host: EmulatorHost;
let control: string;
let vendor: string;
let core: Action1EmulatorCore;
let proxy: { url: string; requests: string[]; close: () => Promise<void> };
let previousBaseUrl: string | undefined;

async function callControl(kind: 'seed' | 'actions', name: string, params: unknown = {}) {
  const response = await fetch(`${control}/control/action1/${kind}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  const json = (await response.json()) as { ok: boolean; result?: any; error?: string };
  if (!json.ok) throw new Error(`${kind}/${name} failed: ${json.error}`);
  return json.result;
}

const seed = (name: string, params?: unknown) => callControl('seed', name, params);
const action = (name: string, params?: unknown) => callControl('actions', name, params);

async function arm(name: string, params: unknown = {}) {
  const response = await fetch(`${control}/control/action1/faults/${name}/arm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (response.status !== 200) throw new Error(`arm ${name} failed: ${await response.text()}`);
}

async function disarm(name: string) {
  await fetch(`${control}/control/action1/faults/${name}/disarm`, { method: 'POST' });
}

/** Records every request URL and forwards method, auth, content type and body. */
async function startRecordingProxy(target: string) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const upstream = await fetch(`${target}${req.url}`, {
          method: req.method,
          headers: {
            authorization: String(req.headers.authorization ?? ''),
            accept: 'application/json',
            ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
          },
          ...(body.length ? { body } : {}),
        });
        const text = await upstream.text();
        const retryAfter = upstream.headers.get('retry-after');
        res.writeHead(upstream.status, {
          'content-type': 'application/json',
          ...(retryAfter ? { 'retry-after': retryAfter } : {}),
        });
        res.end(text);
        // The timeout case deliberately abandons a slow listing, so the
        // client socket is gone by the time the answer arrives.
      })().catch(() => res.destroy());
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** A fresh client per operation, as every server action builds one. */
function client(clientId = CLIENT_ID, clientSecret = CLIENT_SECRET) {
  return new Action1ApiClient({ region: 'na', clientId, clientSecret, requestsPerMinute: RPM });
}

const vendorRequests = () => proxy.requests.filter(url => !url.includes('/oauth2/token'));
const tokenRequests = () => proxy.requests.filter(url => url.includes('/oauth2/token'));

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [action1], controlPort: 0, ports: { action1: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}`;
  vendor = `http://127.0.0.1:${started.ports.action1}`;
  core = host.instance('action1').core as Action1EmulatorCore;
  proxy = await startRecordingProxy(vendor);
  previousBaseUrl = process.env.ACTION1_API_BASE_URL;
  // The deployment-level override is what lets the fixed-host client reach a
  // local emulator at all.
  process.env.ACTION1_API_BASE_URL = proxy.url;
});

afterAll(async () => {
  if (previousBaseUrl === undefined) delete process.env.ACTION1_API_BASE_URL;
  else process.env.ACTION1_API_BASE_URL = previousBaseUrl;
  await proxy.close();
  await host.stop();
});

beforeEach(async () => {
  await fetch(`${control}/control/action1/reset`, { method: 'POST' });
  proxy.requests.length = 0;
});

afterEach(async () => {
  for (const fault of ['operation-fault', 'rate-limit', 'slow-listing', 'total-items-drift',
    'duplicate-ids', 'malformed-page', 'remote-session-stuck', 'remote-session-refused']) {
    await disarm(fault);
  }
});

describe('Action1 bearer token against the emulator', () => {
  it('caches one documented 3600s token across calls', { timeout: TEST_TIMEOUT }, async () => {
    const api = client();
    await api.listOrganizations({ limit: 1 });
    await api.listOrganizations({ limit: 1 });
    expect(tokenRequests()).toHaveLength(1);
    expect(core.tokens.size).toBe(1);
  });

  it('refreshes before expiry rather than waiting for the 401', { timeout: TEST_TIMEOUT }, async () => {
    // The client keeps a 60 second margin; a 61 second token is therefore
    // stale again a second after it was minted, and the throttle guarantees
    // the next call lands later than that.
    await action('configure', { tokenTtlSeconds: 61 });
    const api = client();
    await api.listOrganizations({ limit: 1 });
    await api.listOrganizations({ limit: 1 });
    expect(tokenRequests()).toHaveLength(2);
    // Two fresh tokens, no 401 in between: the client never sent the stale one.
    expect(vendorRequests()).toHaveLength(2);
    await action('configure', { tokenTtlSeconds: 3600 });
  });

  it('rejects a wrong secret cleanly, without leaking it', { timeout: TEST_TIMEOUT }, async () => {
    const failure = await client(CLIENT_ID, 'not-the-secret').listOrganizations({ limit: 1 }).catch(error => error);
    expect(failure).toBeInstanceOf(Action1Error);
    expect(failure.message).toMatch(/rejected the client ID or secret/);
    expect(JSON.stringify(failure)).not.toContain('not-the-secret');
    expect(vendorRequests()).toHaveLength(0);
  });

  it('drops only the revoked token and retries the call once', { timeout: TEST_TIMEOUT }, async () => {
    const api = client();
    await api.listOrganizations({ limit: 1 });
    expect(tokenRequests()).toHaveLength(1);

    await action('revoke-tokens');
    // One 401, one fresh token, one successful retry — not a failure.
    const organizations = await api.listOrganizations({ limit: 1 });
    expect(organizations).toHaveLength(1);
    expect(tokenRequests()).toHaveLength(2);

    // A second 401 in the same call is an authentication error, not a loop.
    await arm('operation-fault', { operation: 'GET /organizations', status: 401, message: 'nope', remaining: 5 });
    await expect(api.listOrganizations({ limit: 1 })).rejects.toThrow(/Action1 rejected the request/);
  });
});

describe('Action1 organizations against the emulator', () => {
  it('walks every page of the default dataset with from/limit', { timeout: TEST_TIMEOUT }, async () => {
    const organizations = await client().listOrganizations();
    expect(organizations.length).toBeGreaterThanOrEqual(4);
    expect(organizations.map(organization => organization.name)).toContain('Rabbit Hole Logistics');
    expect(vendorRequests()).toEqual(['/api/3.0/organizations?from=0&limit=100']);
  });

  it('pages a walk larger than one page and keeps every id once', { timeout: TEST_TIMEOUT }, async () => {
    await seed('organization', { name: 'Paged Co', count: 150 });
    const organizations = await client().listOrganizations();
    expect(organizations).toHaveLength(154);
    expect(new Set(organizations.map(organization => organization.id)).size).toBe(154);
    expect(vendorRequests()).toEqual([
      '/api/3.0/organizations?from=0&limit=100',
      '/api/3.0/organizations?from=100&limit=100',
    ]);
  });

  /**
   * Action1's real maximum `limit` is an open question, so the emulator can
   * serve a page shorter than the one asked for. The walk has to advance by
   * what arrived: advancing by the requested limit would re-read the same
   * window and reject the listing as incomplete on every run.
   */
  it('walks a listing served in short pages and still returns every item', { timeout: TEST_TIMEOUT }, async () => {
    await seed('organization', { name: 'Short Page Co', count: 20 });
    const expected = core.organizations.size;
    await action('configure', { maxPageSize: 7 });
    try {
      const organizations = await client().listOrganizations();
      expect(organizations).toHaveLength(expected);
      expect(new Set(organizations.map(organization => organization.id)).size).toBe(expected);
      // from advances 7 at a time even though every request asked for 100.
      expect(vendorRequests()).toEqual(
        Array.from({ length: Math.ceil(expected / 7) }, (_, page) => `/api/3.0/organizations?from=${page * 7}&limit=100`),
      );
    } finally {
      await action('configure', { maxPageSize: 0 });
    }
  });

  it('picks up a rename and loses a removed organization', { timeout: TEST_TIMEOUT }, async () => {
    const before = await client().listOrganizations();
    const target = before[0];
    await action('rename-organization', { organizationId: target.id, name: 'Renamed Co' });
    await action('remove-organization', { organizationId: before[1].id });

    const after = await client().listOrganizations();
    expect(after.find(organization => organization.id === target.id)?.name).toBe('Renamed Co');
    expect(after.map(organization => organization.id)).not.toContain(before[1].id);
  });
});

describe('Action1 endpoint listing against the emulator', () => {
  it('maps every PRD field off a real wire payload', { timeout: TEST_TIMEOUT }, async () => {
    const organizations = await client().listOrganizations({ limit: 1 });
    const endpoints = await client().listEndpoints(organizations[0].id, { includePatchCounts: true });
    const windows = endpoints.find(endpoint => /Windows 11/.test(endpoint.OS ?? ''))!;
    const snapshot = mapAction1Endpoint(windows, 'integration-a', {
      organizationId: organizations[0].id, includePatchCounts: true,
    });
    expect(snapshot).toMatchObject({
      provider: 'action1',
      externalDeviceId: windows.id,
      externalScopeId: organizations[0].id,
      displayName: windows.name,
      serialNumber: windows.serial,
      assetType: 'workstation',
      agentStatus: 'online',
      lifecycleState: 'active',
    });
    expect(snapshot.lastSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(snapshot.extension).toMatchObject({
      manufacturer: windows.manufacturer,
      osType: 'Windows',
      lanIp: windows.address,
      currentUser: windows.user,
      agentVersion: windows.agent_version,
      cpuModel: windows.CPU_name,
    });
    expect(snapshot.extension?.ramGb).toBeGreaterThan(0);
    expect(snapshot.extension?.systemInfo).toMatchObject({ mac: windows.MAC, rebootRequired: windows.reboot_required });
  });

  it('classifies the four platforms and the three statuses the emulator serves', { timeout: TEST_TIMEOUT }, async () => {
    const endpoints = await client().listEndpoints('all');
    const types = new Map(endpoints.map(endpoint => [endpoint.platform, mapAction1Endpoint(endpoint, 'i').assetType]));
    expect(types.get('Windows Server')).toBe('server');
    expect(types.get('Windows')).toBe('workstation');
    expect(types.get('macOS')).toBe('workstation');
    expect(types.get('Linux')).toBe('unknown');

    const offline = endpoints.find(endpoint => endpoint.status === 'Disconnected')!;
    expect(mapAction1Endpoint(offline, 'i')).toMatchObject({ agentStatus: 'offline', lifecycleState: 'offline' });
    await action('update-endpoint', { endpointId: offline.id, patch: { status: 'Pending Uninstall' } });
    const pending = await client().getEndpoint(offline.organization_id!, offline.id);
    expect(mapAction1Endpoint(pending, 'i')).toMatchObject({ agentStatus: 'offline', lifecycleState: 'offline' });
  });

  it('asks for update and vulnerability counts only when patch counts are on', { timeout: TEST_TIMEOUT }, async () => {
    const withCounts = await client().listEndpoints('all', { includePatchCounts: true });
    expect(vendorRequests()[0]).toBe('/api/3.0/endpoints/managed/all?fields=*&from=0&limit=100');
    expect(withCounts.some(endpoint => (endpoint.missing_updates?.critical ?? 0) > 0)).toBe(true);
    const mapped = mapAction1Endpoint(
      withCounts.find(endpoint => (endpoint.missing_updates?.critical ?? 0) > 0)!, 'i', { includePatchCounts: true });
    expect(mapped.extension?.pendingPatches).toBeGreaterThan(0);

    proxy.requests.length = 0;
    const without = await client().listEndpoints('all');
    expect(vendorRequests()[0]).toBe('/api/3.0/endpoints/managed/all?from=0&limit=100');
    expect(without.every(endpoint => endpoint.missing_updates === undefined)).toBe(true);
    expect(mapAction1Endpoint(without[0], 'i').extension?.pendingPatches).toBeUndefined();
  });

  it('refuses a drifting, duplicated or malformed walk rather than returning part of it', { timeout: TEST_TIMEOUT }, async () => {
    // One page is never enough to notice drift or a repeat, so make the walk
    // span two pages.
    const organizations = await client().listOrganizations({ limit: 1 });
    await seed('endpoint', { organization_id: organizations[0].id, name: 'EXTRA-001', count: 1 });
    for (let index = 0; index < 90; index += 1) {
      await seed('endpoint', { organization_id: organizations[0].id, name: `BULK-${index}` });
    }

    await arm('total-items-drift', { by: 3 });
    await expect(client().listEndpoints('all')).rejects.toThrow(/changed its item count/);
    await disarm('total-items-drift');

    await arm('duplicate-ids');
    await expect(client().listEndpoints('all')).rejects.toThrow(/repeated an item/);
    await disarm('duplicate-ids');

    await arm('malformed-page');
    await expect(client().listEndpoints('all')).rejects.toThrow(/could not read/);
    await disarm('malformed-page');

    // …and the same walk succeeds once the fault is gone.
    await expect(client().listEndpoints('all')).resolves.toHaveLength(core.endpoints.size);
  });
});

describe('Action1 installed software against the emulator', () => {
  it('reads the display-name keyed rows for one endpoint', { timeout: TEST_TIMEOUT }, async () => {
    const endpoints = await client().listEndpoints('all');
    const target = endpoints.find(endpoint => endpoint.platform === 'Windows')!;
    const rows = await client().getInstalledSoftware(target.organization_id!, target.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ Name: expect.any(String), Vendor: expect.any(String), Version: expect.any(String) });

    await seed('software', { endpointId: target.id, rows: [{ Name: 'Notepad++', Vendor: 'Don Ho', Version: '8.7.1' }] });
    const changed = await client().getInstalledSoftware(target.organization_id!, target.id);
    expect(changed.map(row => row.Name)).toEqual(['Notepad++']);
  });
});

describe('Action1 remote sessions against the emulator', () => {
  it('starts a session, polls it to connected and hands back an acceptable URL', { timeout: TEST_TIMEOUT }, async () => {
    const api = client();
    const endpoints = await api.listEndpoints('all');
    const windows = endpoints.find(endpoint => endpoint.platform === 'Windows')!;

    const started = await api.startRemoteSession(windows.organization_id!, windows.id);
    expect(started.connected).toBe(false);
    expect(started.remote_session).toBeUndefined();

    let session = started;
    for (let poll = 0; poll < 4 && !session.connected; poll += 1) {
      session = await api.getRemoteSession(windows.organization_id!, windows.id, started.id!);
    }
    expect(session.connected).toBe(true);
    // The emulator hands out the documented https remote.action1.com form, so
    // the production host rule accepts it unchanged.
    expect(validateAction1RemoteUrl(session.remote_session)).toMatch(/^https:\/\/remote\.action1\.com\/remote\?id=/);
  });

  it('never connects a stuck session and surfaces an ETP refusal as a 403', { timeout: TEST_TIMEOUT }, async () => {
    const api = client();
    const windows = (await api.listEndpoints('all')).find(endpoint => endpoint.platform === 'Windows')!;

    await arm('remote-session-stuck');
    const stuck = await api.startRemoteSession(windows.organization_id!, windows.id);
    for (let poll = 0; poll < 3; poll += 1) {
      expect((await api.getRemoteSession(windows.organization_id!, windows.id, stuck.id!)).connected).toBe(false);
    }
    await disarm('remote-session-stuck');

    await arm('remote-session-refused', { status: 403, message: 'ETP blocked this remote session.' });
    const refused = await api.startRemoteSession(windows.organization_id!, windows.id).catch(error => error);
    expect(refused).toBeInstanceOf(Action1Error);
    // 403 is what drives the console deep-link fallback in assetDeviceActions.
    expect(refused.status).toBe(403);
    expect(refused.message).not.toContain('ETP blocked');
  });
});

describe('Action1 rate limiting and errors against the emulator', () => {
  it('waits out a 429 retry_after on a listing and completes it', { timeout: TEST_TIMEOUT }, async () => {
    const api = client();
    await api.listOrganizations({ limit: 1 });
    proxy.requests.length = 0;

    await arm('rate-limit', { remaining: 2, retryAfterSeconds: 1 });
    const started = Date.now();
    const organizations = await api.listOrganizations({ limit: 1 });
    expect(organizations).toHaveLength(1);
    // Two 429s at one second each, honoured rather than failed.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
    expect(vendorRequests()).toHaveLength(3);
  });

  it('waits out a 429 on the token grant too, since the limit counts every path', { timeout: TEST_TIMEOUT }, async () => {
    await arm('rate-limit', { remaining: 1, retryAfterSeconds: 1 });
    const organizations = await client().listOrganizations({ limit: 1 });
    expect(organizations).toHaveLength(1);
    expect(tokenRequests()).toHaveLength(2);
  });

  it('keeps the request rate under the configured ceiling', { timeout: TEST_TIMEOUT }, async () => {
    // The emulator answers 429 past 3 requests a minute of its own; the
    // client's 30/minute spacing is what has to keep it below that.
    await action('configure', { requestsPerMinute: 3, retryAfterSeconds: 1 });
    const api = client();
    const started = Date.now();
    // Token + two listings = three requests, exactly the emulator's ceiling.
    await api.listOrganizations({ limit: 1 });
    await api.listOrganizations({ limit: 1 });
    const elapsed = Date.now() - started;
    // 30/minute is one request every two seconds; three requests therefore
    // cannot finish faster than two gaps.
    expect(elapsed).toBeGreaterThanOrEqual(4000);
    expect(api.requestsPerMinute).toBe(30);
    await action('configure', { requestsPerMinute: 0 });
  });

  it('sanitizes a 5xx and a timeout, leaking no credential, token or path', { timeout: TEST_TIMEOUT }, async () => {
    await arm('operation-fault', { operation: 'GET /organizations', status: 503, message: 'upstream exploded at /secret/path' });
    const failure = await client().listOrganizations({ limit: 1 }).catch(error => error);
    expect(failure).toBeInstanceOf(Action1Error);
    expect(failure.message).toBe('Unable to complete the Action1 request. Check the connection and try again.');
    expect(failure.status).toBe(503);
    const serialized = `${failure.message} ${failure.stack ?? ''}`;
    expect(serialized).not.toContain(CLIENT_SECRET);
    expect(serialized).not.toContain('upstream exploded');
    await disarm('operation-fault');

    // A listing slower than the client's request timeout is the same surface.
    await arm('slow-listing', { ms: 2000 });
    const slowClient = new Action1ApiClient({
      region: 'na', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, requestsPerMinute: RPM,
    });
    // Shrink the deadline rather than wait 30 seconds for the real one.
    (slowClient as unknown as { http: { defaults: { timeout: number } } }).http.defaults.timeout = 250;
    const timedOut = await slowClient.listOrganizations({ limit: 1 }).catch(error => error);
    expect(timedOut).toBeInstanceOf(Action1Error);
    expect(timedOut.message).toBe('Unable to complete the Action1 request. Check the connection and try again.');
    await disarm('slow-listing');
  });
});
