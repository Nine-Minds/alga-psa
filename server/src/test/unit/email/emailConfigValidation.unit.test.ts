import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), system: vi.fn() },
}));

import { validateEmailConfiguration } from '../../../lib/validation/emailConfigValidation';

const KEYS = [
  'EMAIL_ENABLE', 'EMAIL_PROVIDER_TYPE', 'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_FROM',
  'EMAIL_USERNAME', 'EMAIL_PASSWORD', 'RESEND_API_KEY',
] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => { for (const k of KEYS) delete process.env[k]; });
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('validateEmailConfiguration', () => {
  it('raises no warnings when disabled', () => {
    process.env.EMAIL_ENABLE = 'false';
    process.env.EMAIL_HOST = 'smtp.example.com';
    expect(validateEmailConfiguration()).toEqual({ valid: true, warnings: [] });
  });

  it('raises no warnings when unconfigured (no credentials, no flag)', () => {
    expect(validateEmailConfiguration()).toEqual({ valid: true, warnings: [] });
  });

  it('warns (valid stays true) when resend is requested but RESEND_API_KEY is missing', () => {
    process.env.EMAIL_PROVIDER_TYPE = 'resend';
    const result = validateEmailConfiguration();
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('RESEND_API_KEY');
    expect(result.warnings[0]).toContain('will not be sent');
  });

  it('warns when SMTP settings were supplied but EMAIL_HOST is missing, without echoing values', () => {
    process.env.EMAIL_PASSWORD = 'super-secret-value';
    const result = validateEmailConfiguration();
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('EMAIL_HOST');
    expect(result.warnings[0]).not.toContain('super-secret-value');
  });

  it('stays quiet when only compose defaults are present', () => {
    process.env.EMAIL_PROVIDER_TYPE = 'smtp';
    process.env.EMAIL_FROM = 'noreply@example.com';
    process.env.EMAIL_PORT = '587';
    process.env.EMAIL_USERNAME = 'noreply@example.com';
    expect(validateEmailConfiguration()).toEqual({ valid: true, warnings: [] });
  });

  it('stays quiet when EMAIL_ENABLE=false even if resend is requested without a key', () => {
    process.env.EMAIL_ENABLE = 'false';
    process.env.EMAIL_PROVIDER_TYPE = 'resend';
    expect(validateEmailConfiguration()).toEqual({ valid: true, warnings: [] });
  });

  it('validates provider settings when configured with the flag unset', () => {
    process.env.RESEND_API_KEY = 're_short';
    const { warnings } = validateEmailConfiguration();
    expect(warnings.join('\n')).toContain('Auto-detected provider type: resend');
    expect(warnings.join('\n')).toContain('too short');
    expect(warnings.join('\n')).toContain('EMAIL_FROM');
  });

  it('validates SMTP settings when only EMAIL_HOST is set', () => {
    process.env.EMAIL_HOST = 'smtp.example.com';
    process.env.EMAIL_PORT = '99999';
    const { warnings } = validateEmailConfiguration();
    expect(warnings.join('\n')).toContain('EMAIL_USERNAME');
    expect(warnings.join('\n')).toContain('Invalid EMAIL_PORT');
  });
});
