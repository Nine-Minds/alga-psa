/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useContactUpdatePermission } from './useContactUpdatePermission';

const hoisted = vi.hoisted(() => ({
  checkCurrentUserPermission: vi.fn(),
}));

vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: hoisted.checkCurrentUserPermission,
}));

describe('useContactUpdatePermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts fail-closed while the permission probe is pending and resolves true when granted', async () => {
    let resolveProbe!: (value: boolean) => void;
    hoisted.checkCurrentUserPermission.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }),
    );

    const { result } = renderHook(() => useContactUpdatePermission());

    expect(result.current).toEqual({ canUpdate: false, loading: true });
    expect(hoisted.checkCurrentUserPermission).toHaveBeenCalledTimes(1);
    expect(hoisted.checkCurrentUserPermission).toHaveBeenCalledWith('contact', 'update');

    resolveProbe(true);

    await waitFor(() => {
      expect(result.current).toEqual({ canUpdate: true, loading: false });
    });
  });

  it('resolves false when permission is denied', async () => {
    hoisted.checkCurrentUserPermission.mockResolvedValue(false);

    const { result } = renderHook(() => useContactUpdatePermission());

    expect(result.current).toEqual({ canUpdate: false, loading: true });

    await waitFor(() => {
      expect(result.current).toEqual({ canUpdate: false, loading: false });
    });
  });

  it('fails closed when the permission probe rejects', async () => {
    hoisted.checkCurrentUserPermission.mockRejectedValue(new Error('rbac unavailable'));

    const { result } = renderHook(() => useContactUpdatePermission());

    await waitFor(() => {
      expect(result.current).toEqual({ canUpdate: false, loading: false });
    });
  });

  it('fails closed when the permission probe throws synchronously', async () => {
    hoisted.checkCurrentUserPermission.mockImplementation(() => {
      throw new Error('unexpected sync failure');
    });

    const { result } = renderHook(() => useContactUpdatePermission());

    await waitFor(() => {
      expect(result.current).toEqual({ canUpdate: false, loading: false });
    });
  });

  it.each([true, false])('short-circuits synchronously without RPC when provided boolean=%s', (provided) => {
    const { result } = renderHook(() => useContactUpdatePermission(provided));

    expect(result.current).toEqual({ canUpdate: provided, loading: false });
    expect(hoisted.checkCurrentUserPermission).not.toHaveBeenCalled();
  });

  it('supports a provided PromiseLike permission and fails closed until it resolves', async () => {
    let resolveProvided!: (value: boolean) => void;
    const provided = new Promise<boolean>((resolve) => {
      resolveProvided = resolve;
    });

    const { result } = renderHook(() => useContactUpdatePermission(provided));

    expect(result.current).toEqual({ canUpdate: false, loading: true });
    expect(hoisted.checkCurrentUserPermission).not.toHaveBeenCalled();

    resolveProvided(true);

    await waitFor(() => {
      expect(result.current).toEqual({ canUpdate: true, loading: false });
    });
  });

  it('ignores late probe resolution after unmount', async () => {
    let resolveProbe!: (value: boolean) => void;
    hoisted.checkCurrentUserPermission.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }),
    );

    const { result, unmount } = renderHook(() => useContactUpdatePermission());
    expect(result.current).toEqual({ canUpdate: false, loading: true });

    unmount();
    resolveProbe(true);

    await Promise.resolve();
    expect(result.current).toEqual({ canUpdate: false, loading: true });
  });
});
