import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Subscription lifecycle for `communications/callRecords`. Without a live
 * subscription no call is ever journaled, and a subscription silently expires
 * after 60h — so create, renew and the 404-recreate path all get held to the
 * stored state they leave behind.
 */
const hoisted = vi.hoisted(() => {
  const providers: any[] = [];

  const createQuery = () => {
    const predicates: Array<(row: any) => boolean> = [];
    const filtered = () => providers.filter((row) => predicates.every((fn) => fn(row)));
    const query: any = {
      where(conditions: Record<string, unknown>) {
        predicates.push((row) => Object.entries(conditions)
          .every(([key, value]) => row[key.split('.').pop()!] === value));
        return query;
      },
      async first() {
        const [row] = filtered();
        return row ? { ...row } : undefined;
      },
      async update(values: Record<string, unknown>) {
        const rows = filtered();
        rows.forEach((row) => Object.assign(row, values));
        return rows.length;
      },
    };
    return query;
  };

  const knexMock: any = () => createQuery();
  knexMock.fn = { now: () => 'now()' };

  return {
    providers,
    knexMock,
    graphConfig: {
      value: {
        microsoftTenantId: 'contoso.onmicrosoft.com',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      } as Record<string, string> | null,
    },
  };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  tenantDb: (conn: any, tenant: string) => ({
    table: () => conn().where({ tenant }),
  }),
}));

vi.mock('../../graphAuth', () => ({
  fetchMicrosoftGraphAppToken: vi.fn(async () => 'app-token'),
}));

vi.mock('../../meetings/meetingConfig', () => ({
  resolveTeamsMeetingGraphConfig: vi.fn(async () => hoisted.graphConfig.value),
}));

import { fetchMicrosoftGraphAppToken } from '../../graphAuth';
import {
  buildTelephonyClientState,
  extractCallRecordIdFromResource,
  parseTelephonyClientState,
  renewTelephonyCallSubscriptions,
  resolveCallRecordIdFromNotification,
  TEAMS_CALL_RECORDS_RESOURCE,
} from '../callSubscriptions';

const TENANT = 'tenant-1';
// Microsoft's body for a client-credentials request a Conditional Access policy refused.
const CONDITIONAL_ACCESS_ERROR = 'Failed to acquire Teams Graph token (400): {"error":"invalid_grant",'
  + '"error_description":"AADSTS53003: Access has been blocked by Conditional Access policies.","error_codes":[53003],'
  + '"claims":"{\\"access_token\\":{\\"capolids\\":{\\"essential\\":true,\\"values\\":[\\"3d79d567-88b8-4901-ae54-01418818a0e8\\"]}}}"}';
const HOUR = 60 * 60 * 1000;

interface TelephonyProviderRow {
  tenant: string;
  provider_id: string;
  provider: string;
  status: string;
  subscription_id: string | null;
  subscription_expires_at: string | null;
  webhook_secret: string | null;
  last_error: string | null;
}

