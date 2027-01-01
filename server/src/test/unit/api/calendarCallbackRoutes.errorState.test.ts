import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// The error branches under test return before any dependency is touched; mock the
// heavy ones so importing the EE routes does not need a database or secrets store.
vi.mock('@alga-psa/auth', () => ({ getCurrentUserWithRevocationCheck: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(), runWithTenant: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn() }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter', () => ({
  MicrosoftCalendarAdapter: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter', () => ({
  GoogleCalendarAdapter: vi.fn(),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: vi.fn(),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore', () => ({
  consumeCalendarOAuthState: vi.fn(),
}));

import { GET as microsoftGet } from '../../../../../ee/packages/calendar/src/app/api/auth/microsoft/calendar/callback/route';
import { GET as googleGet } from '../../../../../ee/packages/calendar/src/app/api/auth/google/calendar/callback/route';

function popupState(provider: 'microsoft' | 'google'): string {
  return Buffer.from(
    JSON.stringify({ tenant: 't1', provider, nonce: 'n1', timestamp: Date.now(), isPopup: true })
  ).toString('base64');
}

function decodeEmbeddedPayload(html: string): Record<string, unknown> {
  const match = html.match(/atob\('([^']+)'\)/);
  if (!match) throw new Error('Expected popup payload embedded in callback HTML');
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}

function request(provider: 'microsoft' | 'google', params: Record<string, string>): NextRequest {
  const url = new URL(`http://localhost:3000/api/auth/${provider}/calendar/callback`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return new NextRequest(url);
}

describe('calendar OAuth callbacks: error responses honor isPopup from state', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it.each([
    ['AADSTS65001', 'AADSTS65001: The user or administrator has not consented to use the application.'],
    ['AADSTS90094', 'AADSTS90094: The grant requires admin permission.'],
  ])('microsoft: %s consent error with isPopup only in state posts pending_admin_consent', async (_code, description) => {
    const res = await microsoftGet(
      request('microsoft', {
        error: 'consent_required',
        error_description: description,
        state: popupState('microsoft'),
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    const payload = decodeEmbeddedPayload(await res.text());
    expect(payload).toMatchObject({
      type: 'oauth-callback',
      provider: 'microsoft',
      resource: 'calendar',
      success: false,
      error: 'pending_admin_consent',
    });
  });

  it.each([
    ['interaction_required with admin approval wording', 'interaction_required', 'AADSTS50158: Need admin approval for this application'],
    ['bare consent_required', 'consent_required', ''],
  ])('microsoft: %s maps to pending_admin_consent and logs the classification', async (_label, error, description) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    info.mockClear();
    const res = await microsoftGet(
      request('microsoft', { error, error_description: description, state: popupState('microsoft') })
    );
    expect(decodeEmbeddedPayload(await res.text())).toMatchObject({ success: false, error: 'pending_admin_consent' });
    expect(info).toHaveBeenCalledWith(
      'Microsoft Calendar OAuth failure classified as admin consent required',
      expect.objectContaining({ stage: 'authorize', oauthError: error })
    );
  });

  it.each([
    ['access_denied', 'The user cancelled the sign-in'],
    ['interaction_required', 'Session expired, sign in again'],
    ['invalid_request', 'AADSTS900144: The request body must contain client_id'],
  ])('microsoft: %s keeps the generic error code and logs no consent classification', async (error, description) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    info.mockClear();
    const res = await microsoftGet(
      request('microsoft', { error, error_description: description, state: popupState('microsoft') })
    );
    const payload = decodeEmbeddedPayload(await res.text());
    expect(payload).toMatchObject({ success: false, error });
    expect(payload.error).not.toBe('pending_admin_consent');
    expect(info).not.toHaveBeenCalled();
  });

  it('microsoft: consent error with no state and no popup param still redirects to the profile Calendar tab', async () => {
    const res = await microsoftGet(
      request('microsoft', {
        error: 'consent_required',
        error_description: 'AADSTS65001: The user or administrator has not consented.',
      })
    );

    expect(res.status).toBeGreaterThanOrEqual(300);
    expect(res.status).toBeLessThan(400);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/msp/profile');
    expect(location.searchParams.get('tab')).toBe('Calendar');
    expect(location.searchParams.get('calendarAuth')).toBe('error');
  });

  it('microsoft: undecodable state with error and ?popup=true still posts a message', async () => {
    const res = await microsoftGet(
      request('microsoft', { error: 'access_denied', state: '%%%not-base64-json', popup: 'true' })
    );
    expect(res.status).toBe(200);
    expect(decodeEmbeddedPayload(await res.text())).toMatchObject({ success: false, error: 'access_denied' });
  });

  it('google: error with isPopup only in state posts the error to the opener', async () => {
    const res = await googleGet(
      request('google', {
        error: 'access_denied',
        error_description: 'User denied access',
        state: popupState('google'),
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(decodeEmbeddedPayload(await res.text())).toMatchObject({
      type: 'oauth-callback',
      provider: 'google',
      resource: 'calendar',
      success: false,
      error: 'access_denied',
    });
  });

  // A provider's redirect is free text and can repeat what the request carried.
  it.each([
    ['google', googleGet],
    ['microsoft', microsoftGet],
  ] as const)('%s: redacts the request code and state from the provider error', async (provider, get) => {
    const log = vi.mocked(console.error);
    log.mockClear();
    const state = popupState(provider);
    const res = await get(
      request(provider, {
        code: 'SECRET-CODE',
        state,
        error: 'invalid_request_SECRET-CODE',
        error_description: `Rejected code SECRET-CODE for state ${state}`,
      })
    );

    const html = await res.text();
    expect(decodeEmbeddedPayload(html)).toMatchObject({
      success: false,
      error: 'invalid_request_[redacted]',
      errorDescription: 'Rejected code [redacted] for state [redacted]',
    });
    for (const output of [html, JSON.stringify(log.mock.calls)]) {
      expect(output).not.toContain('SECRET-CODE');
      expect(output).not.toContain(state);
    }
  });

  it('microsoft: redacts the request code and state from the profile redirect', async () => {
    const state = Buffer.from(
      JSON.stringify({ tenant: 't1', provider: 'microsoft', nonce: 'n1', timestamp: Date.now() })
    ).toString('base64');
    const res = await microsoftGet(
      request('microsoft', {
        code: 'SECRET-CODE',
        state,
        error: 'access_denied',
        error_description: `Rejected code SECRET-CODE for state ${state}`,
      })
    );

    const location = new URL(res.headers.get('location') as string);
    expect(location.searchParams.get('calendarError')).toBe('Rejected code [redacted] for state [redacted]');
  });
});
