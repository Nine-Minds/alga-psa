import { describe, expect, it } from 'vitest';
import {
  createSignedOAuthState,
  signStateToken,
  validateSignedOAuthState,
} from '@alga-psa/shared/lib/oauth/signedOAuthState';

const SECRET = 'unit-test-secret';
const base = { purpose: 'google_email', tenant: 't1', userId: 'u1', recordId: 'p1', clientId: 'c1', redirectUri: 'https://app.example/cb', secret: SECRET };

describe('signed OAuth state (mechanism A, T015)', () => {
  it('round-trips and binds tenant/user/record/client/redirect', () => {
    const { token } = createSignedOAuthState(base);
    const payload = validateSignedOAuthState({ token, secret: SECRET, expectedPurpose: 'google_email' });
    expect(payload).toMatchObject({ tenant: 't1', userId: 'u1', recordId: 'p1', clientId: 'c1', redirectUri: 'https://app.example/cb' });
    expect(payload?.nonce).toHaveLength(48);
  });

  it('rejects a tampered payload (signature no longer matches)', () => {
    const { token } = createSignedOAuthState(base);
    const [payloadB64, sig] = token.split('.');
    const forged = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    forged.userId = 'attacker';
    const forgedToken = `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`;
    expect(validateSignedOAuthState({ token: forgedToken, secret: SECRET })).toBeNull();
  });

  it('rejects a token signed with a different secret and an unsigned base64 blob', () => {
    const { token } = createSignedOAuthState({ ...base, secret: 'other' });
    expect(validateSignedOAuthState({ token, secret: SECRET })).toBeNull();
    const unsigned = Buffer.from(JSON.stringify({ tenant: 't1', userId: 'u1' })).toString('base64');
    expect(validateSignedOAuthState({ token: unsigned, secret: SECRET })).toBeNull();
  });

  it('rejects expired state and a purpose mismatch', () => {
    const { token } = createSignedOAuthState({ ...base, ttlSeconds: 60 });
    const later = Math.floor(Date.now() / 1000) + 3600;
    expect(validateSignedOAuthState({ token, secret: SECRET, now: later })).toBeNull();
    expect(validateSignedOAuthState({ token, secret: SECRET, expectedPurpose: 'entra_direct' })).toBeNull();
  });

  it('rejects a validly signed payload with the wrong shape', () => {
    const token = signStateToken({ purpose: 'x', tenant: 't' }, SECRET);
    expect(validateSignedOAuthState({ token, secret: SECRET })).toBeNull();
  });

  it('refuses to sign with an empty secret', () => {
    expect(() => createSignedOAuthState({ ...base, secret: '  ' })).toThrow();
  });
});
