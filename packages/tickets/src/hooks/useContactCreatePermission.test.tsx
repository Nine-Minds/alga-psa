/** @vitest-environment jsdom */
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const checkCurrentUserPermissions = vi.fn();
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: (...args: unknown[]) => checkCurrentUserPermissions(...args),
}));

import { useContactCreatePermission } from './useContactCreatePermission';

describe('useContactCreatePermission', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is false while loading, then true when contact:create is granted', async () => {
    checkCurrentUserPermissions.mockResolvedValue([{ resource: 'contact', action: 'create', granted: true }]);
    const { result } = renderHook(() => useContactCreatePermission());
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(checkCurrentUserPermissions).toHaveBeenCalledWith([{ resource: 'contact', action: 'create' }]);
  });

  it('stays false when not granted', async () => {
    checkCurrentUserPermissions.mockResolvedValue([{ resource: 'contact', action: 'create', granted: false }]);
    const { result } = renderHook(() => useContactCreatePermission());
    await waitFor(() => expect(checkCurrentUserPermissions).toHaveBeenCalled());
    expect(result.current).toBe(false);
  });

  it('stays false when the check fails', async () => {
    checkCurrentUserPermissions.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useContactCreatePermission());
    await waitFor(() => expect(checkCurrentUserPermissions).toHaveBeenCalled());
    expect(result.current).toBe(false);
  });

  it('uses a boolean seed on the first render and never calls the client check', () => {
    checkCurrentUserPermissions.mockReturnValue(new Promise(() => {}));
    const granted = renderHook(() => useContactCreatePermission(true));
    expect(granted.result.current).toBe(true);
    const denied = renderHook(() => useContactCreatePermission(false));
    expect(denied.result.current).toBe(false);
    expect(checkCurrentUserPermissions).not.toHaveBeenCalled();
  });

  it('falls back to the client check when the seed is null or absent', async () => {
    checkCurrentUserPermissions.mockResolvedValue([{ resource: 'contact', action: 'create', granted: true }]);
    const { result } = renderHook(() => useContactCreatePermission(null));
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(checkCurrentUserPermissions).toHaveBeenCalledTimes(1);
  });
});
