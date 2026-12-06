import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { evaluateCalendarCallbackBinding } from '../../../../../ee/packages/calendar/src/lib/utils/calendar/callbackBinding';

const { consumeMock, getCurrentUserMock, getProviderMock, axiosPostMock, adminConnMock } = vi.hoisted(() => ({
  consumeMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
  getProviderMock: vi.fn(),
  axiosPostMock: vi.fn(),
  adminConnMock: vi.fn(),
}));

vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => null, getTenantSecret: async () => 'x' })) }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(), runWithTenant: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: adminConnMock }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock('axios', () => ({ default: { post: axiosPostMock }, post: axiosPostMock }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class {
    getProvider = getProviderMock;
  },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter', () => ({ MicrosoftCalendarAdapter: vi.fn() }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter', () => ({ GoogleCalendarAdapter: vi.fn() }));
vi.mock('../../../../../ee/packages/calendar/src/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: vi.fn(),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore', () => ({
  consumeCalendarOAuthState: consumeMock,
}));

import { GET as microsoftGet } from '../../../../../ee/packages/calendar/src/app/api/auth/microsoft/calendar/callback/route';
import { GET as googleGet } from '../../../../../ee/packages/calendar/src/app/api/auth/google/calendar/callback/route';

function stateParam(provider: 'microsoft' | 'google'): string {
  return Buffer.from(
    JSON.stringify({ tenant: 't1', provider, nonce: 'n1', timestamp: Date.now(), isPopup: true, calendarProviderId: 'cal1' })
  ).toString('base64');
}

function stored(provider: 'microsoft' | 'google', overrides: Record<string, unknown> = {}) {
  return { tenant: 't1', provider, nonce: 'n1', timestamp: Date.now(), isPopup: true, calendarProviderId: 'cal1', userId: 'owner', redirectUri: 'https://psa.example/cb', ...overrides };
}

function payloadOf(html: string): Record<string, any> {
  const m = /atob\('([^']+)'\)/.exec(html)!;
  return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
}

async function call(provider: 'microsoft' | 'google') {
  const url = new URL(`http://localhost:3000/api/auth/${provider}/calendar/callback`);
  url.searchParams.set('code', 'c');
  url.searchParams.set('state', stateParam(provider));
  const res = await (provider === 'microsoft' ? microsoftGet : googleGet)(new NextRequest(url));
  const html = await res.text();
  return { html, payload: payloadOf(html) };
}

describe.each(['microsoft', 'google'] as const)('%s calendar callback binding (F030/F031, T016/T024)', (provider) => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    consumeMock.mockReset().mockResolvedValue(stored(provider));
    getCurrentUserMock.mockReset().mockResolvedValue({ user_id: 'owner', tenant: 't1' });
    getProviderMock.mockReset().mockResolvedValue({ id: 'cal1', tenant: 't1', user_id: 'owner', provider_type: provider });
    axiosPostMock.mockReset();
    adminConnMock.mockReset().mockRejectedValue(new Error('reached tier gate'));
  });

  function expectRejectedBeforeExchange() {
    expect(axiosPostMock).not.toHaveBeenCalled();
    expect(adminConnMock).not.toHaveBeenCalled();
  }

  it('rejects a callback with no session', async () => {
    getCurrentUserMock.mockResolvedValue(null);
    const { payload } = await call(provider);
    expect(payload).toMatchObject({ success: false, error: 'forbidden' });
    expectRejectedBeforeExchange();
  });

  it('rejects a callback completed by a different authenticated user than the initiator', async () => {
    getCurrentUserMock.mockResolvedValue({ user_id: 'victim', tenant: 't1' });
    const { payload } = await call(provider);
    expect(payload).toMatchObject({ success: false, error: 'forbidden' });
    expectRejectedBeforeExchange();
  });

  it('rejects state with no bound initiator (legacy/forged nonce store entry)', async () => {
    consumeMock.mockResolvedValue(stored(provider, { userId: undefined }));
    const { payload } = await call(provider);
    expect(payload).toMatchObject({ success: false, error: 'invalid_state' });
    expectRejectedBeforeExchange();
  });

  it('rejects when provider ownership changed between initiation and callback', async () => {
    getProviderMock.mockResolvedValue({ id: 'cal1', tenant: 't1', user_id: 'someone-else', provider_type: provider });
    const { payload } = await call(provider);
    expect(payload).toMatchObject({ success: false, error: 'invalid_state' });
    expectRejectedBeforeExchange();
  });

  it('rejects when the provider was removed or its type changed', async () => {
    getProviderMock.mockResolvedValue(null);
    expect((await call(provider)).payload.success).toBe(false);
    getProviderMock.mockResolvedValue({ id: 'cal1', tenant: 't1', user_id: 'owner', provider_type: provider === 'google' ? 'microsoft' : 'google' });
    expect((await call(provider)).payload.success).toBe(false);
    expectRejectedBeforeExchange();
  });

  it('proceeds past the binding for the initiating owner, and the opener page never uses "*"', async () => {
    const { html } = await call(provider).catch(() => ({ html: '' }));
    // The matching flow continues to the tier gate (mocked to fail) rather than being rejected by the binding.
    expect(adminConnMock).toHaveBeenCalled();
    expect(html).not.toContain("'*'");
  });
});

describe('evaluateCalendarCallbackBinding', () => {
  const state = { tenant: 't1', provider: 'google' as const, calendarProviderId: 'p', userId: 'u' };
  it('accepts the initiating owner', () => {
    expect(
      evaluateCalendarCallbackBinding({
        storedState: state,
        sessionUser: { user_id: 'u', tenant: 't1' },
        provider: { id: 'p', tenant: 't1', user_id: 'u', provider_type: 'google' },
      })
    ).toEqual({ ok: true });
  });
  it('fails closed when the state has no userId', () => {
    expect(
      evaluateCalendarCallbackBinding({ storedState: { ...state, userId: undefined }, sessionUser: { user_id: 'u', tenant: 't1' }, provider: null }).ok
    ).toBe(false);
  });
});
