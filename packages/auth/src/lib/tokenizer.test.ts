import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';

let currentSecret = '';
vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: async () => currentSecret,
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  assertTokenSigningSecretConfigured,
  createToken,
  getInfoFromToken,
  TokenSigningSecretMissingError,
} from './tokenizer';

const payload = {
  username: 'a', email: 'a@example.com', password: 'x', clientName: 'c',
  user_type: 'client', tenant: 't', user_id: 'u',
} as any;

describe('token signing key (F022/F023, T011/T026)', () => {
  beforeEach(() => { currentSecret = 'secret-one-0123456789'; });

  it('throws instead of signing with a default key when no secret is configured', async () => {
    currentSecret = '';
    await expect(createToken(payload)).rejects.toBeInstanceOf(TokenSigningSecretMissingError);
    await expect(assertTokenSigningSecretConfigured()).rejects.toBeInstanceOf(TokenSigningSecretMissingError);
    currentSecret = '   ';
    await expect(assertTokenSigningSecretConfigured()).rejects.toBeInstanceOf(TokenSigningSecretMissingError);
  });

  it('rejects tokens signed with the literal "default" key', async () => {
    const forged = jwt.sign(payload, 'default', { expiresIn: '1h' });
    const res = await getInfoFromToken(forged);
    expect(res.userInfo).toBeNull();
    expect(res.errorType).toBeTruthy();
  });

  it('rejects tokens when no secret is configured, even forged with the empty key path', async () => {
    const forged = jwt.sign(payload, 'default', { expiresIn: '1h' });
    currentSecret = '';
    expect((await getInfoFromToken(forged)).userInfo).toBeNull();
  });

  it('after rotation rejects old-key tokens and accepts new-key tokens', async () => {
    const oldToken = await createToken(payload);
    expect((await getInfoFromToken(oldToken)).userInfo?.email).toBe('a@example.com');
    currentSecret = 'rotated-secret-9876543210';
    expect((await getInfoFromToken(oldToken)).userInfo).toBeNull();
    const fresh = await createToken(payload);
    expect((await getInfoFromToken(fresh)).userInfo?.email).toBe('a@example.com');
  });
});
