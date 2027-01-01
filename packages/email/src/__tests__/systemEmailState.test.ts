import { describe, expect, it } from 'vitest';
import { resolveSystemEmailState, isSystemEmailConfigured, resolveSystemEmailIntent, getSystemEmailIntentWarning } from '../system/systemEmailState';

type Env = Record<string, string | undefined>;

describe('resolveSystemEmailState', () => {
  const cases: Array<[string, Env, ReturnType<typeof resolveSystemEmailState>]> = [
    ['flag unset + resend key', { RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag empty + resend key', { EMAIL_ENABLE: '', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag "true" + resend key', { EMAIL_ENABLE: 'true', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag "TRUE" + resend key', { EMAIL_ENABLE: 'TRUE', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag "yes" + resend key', { EMAIL_ENABLE: 'yes', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag "0" + resend key', { EMAIL_ENABLE: '0', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
    ['flag "no" + smtp host', { EMAIL_ENABLE: 'no', EMAIL_HOST: 'h' }, { state: 'configured', providerType: 'smtp' }],
    ['flag unset + only EMAIL_HOST', { EMAIL_HOST: 'smtp.example.com' }, { state: 'configured', providerType: 'smtp' }],
    ['resend key wins over host when type unset', { RESEND_API_KEY: 're_x', EMAIL_HOST: 'h' }, { state: 'configured', providerType: 'resend' }],
    ['flag "false" + credentials', { EMAIL_ENABLE: 'false', RESEND_API_KEY: 're_x' }, { state: 'disabled' }],
    ['flag " False " + credentials', { EMAIL_ENABLE: ' False ', EMAIL_HOST: 'h' }, { state: 'disabled' }],
    ['flag "false" + nothing', { EMAIL_ENABLE: 'false' }, { state: 'disabled' }],
    ['no credentials, no flag', {}, { state: 'unconfigured' }],
    ['whitespace-only credentials', { RESEND_API_KEY: '  ', EMAIL_HOST: ' ' }, { state: 'unconfigured' }],
    ['EMAIL_PROVIDER_TYPE=resend without key', { EMAIL_PROVIDER_TYPE: 'resend', EMAIL_HOST: 'h' }, { state: 'unconfigured' }],
    ['EMAIL_PROVIDER_TYPE=smtp without host', { EMAIL_PROVIDER_TYPE: 'smtp', RESEND_API_KEY: 're_x' }, { state: 'unconfigured' }],
    ['EMAIL_PROVIDER_TYPE=smtp with host and a resend key', { EMAIL_PROVIDER_TYPE: 'smtp', EMAIL_HOST: 'h', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'smtp' }],
    ['EMAIL_PROVIDER_TYPE=RESEND with key', { EMAIL_PROVIDER_TYPE: 'RESEND', RESEND_API_KEY: 're_x' }, { state: 'configured', providerType: 'resend' }],
  ];

  it.each(cases)('%s', (_name, env, expected) => {
    expect(resolveSystemEmailState(env as NodeJS.ProcessEnv)).toEqual(expected);
  });

  it('reads process.env by default', () => {
    const saved = { ...process.env };
    try {
      delete process.env.EMAIL_ENABLE;
      delete process.env.EMAIL_PROVIDER_TYPE;
      delete process.env.EMAIL_HOST;
      process.env.RESEND_API_KEY = 're_x';
      expect(isSystemEmailConfigured()).toBe(true);
      process.env.EMAIL_ENABLE = 'false';
      expect(isSystemEmailConfigured()).toBe(false);
    } finally {
      process.env = saved;
    }
  });
});

describe('resolveSystemEmailIntent', () => {
  const cases: Array<[string, Env, unknown]> = [
    ['resend requested, no key', { EMAIL_PROVIDER_TYPE: 'resend' }, { intended: true, providerType: 'resend', missing: 'RESEND_API_KEY' }],
    ['SMTP password, no host', { EMAIL_PASSWORD: 'x' }, { intended: true, providerType: 'smtp', missing: 'EMAIL_HOST' }],
    ['legacy SMTP_USER, no host', { SMTP_USER: 'u' }, { intended: true, providerType: 'smtp', missing: 'EMAIL_HOST' }],
    ['nothing set', {}, { intended: false }],
    ['EMAIL_ENABLE=false', { EMAIL_ENABLE: 'false', EMAIL_PROVIDER_TYPE: 'resend' }, { intended: false }],
    ['compose defaults only', { EMAIL_PROVIDER_TYPE: 'smtp', EMAIL_FROM: 'noreply@example.com', EMAIL_PORT: '587', EMAIL_USERNAME: 'noreply@example.com', RESEND_API_KEY: '' }, { intended: false }],
    ['configured', { EMAIL_HOST: 'h', EMAIL_PASSWORD: 'x' }, { intended: false }],
  ];
  it.each(cases)('%s', (_name, env, expected) => {
    expect(resolveSystemEmailIntent(env as NodeJS.ProcessEnv)).toMatchObject(expected as object);
  });

  it('warning text names the variable and never a value', () => {
    const msg = getSystemEmailIntentWarning({ EMAIL_PASSWORD: 'hunter2-secret' } as Env as NodeJS.ProcessEnv);
    expect(msg).toContain('EMAIL_HOST');
    expect(msg).not.toContain('hunter2-secret');
    expect(getSystemEmailIntentWarning({} as Env as NodeJS.ProcessEnv)).toBeNull();
  });
});
