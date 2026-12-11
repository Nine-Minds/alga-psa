import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  asset: {} as any, identity: {} as any, mapping: {} as any, extension: {} as any,
  integration: {} as any, settings: {} as any,
  filters: [] as any[], logs: [] as any[],
  startSession: vi.fn(), getSession: vi.fn(), refresh: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: {
  info: (...args: unknown[]) => h.logs.push(args),
  warn: (...args: unknown[]) => h.logs.push(args),
  error: vi.fn(),
} }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (table: string) => ({
      where: (filter: unknown) => { h.filters.push({ tenant, table, filter }); return {
        first: async () => (table === 'assets' ? h.asset
          : table === 'tenant_external_entity_mappings' ? h.identity
          : table === 'rmm_organization_mappings' ? h.mapping : h.extension),
      }; },
    }),
  }),
}));
vi.mock('../../../../lib/integrations/action1/service', () => ({
  ACTION1_PROVIDER: 'action1',
  buildAction1Client: async () => ({
    knex: {}, integration: h.integration, settings: h.settings,
    client: { regionOrigin: 'https://app.action1.com', startRemoteSession: h.startSession, getRemoteSession: h.getSession },
  }),
  refreshAction1Endpoint: h.refresh,
}));

import { Action1Error } from '../../../../lib/integrations/action1/contracts';
import {
  action1AssetDeviceActions as actions, action1ConsoleDeepLink, validateAction1RemoteUrl,
} from '../../../../lib/integrations/action1/assetDeviceActions';

const ref = { tenant: 'tenant-a', assetId: 'asset-a', deviceId: 'endpoint-1', assetName: 'SYNTHETIC PC', actorUserId: 'actor' };
const SESSION_URL = 'https://remote.action1.com/remote?id=ent~endpoint~session';

/** The URL poll waits on real timers in production; drive it from the clock. */
async function settle<T>(work: Promise<T>): Promise<T> {
  const outcome = work.then(value => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  const result = await outcome;
  if ('error' in result) throw result.error;
  return result.value;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.filters = []; h.logs = [];
  h.asset = { client_id: 'client-a', asset_type: 'workstation', name: 'SYNTHETIC PC' };
  h.identity = { external_realm_id: 'org-1' };
  h.mapping = { mapping_id: 'mapping-1', client_id: 'client-a' };
  h.extension = { os_type: 'Windows 11 Pro', os_version: '10.0.26200' };
  h.integration = { integration_id: 'integration-1', is_active: true };
  h.settings = { consoleDeepLinkFallback: false, includePatchCounts: true, softwarePerRun: 50, requestsPerMinute: 20 };
  h.startSession.mockResolvedValue({ id: 'session-1', connected: true, remote_session: SESSION_URL });
  h.getSession.mockResolvedValue({ id: 'session-1', connected: true, remote_session: SESSION_URL });
});
afterEach(() => { vi.useRealTimers(); });

describe('Action1 remote desktop availability', () => {
  it('offers the shared Remote Desktop slot for a Windows endpoint without any upstream request', async () => {
    expect(await settle(actions.remoteControlTypes!(ref))).toEqual(['splashtop']);
    expect(h.startSession).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
  });
  it.each([
    { os_type: 'macOS Sequoia 15.2', os_version: '15.2' },
    { os_type: 'Ubuntu 24.04 LTS', os_version: '24.04' },
    { os_type: null, os_version: null },
  ])('offers nothing for a non-Windows endpoint: %s', async extension => {
    h.extension = extension;
    expect(await settle(actions.remoteControlTypes!(ref))).toEqual([]);
    await expect(settle(actions.remoteControlUrl!(ref, 'splashtop'))).rejects.toThrow('Windows');
    expect(h.startSession).not.toHaveBeenCalled();
  });
  it.each(['inactive', 'missing-asset', 'missing-organization', 'moved-client', 'unmapped'])('refuses remote access for %s', async failure => {
    if (failure === 'inactive') h.integration.is_active = false;
    if (failure === 'missing-asset') h.asset = undefined;
    if (failure === 'missing-organization') h.identity = { external_realm_id: null };
    if (failure === 'moved-client') h.asset.client_id = 'client-b';
    if (failure === 'unmapped') h.mapping = { mapping_id: 'mapping-1', client_id: null };
    expect(await settle(actions.remoteControlTypes!(ref))).toEqual([]);
    await expect(settle(actions.remoteControlUrl!(ref, 'splashtop'))).rejects.toThrow();
    expect(h.startSession).not.toHaveBeenCalled();
  });
  it('reads the identity from tenant-scoped records only', async () => {
    await settle(actions.remoteControlTypes!(ref));
    expect(h.filters.every(entry => entry.tenant === 'tenant-a')).toBe(true);
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'tenant_external_entity_mappings', filter: {
      integration_type: 'action1', alga_entity_type: 'asset', alga_entity_id: 'asset-a', external_entity_id: 'endpoint-1',
    } });
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'assets', filter: {
      asset_id: 'asset-a', rmm_provider: 'action1', rmm_device_id: 'endpoint-1',
    } });
  });
  it('offers no other connection type', async () => {
    for (const type of ['shell', 'vnc', 'rdp', 'teamviewer'] as const) {
      expect(await settle(actions.remoteControlUrl!(ref, type))).toBeNull();
    }
    expect(h.startSession).not.toHaveBeenCalled();
  });
});

