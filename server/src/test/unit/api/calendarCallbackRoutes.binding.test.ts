import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  consume: vi.fn(),
  sessionUser: vi.fn(),
  getProvider: vi.fn(),
  updateProvider: vi.fn(),
  updateProviderStatus: vi.fn(),
  listCalendars: vi.fn(),
  axiosPost: vi.fn(),
}));

const CLIENT_SECRET = 'MARKER-client-secret';
const CODE = 'MARKER-auth-code';
const ACCESS_TOKEN = 'MARKER-access-token';
const REFRESH_TOKEN = 'MARKER-refresh-token';
const MARKERS = [CLIENT_SECRET, CODE, ACCESS_TOKEN, REFRESH_TOKEN];

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async () => null,
    getTenantSecret: async (_tenant: string, name: string) =>
      name.endsWith('client_secret') ? 'MARKER-client-secret' : 'client-id',
  })),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: vi.fn(() => ({ table: () => ({ select: () => ({ first: async () => ({ plan: 'pro' }) }) }) })),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/auth', () => ({ getCurrentUserWithRevocationCheck: mocks.sessionUser }));
vi.mock('axios', () => ({ default: { post: mocks.axiosPost }, post: mocks.axiosPost }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class {
    getProvider = mocks.getProvider;
    updateProvider = mocks.updateProvider;
    updateProviderStatus = mocks.updateProviderStatus;
  },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter', () => ({
  MicrosoftCalendarAdapter: class {
    connect = async () => undefined;
    listCalendars = mocks.listCalendars;
    registerWebhookSubscription = async () => undefined;
  },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter', () => ({
  GoogleCalendarAdapter: class {
    connect = async () => undefined;
    listCalendars = mocks.listCalendars;
    registerWebhookSubscription = async () => undefined;
  },
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: vi.fn(async () => ({
    status: 'ready',
    clientId: 'client-id',
    clientSecret: 'MARKER-client-secret',
    microsoftTenantId: 'ms-tenant',
  })),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore', () => ({
  consumeCalendarOAuthState: mocks.consume,
}));

import { GET as microsoftGet } from '../../../../../ee/packages/calendar/src/app/api/auth/microsoft/calendar/callback/route';
import { GET as googleGet } from '../../../../../ee/packages/calendar/src/app/api/auth/google/calendar/callback/route';

type Provider = 'microsoft' | 'google';

function state(provider: Provider, overrides: Record<string, unknown> = {}) {
  return {
    tenant: 't1',
    provider,
    nonce: 'n1',
    timestamp: Date.now(),
    isPopup: true,
    calendarProviderId: 'cal1',
    userId: 'owner',
    redirectUri: 'https://psa.example/cb',
    ...overrides,
  };
}

function row(provider: Provider, overrides: Record<string, unknown> = {}) {
  return { id: 'cal1', tenant: 't1', user_id: 'owner', provider_type: provider, ...overrides };
}

function payloadOf(html: string): Record<string, any> {
  const match = /atob\('([^']+)'\)/.exec(html);
  if (!match) throw new Error(`no payload in: ${html.slice(0, 200)}`);
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}

