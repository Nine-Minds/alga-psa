import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as authorize } from '@/app/api/auth/e2e/google/authorize/route';
import { POST as token } from '@/app/api/auth/e2e/google/token/route';
import { GET as userinfo } from '@/app/api/auth/e2e/google/userinfo/route';

const BASE = 'http://localhost:3000/api/auth/e2e/google';
const authorizeUrl = `${BASE}/authorize?state=s&redirect_uri=${encodeURIComponent('http://localhost:3000/api/auth/callback/google')}`;

vi.mock('@alga-psa/db/models/user', () => ({ default: { findUserByEmailAndType: async () => null } }));

describe('fake Google provider', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is absent unless the browser-test flag is set', async () => {
    vi.stubEnv('PLAYWRIGHT_FAKE_GOOGLE_OAUTH', '');

    const response = await authorize(new NextRequest(authorizeUrl));
    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
    expect((await token(new NextRequest(`${BASE}/token`, { method: 'POST' }))).status).toBe(404);
    expect((await userinfo(new NextRequest(`${BASE}/userinfo`))).status).toBe(404);
  });

  it('still completes the flow for browser tests', async () => {
    vi.stubEnv('PLAYWRIGHT_FAKE_GOOGLE_OAUTH', 'true');

    const response = await authorize(new NextRequest(authorizeUrl));
    const location = new URL(response.headers.get('location')!);
    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/api/auth/callback/google');
    expect(location.searchParams.get('code')).toBeTruthy();
  });
});