describe('Action1 remote session', () => {
  it('starts an assistance session and returns its URL', async () => {
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop'))).toBe(SESSION_URL);
    expect(h.startSession).toHaveBeenCalledWith('org-1', 'endpoint-1');
    expect(h.getSession).not.toHaveBeenCalled();
  });
  it('polls the session until connected is yes', async () => {
    h.startSession.mockResolvedValue({ id: 'session-1', connected: false });
    h.getSession.mockResolvedValueOnce({ id: 'session-1', connected: false })
      .mockResolvedValue({ id: 'session-1', connected: true, remote_session: SESSION_URL });
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop'))).toBe(SESSION_URL);
    expect(h.getSession).toHaveBeenCalledWith('org-1', 'endpoint-1', 'session-1');
    expect(h.getSession.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  /** A technician who waited out the poll budget gets the same landing place
   * as a refusal: the endpoint in the Action1 console, not a generic failure. */
  it('returns the console link when the session never connects', async () => {
    h.startSession.mockResolvedValue({ id: 'session-1', connected: false });
    h.getSession.mockResolvedValue({ id: 'session-1', connected: false });
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop')))
      .toBe('https://app.action1.com/console/endpoints?limit=20&from=0&org=org-1&filter=SYNTHETIC+PC');
    expect(h.logs.some(entry => String(entry[0]).includes('did not connect'))).toBe(true);
  });
  it('records who launched the session, and never the URL', async () => {
    await settle(actions.remoteControlUrl!(ref, 'splashtop'));
    const launch = h.logs.find(entry => String(entry[0]).includes('remote desktop requested'));
    expect(launch?.[1]).toMatchObject({ tenant: 'tenant-a', assetId: 'asset-a', endpointId: 'endpoint-1', organizationId: 'org-1', actorUserId: 'actor' });
    expect(JSON.stringify(h.logs)).not.toContain('remote?id=');
  });
  it('records a null actor for a launch with no signed-in user', async () => {
    await settle(actions.remoteControlUrl!({ ...ref, actorUserId: undefined }, 'splashtop'));
    expect(h.logs.find(entry => String(entry[0]).includes('remote desktop requested'))?.[1]).toMatchObject({ actorUserId: null });
  });
});

describe('Action1 remote URL validation', () => {
  const REFUSED = [
    'http://remote.action1.com/remote?id=a',
    'https://remote.evil.example/remote?id=a',
    'javascript:alert(1)',
    'https://user:pass@remote.action1.com/remote',
    'https://action1.com.evil.example/remote',
    '',
    'not a url',
  ];
  it.each(REFUSED)('refuses the session URL %s', value => {
    expect(() => validateAction1RemoteUrl(value)).toThrow('will not open');
  });
  /** A URL that is present but untrusted is refused outright rather than
   * quietly swapped for the console link, which would hide the bad answer. */
  it.each(REFUSED.filter(value => value !== ''))('never opens the untrusted session URL %s', async value => {
    h.startSession.mockResolvedValue({ id: 'session-1', connected: true, remote_session: value });
    await expect(settle(actions.remoteControlUrl!(ref, 'splashtop'))).rejects.toThrow('will not open');
  });
  /** An empty URL is indistinguishable from no URL at all, so it lands on the
   * console link like any other session that did not come up. */
  it('lands on the console link when Action1 returns an empty session URL', async () => {
    h.startSession.mockResolvedValue({ id: 'session-1', connected: true, remote_session: '' });
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop'))).toContain('/console/endpoints?');
  });
  it.each(['https://remote.action1.com/remote?id=a~b~c', 'https://app.eu.action1.com/session', 'https://action1.com/remote'])(
    'accepts the Action1 session URL %s', value => {
      expect(validateAction1RemoteUrl(value)).toContain('action1.com');
    });

  /** The emulator override is server environment only; it widens the session
   * URL check to exactly that origin and nothing else. */
  it('accepts the ACTION1_API_BASE_URL origin only while the variable is set', () => {
    const previous = process.env.ACTION1_API_BASE_URL;
    try {
      expect(() => validateAction1RemoteUrl('http://127.0.0.1:4110/remote?id=a')).toThrow('will not open');
      process.env.ACTION1_API_BASE_URL = 'http://127.0.0.1:4110';
      expect(validateAction1RemoteUrl('http://127.0.0.1:4110/remote?id=a')).toBe('http://127.0.0.1:4110/remote?id=a');
      // Still only that origin, and still never a credentialed URL.
      expect(() => validateAction1RemoteUrl('http://127.0.0.1:9999/remote')).toThrow('will not open');
      expect(() => validateAction1RemoteUrl('http://user:pass@127.0.0.1:4110/remote')).toThrow('will not open');
      // An https action1.com URL keeps working with the override set.
      expect(validateAction1RemoteUrl('https://remote.action1.com/remote?id=a')).toContain('action1.com');
    } finally {
      if (previous === undefined) delete process.env.ACTION1_API_BASE_URL;
      else process.env.ACTION1_API_BASE_URL = previous;
    }
  });
});

describe('Action1 console deep link fallback', () => {
  it('builds the console link Action1 connectors use, with the endpoint name encoded', () => {
    expect(action1ConsoleDeepLink('https://app.action1.com', 'org-1', 'SYNTHETIC PC & more'))
      .toBe('https://app.action1.com/console/endpoints?limit=20&from=0&org=org-1&filter=SYNTHETIC+PC+%26+more');
  });
  it('returns the console link instead of a session when the fallback is enabled', async () => {
    h.settings.consoleDeepLinkFallback = true;
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop')))
      .toBe('https://app.action1.com/console/endpoints?limit=20&from=0&org=org-1&filter=SYNTHETIC+PC');
    expect(h.startSession).not.toHaveBeenCalled();
  });
  it('filters on the name Action1 reported, not on a renamed asset', async () => {
    h.settings.consoleDeepLinkFallback = true;
    h.identity = { external_realm_id: 'org-1', metadata: { deviceName: 'ACTION1-PC' } };
    expect(await settle(actions.remoteControlUrl!({ ...ref, assetName: 'Renamed by a tech' }, 'splashtop')))
      .toBe('https://app.action1.com/console/endpoints?limit=20&from=0&org=org-1&filter=ACTION1-PC');
  });
  it.each([401, 403])('falls back to the console link when Action1 refuses with HTTP %s', async status => {
    h.startSession.mockRejectedValue(new Action1Error('Action1 rejected the request.', status));
    expect(await settle(actions.remoteControlUrl!(ref, 'splashtop'))).toContain('/console/endpoints?');
  });
  it('does not hide an unexpected failure behind the console link', async () => {
    h.startSession.mockRejectedValue(new Action1Error('Unable to complete the Action1 request.', 500));
    await expect(settle(actions.remoteControlUrl!(ref, 'splashtop'))).rejects.toThrow('Unable to complete');
  });
});

describe('Action1 asset refresh and unsupported actions', () => {
  it('refreshes only the stored identity', async () => {
    await settle(actions.refresh(ref));
    expect(h.refresh).toHaveBeenCalledWith('tenant-a', {
      mappingId: 'mapping-1', organizationId: 'org-1', endpointId: 'endpoint-1', assetId: 'asset-a', clientId: 'client-a',
    });
  });
  it('refuses to refresh an asset whose organization mapping no longer matches its client', async () => {
    h.mapping = { mapping_id: 'mapping-1', client_id: 'client-b' };
    await expect(settle(actions.refresh(ref))).rejects.toThrow('no longer matches');
    expect(h.refresh).not.toHaveBeenCalled();
  });
  it('offers no scripts and rejects reboot as unsupported', async () => {
    expect(actions.runScript).toBeUndefined();
    await expect(settle(actions.reboot(ref))).rejects.toThrow('not supported');
  });
});
