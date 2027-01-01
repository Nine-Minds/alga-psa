import { describe, expect, it } from 'vitest';
import {
  classifyMicrosoftOAuthFailure,
  normalizeMicrosoftOAuthFailure,
  normalizeMicrosoftTokenRequestFailure,
  describeMicrosoftOAuthFailureForMailboxFlow,
  extractRedirectUriFromDescription,
  MICROSOFT_OAUTH_FAILURE_ERROR_CODES,
  formatMicrosoftOAuthFailureForMailboxFlow,
  isMappedMicrosoftOAuthMessage,
  toSafeMicrosoftOAuthFailure,
} from '../microsoftOAuthErrors';

describe('classifyMicrosoftOAuthFailure', () => {
  it('classifies from error_codes', () => {
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [50194] })).toBe('single_tenant_app');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: ['700016'] })).toBe('app_not_in_directory');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [50020] })).toBe('user_wrong_directory');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [50011] })).toBe('redirect_uri_mismatch');
  });

  it('classifies from the description when codes are absent (redirect query param)', () => {
    expect(
      classifyMicrosoftOAuthFailure({ errorDescription: "AADSTS50194: Application 'x'(y) isn't configured as a multitenant application." })
    ).toBe('single_tenant_app');
  });

  it('classifies client-secret rejections from the token exchange', () => {
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [7000215], errorDescription: 'AADSTS7000215: Invalid client secret provided.' })).toBe('invalid_client_secret');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [7000222], errorDescription: 'AADSTS7000222: expired' })).toBe('expired_client_secret');
    expect(describeMicrosoftOAuthFailureForMailboxFlow('invalid_client_secret')).toBe(
      'Microsoft rejected the client secret on the Microsoft profile. Make sure you saved the secret Value, not its Secret ID.'
    );
    expect(describeMicrosoftOAuthFailureForMailboxFlow('expired_client_secret')).toBe(
      'The client secret on the Microsoft profile has expired. Create a new secret in Azure and update the profile.'
    );
  });

  it('returns null for unknown codes', () => {
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [7000999], errorDescription: 'AADSTS7000999: other' })).toBeNull();
    expect(classifyMicrosoftOAuthFailure({})).toBeNull();
  });

  it('extracts the redirect URI named in AADSTS50011', () => {
    expect(
      extractRedirectUriFromDescription("AADSTS50011: The redirect URI 'https://a.example/cb' specified in the request does not match")
    ).toBe('https://a.example/cb');
  });

  it('names the exact URI in the 50011 message', () => {
    expect(describeMicrosoftOAuthFailureForMailboxFlow('redirect_uri_mismatch', { redirectUri: 'https://a.example/cb' })).toContain(
      'https://a.example/cb'
    );
  });
});

describe('toSafeMicrosoftOAuthFailure', () => {
  it('never carries request config (client_secret) from an axios error', () => {
    const err: any = new Error('Request failed with status code 400');
    err.config = { data: 'client_id=a&client_secret=SUPERSECRET&code=c', url: 'https://x/token' };
    err.response = {
      status: 400,
      data: { error: 'invalid_request', error_codes: [50194], error_description: 'AADSTS50194: nope', trace_id: 't', correlation_id: 'c' },
    };
    const safe = toSafeMicrosoftOAuthFailure(err);
    expect(JSON.stringify(safe)).not.toContain('SUPERSECRET');
    expect(JSON.stringify(safe)).not.toContain('client_secret');
    expect(safe).toMatchObject({ status: 400, error: 'invalid_request', errorCodes: [50194], traceId: 't', correlationId: 'c' });
  });
});

