import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalendarProviderConfig } from '@alga-psa/types';
import {
  MicrosoftCalendarRefreshError,
  MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { MicrosoftCalendarAdapter as ServerAdapter } from '../../../services/calendar/providers/MicrosoftCalendarAdapter';
import { MicrosoftCalendarAdapter as IntegrationsAdapter } from '@alga-psa/integrations/services/calendar/providers/MicrosoftCalendarAdapter';
import { MicrosoftCalendarAdapter as EnterpriseAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter';

const { axiosPost, persistTokens } = vi.hoisted(() => ({ axiosPost: vi.fn(), persistTokens: vi.fn() }));

vi.mock('axios', async (importOriginal) => {
  const actual = await importOriginal<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, post: axiosPost, create: actual.default.create } };
});

vi.mock('@alga-psa/ee-calendar/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: async () => ({
    status: 'ready',
    clientId: 'private-client-id',
    clientSecret: 'private-client-secret',
    credentialSource: 'tenant-secret',
    microsoftTenantId: null,
  }),
}));

vi.mock('../../../services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class { updateProvider = persistTokens; },
}));
vi.mock('@alga-psa/integrations/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class { updateProvider = persistTokens; },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class { updateProvider = persistTokens; },
}));

const makeConfig = (errorMessage?: string): CalendarProviderConfig => ({
  id: 'provider', tenant: 'tenant', user_id: 'user', name: 'Outlook',
  provider_type: 'microsoft', calendar_id: 'calendar', active: true,
  sync_direction: 'bidirectional', connection_status: 'connected',
  created_at: '', updated_at: '', error_message: errorMessage,
  provider_config: {
    clientId: 'private-client-id', clientSecret: 'private-client-secret',
    tokenExpiresAt: new Date(0).toISOString(), refreshToken: 'private-refresh-token',
    accessToken: 'private-access-token',
  },
});

const traceId = 'a989725d-9942-4805-aa48-5e70be6bf911';
const correlationId = 'a26b337d-3d2c-4e83-b169-676a8d087663';

function violation(status?: number, body?: unknown) {
  return Object.assign(new Error('private-axios-message'), {
    response: status === undefined ? undefined : { status, data: body },
    config: { data: 'client_secret=private-client-secret&refresh_token=private-refresh-token' },
    cause: new Error('private-cause'),
  });
}

const cases = [
  { status: 401, errorCode: 'invalid_client', aadstsCode: 7000222, code: 'aadsts_7000222_expired_secret', kind: 'expired_client_secret', guidance: /Create a new secret/ },
  { status: 400, errorCode: 'invalid_grant', aadstsCode: 50173, code: 'microsoft_refresh_grant_invalid', kind: 'refresh_grant_invalid', guidance: /Reconnect the Microsoft calendar/ },
  { status: 400, errorCode: 'invalid_grant', aadstsCode: 700082, code: 'microsoft_refresh_grant_invalid', kind: 'refresh_grant_invalid', guidance: /Reconnect the Microsoft calendar/ },
  { status: 400, errorCode: 'private-custom-error', aadstsCode: 1234567, code: 'microsoft_token_refresh_failed', kind: undefined, guidance: /Check the Microsoft app credentials/ },
  { status: 400, code: 'microsoft_token_refresh_failed', kind: undefined, guidance: /Check the Microsoft app credentials/ },
  { status: 429, code: 'microsoft_oauth_temporarily_unavailable', kind: 'transient', guidance: /Try again in a few minutes/ },
  { status: 503, code: 'microsoft_oauth_temporarily_unavailable', kind: 'transient', guidance: /Try again in a few minutes/ },
  { status: undefined, code: 'microsoft_oauth_temporarily_unavailable', kind: 'transient', guidance: /Try again in a few minutes/ },
];

