import { beforeEach, describe, expect, it, vi } from 'vitest';

/** F032 (user-writable vendorConfig) and F033 (Graph delta-link origin guard), plan test T017. */
const getMock = vi.fn();
const interceptors: Array<(c: any) => Promise<any>> = [];
vi.mock('axios', () => {
  const instance = { get: (...a: unknown[]) => getMock(...a), interceptors: { request: { use: (fn: any) => interceptors.push(fn) } } };
  return { default: { create: () => instance, isAxiosError: () => false }, create: () => instance };
});
vi.mock('@alga-psa/db', () => ({ getAdminConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/core', () => ({ toIanaTimeZone: (z: string) => z }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: vi.fn(), getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/shared/services/email/microsoftGraphEndpoints', () => ({
  getMicrosoftGraphBaseUrl: () => 'https://graph.microsoft.com/v1.0',
  getMicrosoftTokenUrl: () => 'https://login.microsoftonline.com/x/oauth2/v2.0/token',
}));
vi.mock('@ee/lib/services/calendar/CalendarProviderService', () => ({ CalendarProviderService: class {} }));

import { pickUserWritableVendorConfig } from '../../../../packages/calendar/src/lib/actions/integrations/userWritableVendorConfig';
import {
  isRequestUrlOnGraphOrigin,
  isTrustedGraphDeltaLink,
} from '../../../../packages/calendar/src/lib/services/calendar/providers/graphLinkGuard';

const BASE = 'https://graph.microsoft.com/v1.0';

describe('F032 user-writable calendar vendorConfig', () => {
  it('drops sync, webhook and credential columns (snake and camel case)', () => {
    const picked = pickUserWritableVendorConfig({
      deltaLink: 'http://127.0.0.1:9/x', delta_link: 'http://127.0.0.1:9/x',
      webhookSubscriptionId: 'a', webhook_verification_token: 'b', webhookNotificationUrl: 'http://x',
      accessToken: 't', refresh_token: 'r', tokenExpiresAt: new Date(), pubsub_topic_name: 'p',
      client_id: 'cid', calendarId: 'cal', __proto__: { evil: 1 },
    });
    expect(picked).toEqual({ client_id: 'cid', calendar_id: 'cal' });
  });

  it('returns undefined when nothing user-writable is present', () => {
    expect(pickUserWritableVendorConfig({ deltaLink: 'x', webhookSubscriptionId: 'y' })).toBeUndefined();
    expect(pickUserWritableVendorConfig(undefined)).toBeUndefined();
    expect(pickUserWritableVendorConfig('str')).toBeUndefined();
  });
});

describe('F033 Graph link guard', () => {
  it('accepts Graph delta/next links under the configured base', () => {
    expect(isTrustedGraphDeltaLink(`${BASE}/me/calendarView/delta?$deltatoken=abc`, BASE)).toBe(true);
    expect(isTrustedGraphDeltaLink(`${BASE}/me/calendarView/delta?$skiptoken=abc`, BASE)).toBe(true);
  });

  it.each([
    'http://127.0.0.1:8080/v1.0/me/calendarView/delta',
    'https://evil.example/v1.0/me/calendarView/delta',
    'https://graph.microsoft.com.evil.example/v1.0/me/calendarView/delta',
    'https://user:pw@graph.microsoft.com/v1.0/me/calendarView/delta',
    'https://graph.microsoft.com:8443/v1.0/me/calendarView/delta',
    'https://graph.microsoft.com/v1.0/me/../admin/delta',
    'https://graph.microsoft.com/other/me/calendarView/delta',
    'https://graph.microsoft.com/v1.0/me/messages',
    '/me/calendarView/delta',
    '',
  ])('rejects %s', (link) => {
    expect(isTrustedGraphDeltaLink(link, BASE)).toBe(false);
  });

  it('only same-origin request URLs may carry the bearer', () => {
    expect(isRequestUrlOnGraphOrigin('/me/calendarView/delta', BASE)).toBe(true);
    expect(isRequestUrlOnGraphOrigin(`${BASE}/me/events`, BASE)).toBe(true);
    expect(isRequestUrlOnGraphOrigin('http://127.0.0.1:1/steal', BASE)).toBe(false);
  });
});

describe('MicrosoftCalendarAdapter.fetchDeltaChanges (F033)', () => {
  beforeEach(() => { getMock.mockReset(); interceptors.length = 0; });

  async function makeAdapter() {
    const { MicrosoftCalendarAdapter } = await import(
      '../../../../packages/calendar/src/lib/services/calendar/providers/MicrosoftCalendarAdapter'
    );
    const adapter: any = new MicrosoftCalendarAdapter({ id: 'p', tenant: 't', calendar_id: 'calendar', vendor_config: {} } as any);
    adapter.ensureValidToken = async () => undefined;
    adapter.accessToken = 'BEARER';
    return adapter;
  }

  it('never requests a stored delta link on a foreign origin and asks for a reset instead', async () => {
    const adapter = await makeAdapter();
    const res = await adapter.fetchDeltaChanges('http://127.0.0.1:9/steal/delta');
    expect(getMock).not.toHaveBeenCalled();
    expect(res.resetRequired).toBe(true);
  });

  it('refuses a foreign @odata.nextLink returned by the server', async () => {
    const adapter = await makeAdapter();
    getMock.mockResolvedValueOnce({ data: { value: [], '@odata.nextLink': 'https://evil.example/v1.0/me/calendarView/delta' } });
    await expect(adapter.fetchDeltaChanges(null)).rejects.toThrow();
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('does not attach the bearer to a foreign URL in the request interceptor', async () => {
    await makeAdapter();
    const out = await interceptors[0]({ url: 'http://127.0.0.1:1/x', headers: {} });
    expect(out.headers.Authorization).toBeUndefined();
    const ok = await interceptors[0]({ url: '/me/calendarView/delta', headers: {} });
    expect(ok.headers.Authorization).toBe('Bearer BEARER');
  });
});
