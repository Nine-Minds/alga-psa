/**
 * Action1's documented v3 wire contract, over real HTTP: the token grant,
 * offset paging, the endpoint projection (including the fields= gate on
 * update and vulnerability counts), installed software and the rate limit.
 *
 * Alga's own client is driven against this emulator from
 * ee/server/src/__tests__/integration/action1Emulator*.integration.test.ts;
 * importing product code here would make the Nx graph circular.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startAction1 } from './helpers';

type Harness = Awaited<ReturnType<typeof startAction1>>;
let h: Harness;

beforeAll(async () => {
  h = await startAction1();
});
afterAll(async () => {
  await h.host.stop();
});
beforeEach(async () => {
  await h.reset();
});

describe('POST /api/3.0/oauth2/token', () => {
  it('issues a 3600 second bearer for the configured credentials, in either encoding', async () => {
    const json = await h.token();
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(json.body.access_token).toEqual(expect.any(String));
    expect(json.body.refresh_token).toEqual(expect.any(String));

    // The authentication page shows form encoding; the spec declares JSON.
    const form = await fetch(`${h.vendor}/api/3.0/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'algasim-action1-client', client_secret: 'algasim-action1-secret' }).toString(),
    });
    expect(form.status).toBe(200);
    expect(((await form.json()) as { access_token: string }).access_token).toEqual(expect.any(String));
  });

  it('rejects a wrong secret with 401 and never issues a token', async () => {
    const bad = await h.token('algasim-action1-client', 'nope');
    expect(bad.status).toBe(401);
    expect(bad.body.message).toMatch(/client credentials/i);
    expect(await h.state('tokens')).toEqual([]);
  });

  it('answers 401 for a missing, unknown, revoked or expired bearer', async () => {
    expect((await h.get('/organizations', '')).status).toBe(401);
    expect((await h.get('/organizations', 'Bearer nope')).status).toBe(401);

    const bearer = await h.bearer();
    expect((await h.get('/organizations', bearer)).status).toBe(200);

    await h.action('revoke-tokens');
    expect((await h.get('/organizations', bearer)).status).toBe(401);

    const fresh = await h.bearer();
    h.host.clock.advance('2h');
    const expired = await h.get('/organizations', fresh);
    expect(expired.status).toBe(401);
    expect(expired.body.message).toMatch(/expired/i);
  });
});

describe('GET /api/3.0/organizations', () => {
  it('comes up with the default MSP dataset and pages it with from/limit', async () => {
    const bearer = await h.bearer();
    const all = await h.get('/organizations', bearer);
    expect(all.status).toBe(200);
    expect(all.body.items.length).toBeGreaterThanOrEqual(3);
    expect(all.body.total_items).toBe(all.body.items.length);
    expect(all.body.next_page).toBeUndefined();
    expect(all.body.items[0]).toMatchObject({
      id: expect.any(String),
      type: 'organization',
      name: expect.any(String),
      self: expect.stringContaining('/API/3.0/organizations/'),
    });

    const first = await h.get('/organizations?from=0&limit=2', bearer);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.limit).toBe(2);
    expect(first.body.next_page).toBe('/api/3.0/organizations?from=2&limit=2');
    const second = await h.get('/organizations?from=2&limit=2', bearer);
    expect(second.body.prev_page).toBe('/api/3.0/organizations?from=0&limit=2');
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('rejects an out-of-range limit rather than silently clamping it', async () => {
    const bearer = await h.bearer();
    expect((await h.get('/organizations?limit=5000', bearer)).status).toBe(400);
    expect((await h.get('/organizations?from=-1', bearer)).status).toBe(400);
  });

  /** Action1's real maximum `limit` is undocumented, so a server that serves
   * fewer than the requested page is a shape every consumer has to walk. */
  it('serves no more than maxPageSize however large a limit is asked for', async () => {
    await h.action('configure', { maxPageSize: 2 });
    const bearer = await h.bearer();
    const seen: string[] = [];
    let from = 0;
    for (let page = 0; page < 20; page += 1) {
      const body = (await h.get(`/organizations?from=${from}&limit=100`, bearer)).body;
      expect(body.items.length).toBeLessThanOrEqual(2);
      // The envelope reports the size actually served, not the size asked for.
      expect(body.limit).toBe(body.items.length === 2 ? 2 : body.items.length);
      seen.push(...body.items.map((organization: any) => organization.id));
      from += body.items.length;
      if (!body.next_page) break;
    }
    const total = (await h.state('organizations')).length;
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    await h.action('configure', { maxPageSize: 0 });
  });

  it('picks up a rename and drops a removed organization with its endpoints', async () => {
    const bearer = await h.bearer();
    const before = (await h.get('/organizations', bearer)).body;
    const target = before.items[0];

    await h.action('rename-organization', { organizationId: target.id, name: 'Renamed Co' });
    const renamed = (await h.get('/organizations', bearer)).body.items.find((o: any) => o.id === target.id);
    expect(renamed.name).toBe('Renamed Co');

    const removal = await h.action('remove-organization', { organizationId: target.id });
    expect(removal.endpoints).toBeGreaterThan(0);
    const after = (await h.get('/organizations', bearer)).body;
    expect(after.items.map((o: any) => o.id)).not.toContain(target.id);
    expect((await h.get(`/endpoints/managed/${target.id}`, bearer)).status).toBe(404);
  });
});