/** The page plus everything base64-embedded in it. */
function decodedPage(html: string): string {
  return [html, ...Array.from(html.matchAll(/atob\('([^']+)'\)/g), (m) => Buffer.from(m[1], 'base64').toString('utf8'))].join('\n');
}

let logged: string[] = [];

function expectNoMarkers(text: string) {
  for (const marker of MARKERS) expect(text).not.toContain(marker);
}

/** `sent` is what the browser-supplied state carries; `stored` is the server record. */
async function call(provider: Provider, sent: Record<string, unknown> = state(provider)) {
  const url = new URL(`http://localhost:3000/api/auth/${provider}/calendar/callback`);
  url.searchParams.set('code', CODE);
  url.searchParams.set('state', Buffer.from(JSON.stringify(sent)).toString('base64'));
  return (provider === 'microsoft' ? microsoftGet : googleGet)(new NextRequest(url));
}

async function callPopup(provider: Provider, sent?: Record<string, unknown>) {
  const res = await call(provider, sent);
  const html = await res.text();
  return { html, payload: payloadOf(html) };
}

beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 10 }))).join(' '));
    });
  }
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.sessionUser.mockResolvedValue({ user_id: 'owner', tenant: 't1' });
  mocks.listCalendars.mockResolvedValue([{ id: 'primary-cal', name: 'Main', primary: true }]);
  mocks.axiosPost.mockResolvedValue({
    data: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3600 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(['microsoft', 'google'] as const)('%s calendar callback is bound to the initiating user', (provider) => {
  beforeEach(() => {
    mocks.consume.mockResolvedValue(state(provider));
    mocks.getProvider.mockResolvedValue(row(provider));
  });

  async function expectRefusedBeforeExchange(sent?: Record<string, unknown>) {
    const { html, payload } = await callPopup(provider, sent);
    expect(payload.success).toBe(false);
    expect(mocks.axiosPost).not.toHaveBeenCalled();
    expect(mocks.updateProvider).not.toHaveBeenCalled();
    expectNoMarkers(decodedPage(html));
  }

  it('refuses a callback with no session', async () => {
    mocks.sessionUser.mockResolvedValue(null);
    await expectRefusedBeforeExchange();
  });

  it('refuses another user in the same tenant', async () => {
    mocks.sessionUser.mockResolvedValue({ user_id: 'victim', tenant: 't1' });
    await expectRefusedBeforeExchange();
  });

  it('refuses the same user ID in another tenant', async () => {
    mocks.sessionUser.mockResolvedValue({ user_id: 'owner', tenant: 't2' });
    await expectRefusedBeforeExchange();
  });

  it('refuses stored state with no user ID', async () => {
    mocks.consume.mockResolvedValue(state(provider, { userId: undefined }));
    await expectRefusedBeforeExchange();
  });

  it('refuses stored state with no provider ID', async () => {
    mocks.consume.mockResolvedValue(state(provider, { calendarProviderId: undefined }));
    await expectRefusedBeforeExchange(state(provider, { calendarProviderId: undefined }));
  });

  it.each([
    ['is missing', null],
    ['has the other type', row(provider, { provider_type: provider === 'google' ? 'microsoft' : 'google' })],
    ['is owned by someone else', row(provider, { user_id: 'someone-else' })],
    ['belongs to another tenant', row(provider, { tenant: 't2' })],
    ['has a different ID', row(provider, { id: 'cal2' })],
  ])('refuses when the provider %s', async (_label, record) => {
    mocks.getProvider.mockResolvedValue(record);
    await expectRefusedBeforeExchange();
  });

  it('saves nothing when the owner changes during the exchange', async () => {
    mocks.listCalendars.mockImplementation(async () => {
      mocks.getProvider.mockResolvedValue(row(provider, { user_id: 'someone-else' }));
      return [{ id: 'primary-cal', name: 'Main', primary: true }];
    });
    const { html, payload } = await callPopup(provider);
    expect(mocks.axiosPost).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({ success: false, error: 'invalid_state' });
    expect(mocks.updateProvider).not.toHaveBeenCalled();
    expect(mocks.updateProviderStatus).not.toHaveBeenCalled();
    expectNoMarkers(decodedPage(html));
  });

  it('saves the tokens server-side and sends the opener only status and provider ID', async () => {
    const { html, payload } = await callPopup(provider);
    expect(mocks.updateProvider).toHaveBeenCalledWith(
      'cal1',
      't1',
      expect.objectContaining({
        vendorConfig: expect.objectContaining({ access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN }),
      })
    );
    expect(payload).toEqual({
      type: 'oauth-callback',
      provider,
      resource: 'calendar',
      success: true,
      providerId: 'cal1',
    });
    expectNoMarkers(decodedPage(html));
    expect(html).not.toContain("'*'");
  });

  it('keeps secrets out of the logs and page when the token exchange fails', async () => {
    mocks.axiosPost.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        config: { data: `client_secret=${CLIENT_SECRET}&code=${CODE}` },
        response: {
          status: 400,
          data: { error: 'invalid_grant', error_description: `Bad code ${CODE} for secret ${CLIENT_SECRET}` },
        },
      })
    );
    const { html, payload } = await callPopup(provider);
    expect(payload.success).toBe(false);
    expectNoMarkers(decodedPage(html));
    expectNoMarkers(logged.join('\n'));
    expect(logged.join('\n')).toContain('invalid_grant');
  });

  it('keeps secrets out of the logs and page when saving fails', async () => {
    mocks.updateProvider.mockRejectedValue(
      Object.assign(new Error(`update failed - values ('${ACCESS_TOKEN}', '${REFRESH_TOKEN}')`), {
        parameters: [CLIENT_SECRET, ACCESS_TOKEN, REFRESH_TOKEN],
      })
    );
    const { html, payload } = await callPopup(provider);
    expect(payload.success).toBe(false);
    expectNoMarkers(decodedPage(html));
    expectNoMarkers(logged.join('\n'));
  });
});

describe('microsoft calendar callback without a popup', () => {
  const sent = () => state('microsoft', { isPopup: false });

  beforeEach(() => {
    mocks.consume.mockResolvedValue(sent());
    mocks.getProvider.mockResolvedValue(row('microsoft'));
  });

  async function redirectParams() {
    const res = await call('microsoft', sent());
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/msp/profile');
    expectNoMarkers(decodeURIComponent(location.toString()));
    return location.searchParams;
  }

  it('redirects to the profile page after saving', async () => {
    expect((await redirectParams()).get('calendarAuth')).toBe('success');
    expect(mocks.updateProvider).toHaveBeenCalled();
  });

  it('applies the same session check', async () => {
    mocks.sessionUser.mockResolvedValue({ user_id: 'victim', tenant: 't1' });
    expect((await redirectParams()).get('calendarAuth')).toBe('error');
    expect(mocks.axiosPost).not.toHaveBeenCalled();
    expect(mocks.updateProvider).not.toHaveBeenCalled();
  });
});
