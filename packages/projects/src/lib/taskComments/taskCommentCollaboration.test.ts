import { describe, expect, it, vi } from 'vitest';
import { CoManagedSharedWorkError } from '@alga-psa/co-managed/sharedWorkIdentity';

const admit = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/core/capability', () => ({ serves: async () => ({ served: true }) }));
vi.mock('@alga-psa/co-managed/coManagedWorkspace', () => ({ isCoManagedWorkspace: async () => true }));
vi.mock('@alga-psa/co-managed/nativeTaskCommentAccess', () => ({ admitCoManagedNativeTaskCommentAccess: admit }));
vi.mock('@alga-psa/co-managed/projectTaskAudience', () => ({ projectTaskAudience: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => null,
  getSession: async () => ({ session_id: 's1', user: { id: 'u1', tenant: 't1', user_type: 'internal' } }),
}));

import { COLLABORATION_DENIED, resolveTaskCommentCollaboration } from './taskCommentCollaboration';

const resolve = () => resolveTaskCommentCollaboration({} as any, {} as any, 't1', { user_id: 'u1' }, ['task1'], 'read');

describe('co-managed comment admission failures', () => {
  it('conceals a refusal as a missing comment', async () => {
    admit.mockRejectedValueOnce(new CoManagedSharedWorkError());
    await expect(resolve()).rejects.toThrow(COLLABORATION_DENIED);
  });

  it('rethrows any other fault unchanged', async () => {
    const fault = new Error('Connection terminated');
    admit.mockRejectedValueOnce(fault);
    await expect(resolve()).rejects.toBe(fault);
  });
});
