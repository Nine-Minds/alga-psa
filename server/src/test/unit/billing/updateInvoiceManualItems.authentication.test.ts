import { beforeEach, expect, it, vi } from 'vitest';

const { invokeAuthenticated, hasPermission, actor } = vi.hoisted(() => ({
  invokeAuthenticated: vi.fn(),
  hasPermission: vi.fn(),
  actor: { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' },
}));

vi.mock('@alga-psa/auth', () => {
  class AuthenticationError extends Error {}

  return {
    AuthenticationError,
    withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) => {
      invokeAuthenticated(...args);
      return action(actor, { tenant: 'tenant-1' }, ...args);
    },
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission }));

import { AuthenticationError } from '@alga-psa/auth';
import { updateInvoiceManualItems } from '@alga-psa/billing/actions/invoiceModification';

const changes = { newItems: [], updatedItems: [], removedItemIds: [] };

beforeEach(() => {
  invokeAuthenticated.mockReset();
  hasPermission.mockReset().mockResolvedValue(false);
});

it('serializes authentication rejection from the wrapped manual invoice implementation', async () => {
  invokeAuthenticated.mockImplementation(() => { throw new AuthenticationError(); });

  await expect(updateInvoiceManualItems('invoice-1', changes)).resolves.toEqual({
    success: false,
    code: 'UNAUTHENTICATED',
    params: {},
    message: 'Authentication required',
    error: 'Authentication required',
  });
  expect(invokeAuthenticated).toHaveBeenCalledExactlyOnceWith('invoice-1', changes, undefined);
  expect(hasPermission).not.toHaveBeenCalled();
});

it('checks invoice update permission for the authenticated caller', async () => {
  await expect(updateInvoiceManualItems('invoice-1', changes)).resolves.toMatchObject({
    success: false,
    code: 'PERMISSION_DENIED',
  });
  expect(hasPermission).toHaveBeenCalledExactlyOnceWith(actor, 'invoice', 'update', undefined);
});
