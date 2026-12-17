import { describe, expect, it } from 'vitest';
import {
  SALESBUILDR_INTERVAL_CHOICES,
  normalizeSalesbuildrHost,
  parseSalesbuildrSettings,
  salesbuildrApiBase,
  salesbuildrSettingsSchema,
  validateSalesbuildrApiKey,
} from '../src/lib/contracts';

describe('host validation', () => {
  it.each([
    ['https://acme.salesbuildr.com', 'https://acme.salesbuildr.com'],
    ['  https://ACME-2.Salesbuildr.com/ ', 'https://acme-2.salesbuildr.com'],
    ['https://acme.eu1-salesbuildr.com', 'https://acme.eu1-salesbuildr.com'],
    ['https://acme.salesbuildr.com/public-api', 'https://acme.salesbuildr.com'],
    ['https://acme.eu1-salesbuildr.com/public-api/', 'https://acme.eu1-salesbuildr.com'],
  ])('accepts %s', (input, expected) => expect(normalizeSalesbuildrHost(input)).toBe(expected));

  it.each([
    'http://acme.salesbuildr.com', 'https://salesbuildr.com', 'https://a.b.salesbuildr.com', 'https://acme.salesbuildr.com.evil.test',
    'https://evilsalesbuildr.com', 'https://acme.salesbuildr.com:8443', 'https://acme.salesbuildr.com/public-api/v1', 'https://acme.salesbuildr.com/other',
    'https://evil-salesbuildr.com', 'https://acme.evil-salesbuildr.com', 'https://acme.eu1-salesbuildr.com.evil.com', 'https://eu1-salesbuildr.com',
    'https://a.b.eu1-salesbuildr.com', 'https://acme.eu2-salesbuildr.com', 'https://acme.salesbuildr.com/public-api?x=1', 'https://user:pw@acme.salesbuildr.com',
    'https://acme.salesbuildr.com?x=1', 'https://acme.salesbuildr.com/#x', 'https://-acme.salesbuildr.com', 'https:\\\\acme.salesbuildr.com',
    'https://127.0.0.1', 'acme', '', null, 42,
  ])('refuses %s', (input) => expect(() => normalizeSalesbuildrHost(input)).toThrow(/https:\/\/yourcompany\.eu1-salesbuildr|Salesbuildr address/));

  it('uses the deployment override only when it is set', () => {
    expect(salesbuildrApiBase('https://acme.salesbuildr.com', {} as NodeJS.ProcessEnv))
      .toEqual({ base: 'https://acme.salesbuildr.com/public-api', override: false });
    expect(salesbuildrApiBase('https://acme.salesbuildr.com', { SALESBUILDR_API_BASE_URL: 'http://localhost:4150/' } as unknown as NodeJS.ProcessEnv))
      .toEqual({ base: 'http://localhost:4150/public-api', override: true });
  });
});

describe('settings', () => {
  it('applies defaults and drops only the unreadable field', () => {
    expect(parseSalesbuildrSettings('{}')).toMatchObject({ intervalMinutes: 15, includeServices: false, stock: { enabled: true, mode: 'total', locationIds: null } });
    expect(parseSalesbuildrSettings({ intervalMinutes: 45, includeServices: true })).toMatchObject({ intervalMinutes: 15, includeServices: true });
  });

  it('accepts only intervals that repeat evenly within an hour', () => {
    for (const minutes of SALESBUILDR_INTERVAL_CHOICES) expect(60 % minutes).toBe(0);
    expect(salesbuildrSettingsSchema.safeParse({ intervalMinutes: 45 }).success).toBe(false);
  });

  it('refuses a key with whitespace or too short to be one', () => {
    expect(validateSalesbuildrApiKey(' abcdefgh ')).toBe('abcdefgh');
    for (const bad of ['short', 'has space inside', '', undefined]) expect(() => validateSalesbuildrApiKey(bad)).toThrow();
  });
});
