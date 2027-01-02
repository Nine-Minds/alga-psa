import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { XeroClientService } from './xeroClientService';

// Only the successful refresh persists; keep storage away from real infrastructure.
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {}, tenant: 'refresh-tenant' }) }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({
  getTenantSecret: async () => undefined,
  getAppSecret: async () => undefined,
  setTenantSecret: async () => undefined,
}) }));
vi.mock('../providerDisconnect/lock', () => ({
  withProviderCredentialLock: async (_db: unknown, _tenant: string, _provider: string, fn: (db: unknown) => unknown) => fn({}),
  getProviderCredentialWriteDisposition: async () => 'allowed',
}));
vi.mock('../providerDisconnect/retire', () => ({ retireTerminalDisconnectRecord: async () => undefined }));

/**
 * Token-refresh classification through the real client with mocked HTTP.
 * Terminal failures must surface as reconnect-required codes so the sync cycle
 * can file a connection-expired exception; transient failures stay retryable.
 */

function makeClient(): any {
  const client = Object.create(XeroClientService.prototype) as any;
  client.tenantId = 'refresh-tenant';
  client.connection = { connectionId: 'refresh-connection', refreshToken: 'test-token' };
  client.appSecrets = { clientId: 'test-id', clientSecret: 'test-secret' };
  client.connections = { 'refresh-connection': client.connection };
  return client;
}

function axiosRejection(status: number, data: Record<string, unknown>) {
  return {
    isAxiosError: true,
    message: `Request failed with status code ${status}`,
    response: { status, headers: {}, data }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Xero refresh-token classification', () => {
  it('classifies HTTP 400 invalid_grant as reconnect-required', async () => {
    const client = makeClient();
    vi.spyOn(axios, 'post').mockRejectedValue(
      axiosRejection(400, { error: 'invalid_grant', error_description: 'Refresh token revoked' })
    );

    let failure: any;
    try {
      await client.refreshAccessToken(true);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeTruthy();
    expect(['XERO_REFRESH_FAILED', 'XERO_REFRESH_EXPIRED', 'XERO_UNAUTHORIZED']).toContain(failure.code);
  });

  it('classifies HTTP 401 as reconnect-required', async () => {
    const client = makeClient();
    vi.spyOn(axios, 'post').mockRejectedValue(axiosRejection(401, { error: 'unauthorized_client' }));

    let failure: any;
    try {
      await client.refreshAccessToken(true);
    } catch (error) {
      failure = error;
    }

    expect(['XERO_REFRESH_FAILED', 'XERO_REFRESH_EXPIRED', 'XERO_UNAUTHORIZED']).toContain(failure.code);
  });

  it('keeps a transient 500 retryable (not reconnect-required)', async () => {
    const client = makeClient();
    vi.spyOn(axios, 'post').mockRejectedValue(axiosRejection(500, { message: 'temporary' }));

    let failure: any;
    try {
      await client.refreshAccessToken(true);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeTruthy();
    expect(['XERO_REFRESH_FAILED', 'XERO_REFRESH_EXPIRED', 'XERO_UNAUTHORIZED']).not.toContain(failure.code);
  });
});

// https://developer.xero.com/documentation/guides/oauth2/auth-flow: "Refresh tokens expire after 60 days."
// The token response does not say so, so the client's own default applies.
describe('Xero refresh-token lifetime', () => {
  it('defaults to 60 days when the token response gives none', async () => {
    const client = makeClient();
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'a', refresh_token: 'r', expires_in: 1800 } });
    const before = Date.now();

    await client.refreshAccessToken(true);

    const lifetime = Date.parse(client.connection.refreshTokenExpiresAt) - before;
    expect(Math.round(lifetime / (24 * 60 * 60 * 1000))).toBe(60);
  });
});