describe.each([
  { name: 'server', Adapter: ServerAdapter },
  { name: 'integrations', Adapter: IntegrationsAdapter },
  { name: 'enterprise', Adapter: EnterpriseAdapter },
])('$name MicrosoftCalendarAdapter refresh classification', ({ Adapter }) => {
  beforeEach(() => {
    axiosPost.mockReset();
    persistTokens.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(cases)('uses $code for $status / $aadstsCode', async ({ status, errorCode, aadstsCode, code, kind, guidance }) => {
    const body = aadstsCode ? {
      error: errorCode,
      error_codes: [aadstsCode],
      error_description: `private-provider-text\nTrace ID: ${traceId}`,
      correlation_id: correlationId,
    } : '<html>private-provider-text</html>';
    axiosPost.mockRejectedValue(violation(status, body));

    const logs = (['log', 'info', 'warn', 'error'] as const)
      .map(method => vi.spyOn(console, method).mockImplementation(() => undefined));
    const adapter = new Adapter(makeConfig());
    // listCalendars catches and wraps failures after ensuring the token.
    const error = await adapter.listCalendars().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MicrosoftCalendarRefreshError);
    expect(error).toMatchObject({
      code, status, microsoftOAuthFailureKind: kind,
      message: expect.stringMatching(guidance),
      microsoftOAuthFailure: { support: aadstsCode ? { aadstsCode, traceId, correlationId } : {} },
    });
    expect(error).not.toHaveProperty('config');
    expect(error).not.toHaveProperty('cause');
    expect(error).not.toHaveProperty('response');
    expect(error).not.toHaveProperty('responseBody');
    expect(await adapter.testConnection()).toEqual({
      success: false, error: (error as Error).message,
    });
    expect(persistTokens).not.toHaveBeenCalled();
    expect(JSON.stringify([error, (error as Error).stack, logs.flatMap(spy => spy.mock.calls)]))
      .not.toMatch(/private-|client_secret=|responseBody|error_description/);
  });

  it('rejects a malformed 200 token response safely', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    axiosPost.mockResolvedValue({ status: 200, data: { access_token: 'private-incomplete-token' } });
    await expect(new Adapter(makeConfig()).listCalendars()).rejects.toMatchObject({
      code: 'microsoft_token_refresh_failed', status: 200,
    });
    expect(persistTokens).not.toHaveBeenCalled();
  });

  it.each([undefined, 'rotated-refresh-token'])('resumes calendar operations after a transient failure, with rotated token %s', async (rotated) => {
    const warning = MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING;
    const adapter = new Adapter(makeConfig(warning));
    const graphGet = vi.spyOn(Reflect.get(adapter, 'httpClient'), 'get')
      .mockResolvedValue({ data: { value: [{ id: 'calendar', name: 'Calendar', isDefaultCalendar: true }] } });
    axiosPost.mockRejectedValueOnce(violation(503)).mockResolvedValueOnce({
      status: 200, data: { access_token: 'refreshed-access-token', refresh_token: rotated, expires_in: 3600 },
    });
    const error = await adapter.listCalendars().catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'microsoft_oauth_temporarily_unavailable',
      message: expect.stringContaining(warning),
    });
    expect(new Adapter(makeConfig((error as Error).message)).getProviderStatusWarning()).toBe(warning);
    expect(graphGet).not.toHaveBeenCalled();

    const before = Date.now();
    expect(await adapter.listCalendars()).toMatchObject([{ id: 'calendar', name: 'Calendar' }]);
    expect(graphGet).toHaveBeenCalledTimes(1);
    expect(persistTokens).toHaveBeenCalledTimes(1);
    const { vendorConfig } = persistTokens.mock.calls[0][2];
    expect(vendorConfig).toEqual({
      accessToken: 'refreshed-access-token', refreshToken: rotated ?? 'private-refresh-token',
      tokenExpiresAt: expect.any(String),
    });
    expect(Date.parse(vendorConfig.tokenExpiresAt)).toBeGreaterThanOrEqual(before + 3_300_000);
    expect(Date.parse(vendorConfig.tokenExpiresAt)).toBeLessThanOrEqual(Date.now() + 3_300_000);
  });
});
