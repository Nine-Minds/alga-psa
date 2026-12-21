// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useClientServiceSummaryTab } from './useClientServiceSummaryTab';

afterEach(cleanup);

it('hides a new client immediately while its scope probe is pending', async () => {
  let resolveB!: (value: boolean) => void;
  const probe = vi.fn((id: string) => id === 'a' ? Promise.resolve(true) : new Promise<boolean>((resolve) => { resolveB = resolve; }));
  const { result, rerender } = renderHook(({ clientId }) => useClientServiceSummaryTab(clientId, probe), { initialProps: { clientId: 'a' } });
  await waitFor(() => expect(result.current.visible).toBe(true));
  rerender({ clientId: 'b' });
  expect(result.current.visible).toBe(false);
  await act(async () => resolveB(false));
  expect(result.current.visible).toBe(false);
  expect(probe).toHaveBeenCalledWith('b');
});

it('fails closed without a probe or when the probe refuses or fails', async () => {
  const missing = renderHook(() => useClientServiceSummaryTab('a'));
  expect(missing.result.current.visible).toBe(false);
  const denied = vi.fn(async () => false);
  const gate = renderHook(() => useClientServiceSummaryTab('a', denied));
  await waitFor(() => expect(gate.result.current.loading).toBe(false));
  expect(gate.result.current.visible).toBe(false);
  const failed = vi.fn(async () => { throw new Error('scope probe failed'); });
  const failure = renderHook(() => useClientServiceSummaryTab('a', failed));
  await waitFor(() => expect(failure.result.current.loading).toBe(false));
  expect(failure.result.current.visible).toBe(false);
});
