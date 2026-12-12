// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const checkCurrentUserPermissionMock = vi.fn();

vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: (...args: unknown[]) => checkCurrentUserPermissionMock(...args),
}));

import { useClientUpdatePermission } from './useClientUpdatePermission';

describe('useClientUpdatePermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults to false while loading and resolves to true when client:update is granted', async () => {
    let resolvePermission!: (value: boolean) => void;
    checkCurrentUserPermissionMock.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolvePermission = resolve;
      })
    );

    const { result } = renderHook(() => useClientUpdatePermission());
    expect(result.current.canUpdate).toBe(false);
    expect(result.current.loading).toBe(true);

    resolvePermission(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canUpdate).toBe(true);
    expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('client', 'update');
  });

  it('resolves to false when client:update is denied', async () => {
    checkCurrentUserPermissionMock.mockResolvedValue(false);

    const { result } = renderHook(() => useClientUpdatePermission());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canUpdate).toBe(false);
  });

  it('fails closed to false when the permission probe throws', async () => {
    checkCurrentUserPermissionMock.mockRejectedValue(new Error('rbac unavailable'));

    const { result } = renderHook(() => useClientUpdatePermission());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canUpdate).toBe(false);
  });
});
