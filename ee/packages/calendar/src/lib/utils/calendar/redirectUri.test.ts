import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCalendarRedirectUri } from './redirectUri';

const secretProvider = { getAppSecret: async () => undefined, getTenantSecret: async () => undefined };

describe('resolveCalendarRedirectUri', () => {
  beforeEach(() => {
    for (const name of ['MICROSOFT_REDIRECT_URI', 'GOOGLE_REDIRECT_URI', 'NEXT_PUBLIC_BASE_URL']) vi.stubEnv(name, '');
  });
  afterEach(() => vi.unstubAllEnvs());

  // The address in the callback must equal the one sign-in started with, or the provider refuses the code.
  it.each([
    ['https://algapsa.com', 'microsoft'],
    ['https://algapsa.com', 'google'],
    ['https://eu.algapsa.com', 'microsoft'],
    ['https://psa.example.test', 'google'],
  ] as const)('gives %s the same %s address at the start and in the callback', async (base, provider) => {
    vi.stubEnv('NEXTAUTH_URL', base);
    const options = { tenant: 'tenant-1', provider, secretProvider: secretProvider as any };

    const started = await resolveCalendarRedirectUri(options);
    const finished = await resolveCalendarRedirectUri({ ...options, requestedRedirectUri: started });

    expect(started).toBe(`${base}/api/auth/${provider}/calendar/callback`);
    expect(finished).toBe(started);
  });
});
