import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveServiceTokenMock = vi.fn();

vi.mock('../../services/PasswordResetService', () => ({
  PasswordResetService: {
    isServiceToken: (t: string) => /^[0-9a-f]{64}$/i.test(t),
    resolveToken: (...a: unknown[]) => resolveServiceTokenMock(...a),
  },
}));

import { resolveResetSubjectFromToken } from './resolveResetSubjectFromToken';

const TENANT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('resolveResetSubjectFromToken', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resolves a PasswordResetService token through the service', async () => {
    const token = 'a'.repeat(64);
    const resolved = {
      subject: { tenant: TENANT_A, user_id: 'u-a', email: 'dual@example.com', user_type: 'client' },
      user: { user_id: 'u-a', tenant: TENANT_A, email: 'dual@example.com', user_type: 'client' },
    };
    resolveServiceTokenMock.mockResolvedValue(resolved);
    expect(await resolveResetSubjectFromToken(token)).toBe(resolved);
    expect(resolveServiceTokenMock).toHaveBeenCalledWith(token);
  });

  it('returns null for a spent, stale or unknown service token', async () => {
    resolveServiceTokenMock.mockResolvedValue(null);
    expect(await resolveResetSubjectFromToken('b'.repeat(64))).toBeNull();
  });

  it.each([
    ['a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jIn0.c2ln'],
    ['a short string', 't'],
    ['a 63-char hex string', 'a'.repeat(63)],
  ])('refuses %s without consulting the service', async (_name, token) => {
    expect(await resolveResetSubjectFromToken(token)).toBeNull();
    expect(resolveServiceTokenMock).not.toHaveBeenCalled();
  });
});
