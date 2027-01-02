// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const getClientLogoChangeAccessMock = vi.fn();

vi.mock('@alga-psa/clients/actions', () => ({
  getClientLogoChangeAccess: (...args: unknown[]) => getClientLogoChangeAccessMock(...args),
}));

import { useClientLogoChangeAccess } from './useClientLogoChangeAccess';

describe('useClientLogoChangeAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults to false while loading and resolves to true when logo changes are allowed', async () => {
    let resolveAccess!: (value: boolean) => void;
    getClientLogoChangeAccessMock.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveAccess = resolve;
      })
    );

    const { result } = renderHook(() => useClientLogoChangeAccess('client-1'));
    expect(result.current.canChangeLogo).toBe(false);
    expect(result.current.loading).toBe(true);

    resolveAccess(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canChangeLogo).toBe(true);
    expect(getClientLogoChangeAccessMock).toHaveBeenCalledWith('client-1');
  });

  it('resolves to false when logo changes are restricted', async () => {
    getClientLogoChangeAccessMock.mockResolvedValue(false);

    const { result } = renderHook(() => useClientLogoChangeAccess('client-1'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canChangeLogo).toBe(false);
  });

  it('fails closed to false when the access probe rejects', async () => {
    getClientLogoChangeAccessMock.mockRejectedValue(new Error('probe unavailable'));

    const { result } = renderHook(() => useClientLogoChangeAccess('client-1'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canChangeLogo).toBe(false);
  });

  it('uses a prefetched promise without re-querying and falls back when the promise resolves undefined', async () => {
    let resolvePrefetch!: (value: boolean | undefined) => void;
    const prefetched = new Promise<boolean | undefined>((resolve) => {
      resolvePrefetch = resolve;
    });

    const { result } = renderHook(() => useClientLogoChangeAccess('client-1', prefetched));
    expect(result.current.canChangeLogo).toBe(false);
    expect(result.current.loading).toBe(true);

    resolvePrefetch(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canChangeLogo).toBe(true);
    expect(getClientLogoChangeAccessMock).not.toHaveBeenCalled();

    getClientLogoChangeAccessMock.mockResolvedValue(false);
    const { result: fallbackResult } = renderHook(() =>
      useClientLogoChangeAccess('client-2', Promise.resolve(undefined))
    );
    await waitFor(() => expect(fallbackResult.current.loading).toBe(false));
    expect(fallbackResult.current.canChangeLogo).toBe(false);
    expect(getClientLogoChangeAccessMock).toHaveBeenCalledWith('client-2');
  });
});
