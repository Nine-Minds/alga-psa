import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeploymentUrlNotConfiguredError,
  computeCanonicalHost,
  resolveAppUrl,
} from './deploymentUrls';
import { resolveWebhookBaseUrl } from './webhookUrl';

const SETTINGS = [
  'NGROK_URL',
  'PUBLIC_WEBHOOK_BASE_URL',
  'APPLICATION_URL',
  'NEXT_PUBLIC_APP_URL',
  'NEXT_PUBLIC_BASE_URL',
  'NEXTAUTH_URL',
];

beforeEach(() => {
  for (const name of SETTINGS) vi.stubEnv(name, '');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('APP_ENV', 'production');
});
afterEach(() => vi.unstubAllEnvs());

describe('deployment addresses', () => {
  it('builds every address from the one setting a self-hosted install must have', () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://psa.example.test/');
    expect(resolveAppUrl()).toBe('https://psa.example.test');
    expect(resolveWebhookBaseUrl()).toBe('https://psa.example.test');
    expect(computeCanonicalHost('abcdef1-2345')).toBe('abcdef1.portal.psa.example.test');
  });

  it('refuses to guess in production and names the settings to use', () => {
    expect(() => resolveAppUrl()).toThrow(DeploymentUrlNotConfiguredError);
    expect(() => resolveWebhookBaseUrl()).toThrow(/webhooks.*PUBLIC_WEBHOOK_BASE_URL.*NEXTAUTH_URL/);
    expect(() => computeCanonicalHost('abcdef1')).toThrow(/NEXTAUTH_URL/);
    vi.stubEnv('NEXTAUTH_URL', 'not a url');
    expect(() => computeCanonicalHost('abcdef1')).toThrow(/not a valid URL/);
  });

  it('defaults to localhost outside production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('APP_ENV', 'development');
    expect(resolveAppUrl()).toBe('http://localhost:3000');
    expect(resolveWebhookBaseUrl()).toBe('http://localhost:3000');
  });

  it('uses a tunnel for webhooks in development only', () => {
    vi.stubEnv('NGROK_URL', 'https://tunnel.example.test/');
    vi.stubEnv('NEXTAUTH_URL', 'https://psa.example.test');
    expect(resolveWebhookBaseUrl()).toBe('https://psa.example.test');
    vi.stubEnv('NODE_ENV', 'development');
    expect(resolveWebhookBaseUrl()).toBe('https://tunnel.example.test');
  });
});