describe('admin consent failures (Calendar pending_admin_consent)', () => {
  it('classifies error=consent_required, AADSTS65001 and AADSTS90094', () => {
    expect(classifyMicrosoftOAuthFailure({ error: 'consent_required' })).toBe('admin_consent_required');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: [65001] })).toBe('admin_consent_required');
    expect(classifyMicrosoftOAuthFailure({ errorCodes: ['90094'] })).toBe('admin_consent_required');
    expect(
      classifyMicrosoftOAuthFailure({ error: 'access_denied', errorDescription: 'AADSTS90094: The grant requires admin permission.' })
    ).toBe('admin_consent_required');
    expect(
      classifyMicrosoftOAuthFailure({ errorDescription: 'AADSTS65001: The user or administrator has not consented to use the application' })
    ).toBe('admin_consent_required');
  });

  it('classifies interaction_required only when the description names admin approval or consent', () => {
    expect(
      classifyMicrosoftOAuthFailure({ error: 'interaction_required', errorDescription: 'Need admin approval' })
    ).toBe('admin_consent_required');
    expect(
      classifyMicrosoftOAuthFailure({ error: 'interaction_required', errorDescription: 'User consent is required' })
    ).toBe('admin_consent_required');
    expect(
      classifyMicrosoftOAuthFailure({ error: 'interaction_required', errorDescription: 'Session expired, sign in again' })
    ).toBeNull();
    expect(classifyMicrosoftOAuthFailure({ error: 'interaction_required' })).toBeNull();
  });

  it('does not treat other OAuth errors as consent failures', () => {
    expect(classifyMicrosoftOAuthFailure({ error: 'access_denied', errorDescription: 'The user cancelled' })).toBeNull();
  });

  it('hands the UI the stable pending_admin_consent code and an actionable message', () => {
    expect(MICROSOFT_OAUTH_FAILURE_ERROR_CODES.admin_consent_required).toBe('pending_admin_consent');
    expect(describeMicrosoftOAuthFailureForMailboxFlow('admin_consent_required')).toMatch(/administrator/);
  });
});

describe('isMappedMicrosoftOAuthMessage', () => {
  it('recognises formatted mapped messages and rejects everything else', () => {
    expect(isMappedMicrosoftOAuthMessage(formatMicrosoftOAuthFailureForMailboxFlow('invalid_client_secret'))).toBe(true);
    expect(isMappedMicrosoftOAuthMessage(formatMicrosoftOAuthFailureForMailboxFlow('expired_client_secret'))).toBe(true);
    expect(isMappedMicrosoftOAuthMessage('aadsts_9999_unknown: nope')).toBe(false);
    expect(isMappedMicrosoftOAuthMessage('Error in createEvent: aadsts_7000215_invalid_secret: x')).toBe(false);
    expect(isMappedMicrosoftOAuthMessage('no colon')).toBe(false);
    expect(isMappedMicrosoftOAuthMessage(undefined)).toBe(false);
  });
});

