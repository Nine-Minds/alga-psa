import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermissionMock = vi.fn();
vi.mock('../rbac', () => ({ hasPermission: (...args: unknown[]) => hasPermissionMock(...args) }));

import { permitsContactRecordRead, type ClientScopeContext } from '../clientScopeAuthorization';

const conn = {} as any;
const msp = { user_id: 'u1', tenant: 't1', user_type: 'internal', roles: [] } as any;
const owner = { contactNameId: 'contact-1', clientId: 'client-1' };

function scope(permitted: { client?: boolean; contact?: boolean } = {}): ClientScopeContext {
  return {
    narrowing: vi.fn() as any,
    permits: vi.fn(async (resource: 'client' | 'contact') => permitted[resource] ?? true),
  };
}

describe('permitsContactRecordRead: may this user read a contact (and its client) it did not load?', () => {
  beforeEach(() => {
    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);
  });

  it('yes for an MSP user with contact and client read whose scope includes both', async () => {
    const context = scope();
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, context)).toBe(true);
    expect(context.permits).toHaveBeenCalledWith('client', 'client-1');
    expect(context.permits).toHaveBeenCalledWith('contact', 'contact-1');
  });

  it('yes for an API service account with the same read permissions and scope', async () => {
    expect(await permitsContactRecordRead(conn, 't1', { ...msp, user_type: 'service' }, owner, scope())).toBe(true);
  });

  it('no for a client portal user', async () => {
    expect(await permitsContactRecordRead(conn, 't1', { ...msp, user_type: 'client' }, owner, scope())).toBe(false);
  });

  it('no without contact read', async () => {
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => resource !== 'contact');
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, scope())).toBe(false);
  });

  it('no without client read when the contact has a client; client read is not needed for a contact with none', async () => {
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => resource !== 'client');
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, scope())).toBe(false);
    expect(await permitsContactRecordRead(conn, 't1', msp, { contactNameId: 'contact-1', clientId: null }, scope())).toBe(true);
  });

  it('no when the bundle scope excludes the client or the contact', async () => {
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, scope({ client: false }))).toBe(false);
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, scope({ contact: false }))).toBe(false);
  });

  it('no when the decision cannot be made', async () => {
    hasPermissionMock.mockRejectedValue(new Error('db down'));
    expect(await permitsContactRecordRead(conn, 't1', msp, owner, scope())).toBe(false);
  });
});
