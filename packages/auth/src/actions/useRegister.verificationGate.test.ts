/**
 * registerUser verification gate (plan F009).
 *
 * With VERIFY_EMAIL_ENABLED=true, sign-up sends a verification email and
 * defers account creation to verifyRegisterUser only when the system email
 * provider is configured. packages/auth must not import packages/email in any
 * form (that is a project-graph cycle), so the provider registered into the
 * auth email registry is a local stub of the resolver contract, which
 * server/src/lib/initializeApp.ts wires to the real one. The real resolver is
 * covered by packages/email's systemEmailState tests. The stub's contract:
 * EMAIL_ENABLE=false (trimmed, case-insensitive) is the only off value;
 * otherwise configured when RESEND_API_KEY exists (resend) or EMAIL_HOST
 * exists (smtp).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const isSet = (value: string | undefined) => typeof value === 'string' && value.trim() !== '';

/** Local stand-in for packages/email isSystemEmailConfigured(); same contract. */
function isSystemEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.EMAIL_ENABLE ?? '').trim().toLowerCase() === 'false') return false;
  const requested = (env.EMAIL_PROVIDER_TYPE ?? '').trim().toLowerCase();
  const provider = requested === 'resend' ? 'resend' : requested !== '' ? 'smtp' : isSet(env.RESEND_API_KEY) ? 'resend' : 'smtp';
  return provider === 'resend' ? isSet(env.RESEND_API_KEY) : isSet(env.EMAIL_HOST);
}

const userInsertMock = vi.fn();
const tenantInsertMock = vi.fn();
const sendEmailVerificationMock = vi.fn();

vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    findUserByEmail: vi.fn(async () => undefined),
    findUserByUsername: vi.fn(async () => undefined),
    insert: (...args: unknown[]) => userInsertMock(...args),
  },
}));
vi.mock('@alga-psa/db/models/tenant', () => ({
  default: { insert: (...args: unknown[]) => tenantInsertMock(...args) },
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'hashed-pw' }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), system: vi.fn() },
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (key: string) => key }),
}));
// Password-reset paths of useRegister are not under test here; the real
// service reaches next-auth via getCurrentUser, which does not load in vitest.
vi.mock('../services/PasswordResetService', () => ({ PasswordResetService: {} }));

const EMAIL_KEYS = ['EMAIL_ENABLE', 'EMAIL_PROVIDER_TYPE', 'EMAIL_HOST', 'RESEND_API_KEY'] as const;
const saved: Record<string, string | undefined> = {};

const SIGNUP = {
  username: 'gate-user',
  email: 'gate-user@example.com',
  password: 'Sup3r-secret!',
  clientName: 'Gate Co',
};

async function loadWithEnv(env: Partial<Record<(typeof EMAIL_KEYS)[number], string>>) {
  for (const key of EMAIL_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  vi.resetModules();
  // VERIFY_EMAIL_ENABLED is read at module load.
  const registry = await import('../lib/emailRegistry');
  registry.resetAuthEmailRegistry();
  registry.registerAuthEmailProvider({
    isSystemEmailConfigured: () => isSystemEmailConfigured(),
    getSystemEmailService: async () => ({
      isConfigured: async () => true,
      sendEmailVerification: (params) => sendEmailVerificationMock(params),
    }),
  });
  return import('./useRegister');
}

describe('registerUser verification gate with VERIFY_EMAIL_ENABLED=true', () => {
  beforeEach(() => {
    for (const key of [...EMAIL_KEYS, 'VERIFY_EMAIL_ENABLED', 'HOST', 'SECRET_KEY']) {
      saved[key] = process.env[key];
    }
    process.env.VERIFY_EMAIL_ENABLED = 'true';
    process.env.HOST = 'http://alga.test';
    process.env.SECRET_KEY = 'verification-gate-test-secret';
    userInsertMock.mockReset();
    tenantInsertMock.mockReset();
    sendEmailVerificationMock.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([
    ['SMTP host', { EMAIL_HOST: 'smtp.example.test' }],
    ['Resend key', { RESEND_API_KEY: 're_test_key' }],
  ])(
    'credentials present (%s), EMAIL_ENABLE unset: sends the verification email and creates no account until verified',
    async (_label, env) => {
      const { registerUser, verifyRegisterUser } = await loadWithEnv(env);

      await expect(registerUser(SIGNUP)).resolves.toBe(true);

      expect(sendEmailVerificationMock).toHaveBeenCalledTimes(1);
      const params = sendEmailVerificationMock.mock.calls[0][0];
      expect(params.email).toBe(SIGNUP.email);
      expect(params.verificationUrl).toMatch(/^http:\/\/alga\.test\/auth\/verify-email\?token=.+/);
      // No user or tenant exists yet, so there is nothing to log in with.
      expect(userInsertMock).not.toHaveBeenCalled();
      expect(tenantInsertMock).not.toHaveBeenCalled();

      // Following the emailed link creates the account.
      const token = new URL(params.verificationUrl).searchParams.get('token')!;
      const verified = await verifyRegisterUser(token);
      expect(verified.wasSuccess).toBe(true);
      expect(tenantInsertMock).toHaveBeenCalledTimes(1);
      expect(userInsertMock).toHaveBeenCalledTimes(1);
      expect(userInsertMock.mock.calls[0][1]).toMatchObject({
        email: SIGNUP.email,
        hashed_password: 'hashed-pw',
      });
    },
  );

  it.each([
    ['false', { EMAIL_ENABLE: 'false', EMAIL_HOST: 'smtp.example.test', RESEND_API_KEY: 're_test_key' }],
    [' False ', { EMAIL_ENABLE: ' False ', RESEND_API_KEY: 're_test_key' }],
  ])(
    'credentials present, EMAIL_ENABLE=%j: sends no verification email and creates the account immediately',
    async (_label, env) => {
      const { registerUser } = await loadWithEnv(env);

      await expect(registerUser(SIGNUP)).resolves.toBe(true);

      expect(sendEmailVerificationMock).not.toHaveBeenCalled();
      expect(tenantInsertMock).toHaveBeenCalledTimes(1);
      expect(userInsertMock).toHaveBeenCalledTimes(1);
    },
  );

  it('no credentials, EMAIL_ENABLE unset: sends no verification email and creates the account immediately', async () => {
    const { registerUser } = await loadWithEnv({});

    await expect(registerUser(SIGNUP)).resolves.toBe(true);

    expect(sendEmailVerificationMock).not.toHaveBeenCalled();
    expect(tenantInsertMock).toHaveBeenCalledTimes(1);
    expect(userInsertMock).toHaveBeenCalledTimes(1);
  });

  it('EMAIL_PROVIDER_TYPE=resend without a key is unconfigured: no verification email', async () => {
    const { registerUser } = await loadWithEnv({ EMAIL_PROVIDER_TYPE: 'resend', EMAIL_HOST: 'smtp.example.test' });

    await expect(registerUser(SIGNUP)).resolves.toBe(true);

    expect(sendEmailVerificationMock).not.toHaveBeenCalled();
    expect(userInsertMock).toHaveBeenCalledTimes(1);
  });
});