describe('GET /api/3.0/endpoints/managed', () => {
  it('serves every mapper field, Yes/No booleans and the documented date format', async () => {
    const bearer = await h.bearer();
    const organizations = (await h.get('/organizations', bearer)).body.items;
    const page = await h.get(`/endpoints/managed/${organizations[0].id}?limit=200`, bearer);
    expect(page.status).toBe(200);
    const endpoint = page.body.items[0];
    for (const field of [
      'id', 'organization_id', 'name', 'device_name', 'serial', 'manufacturer', 'OS', 'platform', 'architecture',
      'address', 'MAC', 'user', 'last_seen', 'last_boot_time', 'status', 'reboot_required', 'agent_version',
      'CPU_name', 'RAM', 'disk', 'custom', 'online_status', 'update_status', 'vulnerability_status',
    ]) {
      expect(endpoint).toHaveProperty(field);
    }
    expect(['Yes', 'No']).toContain(endpoint.reboot_required);
    expect(endpoint.last_seen).toMatch(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
  });

  it('omits missing_updates and vulnerabilities unless fields= asks for them', async () => {
    const bearer = await h.bearer();
    const plain = (await h.get('/endpoints/managed/all?limit=1', bearer)).body.items[0];
    expect(plain.missing_updates).toBeUndefined();
    expect(plain.vulnerabilities).toBeUndefined();

    const starred = (await h.get('/endpoints/managed/all?limit=1&fields=*', bearer)).body.items[0];
    expect(starred.missing_updates).toMatchObject({ critical: expect.any(Number), other: expect.any(Number) });
    expect(starred.vulnerabilities).toMatchObject({ critical: expect.any(Number), other: expect.any(Number) });

    const named = (await h.get('/endpoints/managed/all?limit=1&fields=missing_updates', bearer)).body.items[0];
    expect(named.missing_updates).toBeDefined();
    expect(named.vulnerabilities).toBeUndefined();
  });

  it('covers the four platforms and the three statuses out of the box', async () => {
    const bearer = await h.bearer();
    const items: any[] = [];
    for (let from = 0; ; from += 100) {
      const page = await h.get(`/endpoints/managed/all?from=${from}&limit=100`, bearer);
      items.push(...page.body.items);
      if (!page.body.next_page) break;
    }
    expect(items.length).toBeGreaterThanOrEqual(25);
    expect(new Set(items.map((e) => e.platform))).toEqual(new Set(['Windows', 'Windows Server', 'macOS', 'Linux']));
    expect(items.some((e) => e.status === 'Disconnected')).toBe(true);
    expect(items.some((e) => e.reboot_required === 'Yes')).toBe(true);

    await h.action('update-endpoint', { endpointId: items[0].id, patch: { status: 'Pending Uninstall' } });
    const after = (await h.get(`/endpoints/managed/all/${items[0].id}`, bearer)).body;
    expect(after.status).toBe('Pending Uninstall');
  });

  it('`all` spans every organization while an org-scoped walk does not', async () => {
    const bearer = await h.bearer();
    const organizations = (await h.get('/organizations', bearer)).body.items;
    const scoped = await h.get(`/endpoints/managed/${organizations[1].id}?limit=200`, bearer);
    expect(scoped.body.items.every((e: any) => e.organization_id === organizations[1].id)).toBe(true);
    const all = await h.get('/endpoints/managed/all?limit=200', bearer);
    expect(new Set(all.body.items.map((e: any) => e.organization_id)).size).toBe(organizations.length);
  });

  it('reflects the offline, reboot and patch controls', async () => {
    const bearer = await h.bearer();
    const endpoint = (await h.get('/endpoints/managed/all?limit=1', bearer)).body.items[0];

    await h.action('endpoint-offline', { endpointId: endpoint.id, minutesAgo: 60 * 24 * 10 });
    let read = (await h.get(`/endpoints/managed/all/${endpoint.id}?fields=*`, bearer)).body;
    expect(read.status).toBe('Disconnected');
    expect(read.online_status).toBe('WARNING');

    await h.action('endpoint-online', { endpointId: endpoint.id });
    await h.action('set-reboot-required', { endpointId: endpoint.id, rebootRequired: true });
    await h.action('set-patch-state', { endpointId: endpoint.id, missing_updates: { critical: 4, other: 1 }, vulnerabilities: { critical: 2, other: 0 } });
    read = (await h.get(`/endpoints/managed/all/${endpoint.id}?fields=*`, bearer)).body;
    expect(read).toMatchObject({
      status: 'Connected',
      online_status: 'SUCCESS',
      reboot_required: 'Yes',
      update_status: 'ERROR',
      vulnerability_status: 'ERROR',
      missing_updates: { critical: 4, other: 1 },
      vulnerabilities: { critical: 2, other: 0 },
    });

    await h.action('set-patch-state', { endpointId: endpoint.id, missing_updates: { critical: 0, other: 0 }, vulnerabilities: { critical: 0, other: 0 } });
    await h.action('set-reboot-required', { endpointId: endpoint.id, rebootRequired: false });
    read = (await h.get(`/endpoints/managed/all/${endpoint.id}?fields=*`, bearer)).body;
    expect(read).toMatchObject({ reboot_required: 'No', missing_updates: { critical: 0, other: 0 } });
  });
});

describe('GET /api/3.0/installed-software/:orgId/data/:endpointId', () => {
  it('serves display-name keyed rows and follows the software control', async () => {
    const bearer = await h.bearer();
    const endpoint = (await h.get('/endpoints/managed/all?limit=1', bearer)).body.items[0];
    const rows = await h.get(`/installed-software/${endpoint.organization_id}/data/${endpoint.id}`, bearer);
    expect(rows.status).toBe(200);
    expect(rows.body.items[0]).toMatchObject({
      Name: expect.any(String),
      Vendor: expect.any(String),
      Version: expect.any(String),
      'Install Location': expect.any(String),
      'Install Date': expect.any(String),
    });

    await h.seed('software', { endpointId: endpoint.id, rows: [{ Name: 'Notepad++', Vendor: 'Don Ho', Version: '8.7.1' }] });
    const changed = await h.get(`/installed-software/${endpoint.organization_id}/data/${endpoint.id}`, bearer);
    expect(changed.body.items).toHaveLength(1);
    expect(changed.body.items[0].Name).toBe('Notepad++');

    // The endpoint has to belong to the organization in the path.
    const other = (await h.get('/organizations', bearer)).body.items.find((o: any) => o.id !== endpoint.organization_id);
    expect((await h.get(`/installed-software/${other.id}/data/${endpoint.id}`, bearer)).status).toBe(404);
  });
});

describe('remote sessions', () => {
  it('connects after a few polls and then hands out the session URL', async () => {
    const bearer = await h.bearer();
    const windows = (await h.get('/endpoints/managed/all?limit=200', bearer)).body.items
      .find((e: any) => e.platform === 'Windows');

    const created = await h.post(`/endpoints/managed/${windows.organization_id}/${windows.id}/remote-sessions`, bearer, {
      connection_type: 'assistance',
      current_ip: '203.0.113.7',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ connected: 'no', connection_type: 'assistance', endpoint_name: windows.name });
    expect(created.body.remote_session).toBeUndefined();

    const path = `/endpoints/managed/${windows.organization_id}/${windows.id}/remote-sessions/${created.body.id}`;
    expect((await h.get(path, bearer)).body.connected).toBe('no');
    const connected = (await h.get(path, bearer)).body;
    expect(connected.connected).toBe('yes');
    expect(connected.remote_session).toMatch(/^https:\/\/remote\.action1\.com\/remote\?id=/);
  });

  it('refuses Mac and Linux endpoints, as the product documentation states', async () => {
    const bearer = await h.bearer();
    const mac = (await h.get('/endpoints/managed/all?limit=200', bearer)).body.items.find((e: any) => e.platform === 'macOS');
    const refused = await h.post(`/endpoints/managed/${mac.organization_id}/${mac.id}/remote-sessions`, bearer, {});
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/Windows endpoints only/i);
  });

  it('never connects while remote-session-stuck is armed, and 403s while refused', async () => {
    const bearer = await h.bearer();
    const windows = (await h.get('/endpoints/managed/all?limit=200', bearer)).body.items.find((e: any) => e.platform === 'Windows');

    await h.arm('remote-session-stuck');
    const stuck = await h.post(`/endpoints/managed/${windows.organization_id}/${windows.id}/remote-sessions`, bearer, {});
    const path = `/endpoints/managed/${windows.organization_id}/${windows.id}/remote-sessions/${stuck.body.id}`;
    for (let poll = 0; poll < 5; poll += 1) expect((await h.get(path, bearer)).body.connected).toBe('no');
    await h.disarm('remote-session-stuck');

    await h.arm('remote-session-refused', { status: 403, message: 'ETP blocked this remote session.' });
    const refused = await h.post(`/endpoints/managed/${windows.organization_id}/${windows.id}/remote-sessions`, bearer, {});
    expect(refused.status).toBe(403);
    expect(refused.body.message).toMatch(/ETP/);
  });
});

