import { describe, expect, it, vi } from 'vitest';
import { validateMobileRedirectUri } from '@/lib/mobileAuth/redirectUri';

describe('mobile sign-in redirect validation', () => {
  it.each([
    'alga://auth/callback',
    'exp://localhost/--/auth/callback',
    'exp://expo-dev.example/--/auth/callback',
    'exp://192.168.1.20:8081/--/auth/callback',
    'exp://127.0.0.1/--/auth/callback',
    'exp://[::1]:65535/--/auth/callback',
  ])('accepts %s', (redirect) => {
    expect(validateMobileRedirectUri(redirect, 'callback')?.href).toBe(redirect);
  });

  it('rejects HTTPS callbacks even on the mobile server host allowlist', () => {
    vi.stubEnv('ALGA_MOBILE_HOST_ALLOWLIST', 'app.example');
    try {
      expect(validateMobileRedirectUri('https://app.example/auth/callback', 'callback')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    'http://localhost/--/auth/callback',
    'exps://localhost/--/auth/callback',
    'Alga://auth/callback',
    'alga://AUTH/callback',
    'alga://auth.example/callback',
    'alga://auth:8081/callback',
    'alga:///auth/callback',
    'exp:///--/auth/callback',
    'exp://:8081/--/auth/callback',
    'alga://auth/Callback',
    'alga://auth/callback/',
    'alga://localhost/--/auth/callback',
    'exp://localhost/auth/callback',
    'exp://localhost/prefix/--/auth/callback',
    'exp://localhost/--/auth/callback/extra',
    'exp://localhost/--/auth/callback/',
    'exp://localhost/--/other/../auth/callback',
    'exp://localhost/--/%61uth/callback',
    'alga://user:pass@auth/callback',
    'exp://user@localhost/--/auth/callback',
    'exp://@localhost/--/auth/callback',
    'alga://auth/callback?ott=example',
    'exp://localhost/--/auth/callback?',
    'exp://localhost/--/auth/callback?state=example',
    'alga://auth/callback#section',
    'exp://localhost/--/auth/callback#',
    'not a URL',
    'exp:/localhost/--/auth/callback',
    'exp://local host/--/auth/callback',
    'exp://localhost/--/auth/callback\n',
    'exp://local\thost/--/auth/callback',
    'exp://%6cocalhost/--/auth/callback',
    'exp://dev..example/--/auth/callback',
    'exp://-dev.example/--/auth/callback',
    'exp://192.168.1.256/--/auth/callback',
    'exp://[::bad::ip]/--/auth/callback',
    'exp://::1/--/auth/callback',
    'exp://localhost:/--/auth/callback',
    'exp://localhost:abc/--/auth/callback',
    'exp://localhost:-1/--/auth/callback',
    'exp://localhost:0/--/auth/callback',
    'exp://localhost:65536/--/auth/callback',
  ])('rejects %j', (redirect) => {
    expect(validateMobileRedirectUri(redirect, 'callback')).toBeNull();
  });
});