describe('normalizeMicrosoftOAuthFailure', () => {
  const traceId = 'a26b337d-3d2c-4e83-b169-676a8d087663';
  const correlationId = 'e6e5e632-8f9e-42a4-8849-58d07bdff076';

  it('prefers the first recognized structured code over description codes', () => {
    const result = normalizeMicrosoftOAuthFailure('exchange', {
      error_codes: [1234567, {}, '7000222', 50020],
      error_description: `AADSTS50011: private text https://provider.example/secret\nTrace ID: ${traceId}`,
      correlation_id: correlationId.toUpperCase(),
      trace_id: 'fake-id-secret',
    }, { status: 401 });
    expect(result).toEqual({
      code: 'aadsts_7000222_expired_secret', kind: 'expired_client_secret',
      message: describeMicrosoftOAuthFailureForMailboxFlow('expired_client_secret'), status: 401,
      support: { aadstsCode: 7000222, traceId, correlationId },
    });
  });

  it('maps seven-digit description codes and preserves known consent codes', () => {
    expect(normalizeMicrosoftOAuthFailure('authorize', {
      error_description: 'AADSTS1234567 followed by AADSTS7000215',
    })).toMatchObject({ code: 'aadsts_7000215_invalid_secret', support: { aadstsCode: 7000215 } });
    for (const input of [{ error: 'consent_required' }, { error_codes: [65001] }, { error_codes: [90094] }]) {
      expect(normalizeMicrosoftOAuthFailure('authorize', input).code).toBe('pending_admin_consent');
    }
  });

  describe.each([
    ['authorize', 'microsoft_authorization_failed'],
    ['exchange', 'token_exchange_failed'],
    ['refresh', 'microsoft_token_refresh_failed'],
  ] as const)('%s interaction_required', (operation, fallbackCode) => {
    const consentFailure = {
      error: 'interaction_required',
      error_description: 'Need admin approval. Private details: https://provider.example/secret',
    };

    it('returns fixed admin consent guidance without quoting the description', () => {
      expect(normalizeMicrosoftOAuthFailure(operation, consentFailure)).toEqual({
        code: 'pending_admin_consent',
        kind: 'admin_consent_required',
        message: describeMicrosoftOAuthFailureForMailboxFlow('admin_consent_required'),
        support: {},
      });
    });

    it('keeps ordinary sign-in failures generic', () => {
      expect(normalizeMicrosoftOAuthFailure(operation, {
        error: 'interaction_required',
        error_description: 'Sign in again. Private details: https://provider.example/secret',
      })).toEqual(normalizeMicrosoftOAuthFailure(operation, {}));
      expect(normalizeMicrosoftOAuthFailure(operation, {}).code).toBe(fallbackCode);
    });

    it('gives recognized structured codes precedence over consent text', () => {
      expect(normalizeMicrosoftOAuthFailure(operation, {
        ...consentFailure,
        error_codes: [7000222],
      })).toMatchObject({
        code: 'aadsts_7000222_expired_secret',
        kind: 'expired_client_secret',
        support: { aadstsCode: 7000222 },
      });
    });
  });

  it('gives a recognized structured refresh-grant code precedence over consent text', () => {
    expect(normalizeMicrosoftOAuthFailure('refresh', {
      error: 'interaction_required',
      error_description: 'Need admin approval',
      error_codes: [700082],
    })).toMatchObject({ code: 'microsoft_refresh_grant_invalid', support: { aadstsCode: 700082 } });
  });

  it('returns at most one bounded numeric code and one full GUID per labeled field', () => {
    const result = normalizeMicrosoftOAuthFailure('authorize', {
      error_codes: [999999999, -50011, '5e4', 1234567, ...Array(100).fill(7000222)],
      error_description: `Trace ID: ${traceId}extra\nCorrelation ID: ${correlationId}`,
      trace_id: `https://provider.example/${traceId}`,
      correlation_id: `${correlationId}/secret`,
    });
    expect(result.support).toEqual({ aadstsCode: 7000222, correlationId });
    const unknown = normalizeMicrosoftOAuthFailure('authorize', {
      error_codes: [...Array(32).fill(1234567), 50011],
      error: 'secret-oauth-code',
      error_description: 'AADSTS12345678 \nTrace ID: 123-456-789',
    });
    expect(unknown).toEqual({
      code: 'microsoft_authorization_failed',
      message: 'Microsoft authorization failed. Start authorization again from the mailbox form.',
      support: { aadstsCode: 1234567 },
    });
  });

  it.each([undefined, null, '<html>private body</html>', [], { error_codes: 50011, error_description: {} }])(
    'uses a safe exchange fallback for malformed input %j', payload => {
      expect(normalizeMicrosoftOAuthFailure('exchange', payload, { status: '400-secret' })).toEqual({
        code: 'token_exchange_failed',
        message: 'Microsoft authorization failed. Start authorization again from the mailbox form.',
        support: {},
      });
    }
  );

  it.each([70008, 70043, 700082, 700084, 50173])('gives refresh-specific reconnect guidance for AADSTS%s', code => {
    const payload = { error: 'invalid_grant', error_codes: [code] };
    expect(normalizeMicrosoftOAuthFailure('refresh', payload)).toMatchObject({
      code: 'microsoft_refresh_grant_invalid', message: expect.stringContaining('Reconnect'),
      kind: 'refresh_grant_invalid', support: { aadstsCode: code },
    });
    expect(normalizeMicrosoftOAuthFailure('exchange', payload).code).toBe('token_exchange_failed');
  });

  it('returns retry guidance for network errors, rate limits and transient service failures', () => {
    const error = Object.assign(new Error('https://provider.example/private-request'), {
      config: { data: 'client_secret=fake-secret' },
    });
    const result = normalizeMicrosoftTokenRequestFailure('refresh', error);
    expect(result).toEqual({
      code: 'microsoft_oauth_temporarily_unavailable', kind: 'transient',
      message: 'Microsoft could not complete the request. Try again in a few minutes.', support: {},
    });
    for (const status of [408, 429, 500, 503]) {
      expect(normalizeMicrosoftOAuthFailure('refresh', 'private body', { status })).toEqual({ ...result, status });
    }
  });
});
