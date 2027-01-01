import { beforeEach, describe, expect, it, vi } from 'vitest';

const caller = vi.hoisted(() => ({ user: null as any }));

vi.mock('@alga-psa/core/logger', () => ({ default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./getCurrentUser', () => ({
  getCurrentUser: async () => caller.user,
  getCurrentUserWithRevocationCheck: async () => caller.user,
}));
vi.mock('@alga-psa/db', () => ({
  getAdminConnection: vi.fn(),
  runWithTenant: (_tenant: string, run: () => Promise<unknown>) => run(),
}));

import { getWriteOrigin, runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { runWithApiKeyUser } from './apiKeyUserContext';
import { withAuth, withOptionalAuth } from './withAuth';

const user = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal', roles: [] } as any;

describe.each([['withAuth', withAuth], ['withOptionalAuth', withOptionalAuth]] as const)('%s and the write origin', (_name, wrap) => {
  const action = (wrap as typeof withAuth)(async () => getWriteOrigin());
  beforeEach(() => { caller.user = user; });

  it('counts a signed-in caller as the app', async () => {
    expect(await action()).toEqual({ kind: 'ui' });
  });

  it('keeps the origin of an entry point that calls the action', async () => {
    const webhook = { kind: 'inbound_webhook', id: 'hook-1' } as const;
    expect(await runWithWriteOrigin(webhook, () => action())).toEqual(webhook);
  });

  it('claims nothing for a caller that is not a session', async () => {
    expect(await runWithApiKeyUser(user, () => action())).toBeUndefined();
  });
});

it('counts a form open to anybody as the app', async () => {
  caller.user = null;
  expect(await withOptionalAuth(async () => getWriteOrigin())()).toEqual({ kind: 'ui' });
});
