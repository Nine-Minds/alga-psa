import { generateKeyPairSync, sign } from 'node:crypto';
import { LICENSE_PUBLIC_KEYS } from '../license-keys';

/**
 * Signs license tokens with a key generated for the current test process and
 * registered next to the baked-in ones, so tests can choose `aud` and `exp`
 * while running the real verifyLicense.
 */
const KID = 'generated-for-test';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
LICENSE_PUBLIC_KEYS[KID] = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signTestLicense(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const input = `${segment({ alg: 'ES256', typ: 'JWT', kid: KID })}.${segment({
    iss: 'nineminds-license', sub: 'lic_test', cust: 'Test Corp', tier: 'pro', iat: now - 10, exp: now + 30 * 24 * 3600,
    ...claims,
  })}`;
  return `${input}.${sign('sha256', Buffer.from(input), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
