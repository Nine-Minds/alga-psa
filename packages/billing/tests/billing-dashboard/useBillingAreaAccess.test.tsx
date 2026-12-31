// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const checkCurrentUserPermissions = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({ checkCurrentUserPermissions }));

import { useBillingAreaAccess } from '../../src/components/billing-dashboard/useBillingAreaAccess';

const AREAS = ['contracts', 'pricing'] as const;

function results(untaggedRead: boolean, contracts: boolean, pricing: boolean) {
  return [
    { resource: 'billing', action: 'read', granted: untaggedRead },
    { resource: 'billing', action: 'read', granted: contracts },
    { resource: 'billing', action: 'read', granted: pricing },
  ];
}

describe('useBillingAreaAccess', () => {
  beforeEach(() => {
    checkCurrentUserPermissions.mockReset();
  });

  it('asks nothing and narrows nothing when disabled', () => {
    const { result } = renderHook(() => useBillingAreaAccess(false, AREAS));

    expect(result.current).toEqual({ narrowed: false, permittedAreas: [] });
    expect(checkCurrentUserPermissions).not.toHaveBeenCalled();
  });

  it('keeps the full dashboard when the untagged billing read is granted, as without any bundle', async () => {
    checkCurrentUserPermissions.mockResolvedValue(results(true, true, true));

    const { result } = renderHook(() => useBillingAreaAccess(true, AREAS));

    await waitFor(() => expect(checkCurrentUserPermissions).toHaveBeenCalledTimes(1));
    expect(checkCurrentUserPermissions).toHaveBeenCalledWith([
      { resource: 'billing', action: 'read' },
      { resource: 'billing', action: 'read', billingAreas: ['contracts'] },
      { resource: 'billing', action: 'read', billingAreas: ['pricing'] },
    ]);
    expect(result.current).toEqual({ narrowed: false, permittedAreas: [] });
  });

  it('does not narrow a user who holds no billing read at all', async () => {
    checkCurrentUserPermissions.mockResolvedValue(results(false, false, false));

    const { result } = renderHook(() => useBillingAreaAccess(true, AREAS));

    await waitFor(() => expect(checkCurrentUserPermissions).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual({ narrowed: false, permittedAreas: [] });
  });

  it('narrows to the areas a bundle grants when the untagged read is refused', async () => {
    checkCurrentUserPermissions.mockResolvedValue(results(false, true, false));

    const { result } = renderHook(() => useBillingAreaAccess(true, AREAS));

    await waitFor(() => expect(result.current).toEqual({ narrowed: true, permittedAreas: ['contracts'] }));
  });

  it('does not narrow when the permission check fails', async () => {
    checkCurrentUserPermissions.mockRejectedValue(new Error('offline'));

    const { result } = renderHook(() => useBillingAreaAccess(true, AREAS));

    await waitFor(() => expect(checkCurrentUserPermissions).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual({ narrowed: false, permittedAreas: [] });
  });
});
