import { describe, expect, it, vi } from 'vitest';
import { GmailAdapter } from '../GmailAdapter';

function adapter(tokenExpiresAt: Date) {
  return new GmailAdapter({
    id: 'provider', tenant: 'tenant', name: 'Monitoring', provider_type: 'google',
    mailbox: 'monitoring@example.com', active: true,
    provider_config: {
      access_token: 'stored-access', refresh_token: 'stored-refresh',
      token_expires_at: tokenExpiresAt.toISOString(),
    },
  } as any);
}

function stubGmail(instance: GmailAdapter, calls: string[]) {
  (instance as any).gmail = {
    users: { getProfile: async () => { calls.push('getProfile'); return { data: { emailAddress: 'monitoring@example.com' } }; } },
  };
}

describe('GmailAdapter.connect', () => {
  it('refreshes an expired stored token through the tenant client before probing Gmail', async () => {
    const instance = adapter(new Date(Date.now() - 60_000));
    const calls: string[] = [];
    stubGmail(instance, calls);
    const refresh = vi.spyOn(instance as any, 'refreshAccessToken').mockImplementation(async () => {
      calls.push('refresh');
      (instance as any).tokenExpiresAt = new Date(Date.now() + 3_600_000);
    });

    await instance.connect();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['refresh', 'getProfile']);
  });

  it('does not refresh a token that is still valid', async () => {
    const instance = adapter(new Date(Date.now() + 3_600_000));
    const calls: string[] = [];
    stubGmail(instance, calls);
    const refresh = vi.spyOn(instance as any, 'refreshAccessToken');

    await instance.connect();

    expect(refresh).not.toHaveBeenCalled();
    expect(calls).toEqual(['getProfile']);
  });
});
