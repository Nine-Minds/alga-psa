import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePostHogConnection } from './posthogConnection';

const env = (values: Record<string, string> = {}) => values as NodeJS.ProcessEnv;

afterEach(() => vi.restoreAllMocks());

describe('resolvePostHogConnection', () => {
  it('keeps the existing US project when nothing is set', () => {
    expect(resolvePostHogConnection(env())).toEqual({
      key: 'phc_RiwIhTqFG1NOWw6TS53fpnj3B7fAGv2Ixx7JD2S4IIn',
      host: 'https://us.i.posthog.com',
      uiHost: 'https://us.posthog.com',
    });
  });

  it('moves host, key and web app together for another region', () => {
    expect(resolvePostHogConnection(env({ POSTHOG_HOST: 'https://eu.i.posthog.com/', POSTHOG_KEY: 'phc_eu' }))).toEqual({
      key: 'phc_eu',
      host: 'https://eu.i.posthog.com',
      uiHost: 'https://eu.posthog.com',
    });
  });

  it('accepts a proxy with its own web app address', () => {
    expect(
      resolvePostHogConnection(
        env({ POSTHOG_HOST: 'https://events.example.test', POSTHOG_KEY: 'phc_x', POSTHOG_UI_HOST: 'https://eu.posthog.com' }),
      ),
    ).toEqual({ key: 'phc_x', host: 'https://events.example.test', uiHost: 'https://eu.posthog.com' });
  });

  it('never sends the US project key to another host', () => {
    expect(resolvePostHogConnection(env({ POSTHOG_HOST: 'https://eu.i.posthog.com' }))).toBeNull();
  });
});