function seedProvider(overrides: Partial<TelephonyProviderRow> = {}): TelephonyProviderRow {
  const row: TelephonyProviderRow = {
    tenant: TENANT,
    provider_id: 'provider-1',
    provider: 'teams-phone',
    status: 'active',
    subscription_id: null,
    subscription_expires_at: null,
    webhook_secret: null,
    last_error: null,
    ...overrides,
  };
  hoisted.providers.push(row);
  return row;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('renewTelephonyCallSubscriptions', () => {
  const previousMode = process.env.TEAMS_EMULATOR_MODE;
  const previousBaseUrl = process.env.MICROSOFT_GRAPH_BASE_URL;
  const previousWebhookUrl = process.env.TELEPHONY_CALLS_WEBHOOK_URL;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    hoisted.providers.length = 0;
    hoisted.graphConfig.value = {
      microsoftTenantId: 'contoso.onmicrosoft.com',
      clientId: 'client-id',
      clientSecret: 'client-secret',
    };
    process.env.TEAMS_EMULATOR_MODE = 'true';
    process.env.MICROSOFT_GRAPH_BASE_URL = 'http://localhost:4010/v1.0';
    process.env.TELEPHONY_CALLS_WEBHOOK_URL = 'http://localhost:3000/api/telephony/webhooks/teams-calls';
    fetchMock = vi.fn(async () => jsonResponse({
      id: 'graph-subscription-1',
      expirationDateTime: new Date(Date.now() + 60 * HOUR).toISOString(),
    }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env.TEAMS_EMULATOR_MODE = previousMode;
    process.env.MICROSOFT_GRAPH_BASE_URL = previousBaseUrl;
    process.env.TELEPHONY_CALLS_WEBHOOK_URL = previousWebhookUrl;
  });

  it('T032: creating a subscription stores its id, expiry and clientState secret', async () => {
    const row = seedProvider();

    const [result] = await renewTelephonyCallSubscriptions({ tenantId: TENANT });

    expect(result).toMatchObject({ provider: 'teams-phone', subscriptionId: 'graph-subscription-1', action: 'created' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:4010/v1.0/subscriptions');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      resource: TEAMS_CALL_RECORDS_RESOURCE,
      changeType: 'created,updated',
      notificationUrl: 'http://localhost:3000/api/telephony/webhooks/teams-calls',
    });

    // The secret minted for this tenant is what the webhook later verifies.
    expect(row.webhook_secret).toMatch(/^[0-9a-f]{32}$/);
    expect(body.clientState).toBe(buildTelephonyClientState(TENANT, row.webhook_secret as string));
    expect(row.subscription_id).toBe('graph-subscription-1');
    expect(row.subscription_expires_at).toBeTruthy();
    expect(row.last_error).toBeNull();
  });

  it('replaces a stored secret too long for Graph clientState with one that fits', async () => {
    const uuidTenant = 'dfd9fd6d-7234-4111-820e-4dc5254baf75';
    const row = seedProvider({ tenant: uuidTenant, webhook_secret: 'a'.repeat(64) });

    const [result] = await renewTelephonyCallSubscriptions({ tenantId: uuidTenant });

    expect(result).toMatchObject({ action: 'created' });
    expect(row.webhook_secret).toMatch(/^[0-9a-f]{32}$/);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.clientState).toBe(buildTelephonyClientState(uuidTenant, row.webhook_secret as string));
    expect(body.clientState.length).toBeLessThanOrEqual(128);
  });

  it('T033: a subscription near expiry is renewed in place', async () => {
    const row = seedProvider({
      subscription_id: 'graph-subscription-1',
      subscription_expires_at: new Date(Date.now() + HOUR).toISOString(),
      webhook_secret: 'existing-secret',
    });

    const [result] = await renewTelephonyCallSubscriptions({ tenantId: TENANT });

    expect(result).toMatchObject({ subscriptionId: 'graph-subscription-1', action: 'renewed' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(url).toBe('http://localhost:4010/v1.0/subscriptions/graph-subscription-1');
    expect(row.webhook_secret).toBe('existing-secret');
  });

  it('T033: a subscription with plenty of life left is left alone', async () => {
    seedProvider({
      subscription_id: 'graph-subscription-1',
      subscription_expires_at: new Date(Date.now() + 40 * HOUR).toISOString(),
      webhook_secret: 'existing-secret',
    });

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T033: a subscription Graph has forgotten (404) is recreated', async () => {
    const row = seedProvider({
      subscription_id: 'stale-subscription',
      subscription_expires_at: new Date(Date.now() + HOUR).toISOString(),
      webhook_secret: 'existing-secret',
    });
    fetchMock.mockResolvedValueOnce(new Response('gone', { status: 404 }));

    const [result] = await renewTelephonyCallSubscriptions({ tenantId: TENANT });

    expect(result).toMatchObject({ subscriptionId: 'graph-subscription-1', action: 'created' });
    expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:4010/v1.0/subscriptions');
    expect(row.subscription_id).toBe('graph-subscription-1');
  });

  it('T033: a failed renewal is recorded on the provider and rethrown', async () => {
    const row = seedProvider({
      subscription_id: 'graph-subscription-1',
      subscription_expires_at: new Date(Date.now() + HOUR).toISOString(),
      webhook_secret: 'existing-secret',
    });
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).rejects.toThrow(/Failed to renew/);
    expect(row.last_error).toMatch(/Failed to renew/);
    expect(row.subscription_id).toBe('graph-subscription-1');
  });

  it('a refused Graph token is recorded on the provider, in words an admin can act on', async () => {
    const row = seedProvider({ last_error: 'an older failure' });
    vi.mocked(fetchMicrosoftGraphAppToken).mockRejectedValueOnce(new Error(CONDITIONAL_ACCESS_ERROR));

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).rejects.toThrow(/AADSTS53003/);
    expect(row.last_error).toMatch(/Conditional Access policy in your Microsoft tenant/);
    expect(row.last_error).toContain('3d79d567-88b8-4901-ae54-01418818a0e8');
    expect(row.subscription_id).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a token error with no known remedy is recorded verbatim', async () => {
    const row = seedProvider();
    vi.mocked(fetchMicrosoftGraphAppToken).mockRejectedValueOnce(new Error('Failed to acquire Teams Graph token (503): unavailable'));

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).rejects.toThrow(/503/);
    expect(row.last_error).toBe('Failed to acquire Teams Graph token (503): unavailable');
  });

  it('T033: a provider that is not active never subscribes', async () => {
    seedProvider({ status: 'disabled' });

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T033: a tenant without Teams configured never subscribes', async () => {
    seedProvider();
    hoisted.graphConfig.value = null;

    await expect(renewTelephonyCallSubscriptions({ tenantId: TENANT })).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('telephony clientState and notification parsing', () => {
  it('round-trips the tenant and secret through clientState', () => {
    const clientState = buildTelephonyClientState('tenant-1', 'abc123');

    expect(parseTelephonyClientState(clientState)).toEqual({
      tenantId: 'tenant-1',
      provider: 'teams-phone',
      secret: 'abc123',
    });
    expect(parseTelephonyClientState('teams-artifacts:tenant-1:secret')).toBeNull();
    expect(parseTelephonyClientState(undefined)).toBeNull();
  });

  it('refuses to build a clientState longer than Graph allows', () => {
    expect(() => buildTelephonyClientState('dfd9fd6d-7234-4111-820e-4dc5254baf75', 'a'.repeat(64)))
      .toThrow(/136 characters; Microsoft Graph allows at most 128/);
  });

  it('extracts the call record id from both resource shapes Graph sends', () => {
    expect(extractCallRecordIdFromResource("communications/callRecords('call-1')")).toBe('call-1');
    expect(extractCallRecordIdFromResource('communications/callRecords/call-2')).toBe('call-2');
    expect(extractCallRecordIdFromResource(null)).toBeNull();

    expect(resolveCallRecordIdFromNotification({
      resourceData: { '@odata.id': "communications/callRecords('call-3')" },
    })).toBe('call-3');
    expect(resolveCallRecordIdFromNotification({ resourceData: { id: 'call-4' } })).toBe('call-4');
    expect(resolveCallRecordIdFromNotification({})).toBeNull();
  });
});