describe('automations (ETP)', () => {
  it('refuses an unsigned automation the way an ETP tenant does, and accepts a signed one', async () => {
    const bearer = await h.bearer();
    const organization = (await h.get('/organizations', bearer)).body.items[0];
    const unsigned = await h.post(`/automations/instances/${organization.id}`, bearer, { template_id: 'reboot' });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.code).toBe('ETP_SIGNATURE_REQUIRED');

    const signed = await h.post(`/automations/instances/${organization.id}`, bearer, {
      template_id: 'reboot',
      configuration: {},
      signatures: [{ key_id: 'admin', signature: 'ed25519' }],
    });
    expect(signed.status).toBe(201);
    expect(await h.state('automations')).toHaveLength(1);
  });
});

describe('faults', () => {
  it('answers 429 with retry_after past the configured requests-per-minute ceiling', async () => {
    await h.action('configure', { requestsPerMinute: 3, retryAfterSeconds: 7 });
    const first = await h.token();
    expect(first.status).toBe(200);
    const bearer = `Bearer ${first.body.access_token}`;
    expect((await h.get('/organizations', bearer)).status).toBe(200);
    expect((await h.get('/organizations', bearer)).status).toBe(200);
    const limited = await h.get('/organizations', bearer);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('7');
    expect(limited.body.details.retry_after).toBe(7);

    // The window is a minute wide on the virtual clock.
    h.host.clock.advance('2m');
    expect((await h.get('/organizations', bearer)).status).toBe(200);
  });

  it('operation-fault, slow-listing, drift, duplicates and a malformed page', async () => {
    const bearer = await h.bearer();

    await h.arm('operation-fault', { operation: 'GET /organizations', status: 503, message: 'Service Unavailable', remaining: 1 });
    expect((await h.get('/organizations', bearer)).status).toBe(503);
    expect((await h.get('/organizations', bearer)).status).toBe(200);

    await h.arm('total-items-drift', { by: 5 });
    const drifted = await h.get('/endpoints/managed/all?from=100&limit=100', bearer);
    expect(drifted.body.total_items).toBeGreaterThan((await h.get('/endpoints/managed/all?from=0&limit=100', bearer)).body.total_items);
    await h.disarm('total-items-drift');

    await h.arm('duplicate-ids');
    const second = await h.get('/endpoints/managed/all?from=2&limit=2', bearer);
    expect(second.body.items[1].id).toBe(second.body.items[0].id);
    await h.disarm('duplicate-ids');

    await h.arm('malformed-page');
    expect((await h.get('/organizations', bearer)).body.items).toBe('not-an-array');
    await h.disarm('malformed-page');

    await h.arm('slow-listing', { ms: 120 });
    const started = Date.now();
    await h.get('/organizations', bearer);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await h.disarm('slow-listing');

    await h.arm('rate-limit', { remaining: 1, retryAfterSeconds: 2 });
    const limited = await h.get('/organizations', bearer);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('2');
  });

  it('answers 501 for the v3 surface the emulator does not model', async () => {
    const bearer = await h.bearer();
    const unsupported = await h.get('/vulnerabilities/all', bearer);
    expect(unsupported.status).toBe(501);
    expect(unsupported.body.code).toBe('EmulatorUnsupportedOperation');
  });
});
