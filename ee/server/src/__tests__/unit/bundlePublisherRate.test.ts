import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

const identity = vi.hoisted(() => ({ tenant: 'tenant-a', user_id: 'user-a', user_type: 'internal' }));
vi.mock('@alga-psa/auth', () => ({
  hasPermission: async () => true,
  withAuth: (handler: Function) => (...args: unknown[]) => handler(identity, { tenant: identity.tenant }, ...args),
}));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));

import { withPublisher } from '../../lib/extensions/bundles/publisherAuth';

describe('publishing request budget', () => {
  it('ignores forwarded addresses and clears only expired actor windows', async () => {
    const invoke = withPublisher(async (publisher, _req: NextRequest) => publisher.tenant);
    for (let request = 0; request < 30; request++) {
      await expect(invoke(new NextRequest('https://example.test', {
        headers: { 'x-forwarded-for': `192.0.2.${request}` },
      }))).resolves.toBe('tenant-a');
    }
    await expect(invoke(new NextRequest('https://example.test', {
      headers: { 'x-forwarded-for': '203.0.113.1' },
    }))).rejects.toMatchObject({ status: 429 });
    identity.tenant = 'tenant-b';
    await expect(invoke(new NextRequest('https://example.test'))).resolves.toBe('tenant-b');
  });

  it('bounds the number of tracked actors and prunes expired windows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 60_001));
    try {
      const invoke = withPublisher(async () => true);
      for (let index = 0; index < 10_000; index++) {
        identity.user_id = `actor-${index}`;
        await invoke();
      }
      identity.user_id = 'new-publisher';
      await expect(invoke()).rejects.toMatchObject({ status: 429 });
      vi.setSystemTime(new Date(Date.now() + 60_001));
      await expect(invoke()).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
