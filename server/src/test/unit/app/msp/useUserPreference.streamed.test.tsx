/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  getUserPreference: vi.fn(),
  setUserPreference: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@alga-psa/user-composition/actions', () => actions);
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { useUserPreference } from '@alga-psa/user-composition/hooks';

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

it('renders the local preference while streaming and still saves edits', async () => {
  localStorage.setItem('page-size', '20');
  let resolve!: (value: number) => void;
  const streamedServerValue = new Promise<number>((done) => { resolve = done; });
  const { result } = renderHook(() => useUserPreference('page-size', {
    defaultValue: 10,
    userId: 'user-1',
    streamedServerValue,
    debounceMs: 0,
  }));

  expect(result.current.value).toBe(20);
  expect(result.current.hasResolved).toBe(false);

  await act(async () => { resolve(30); });
  expect(result.current.value).toBe(30);
  expect(result.current.hasResolved).toBe(true);
  expect(actions.getCurrentUser).not.toHaveBeenCalled();
  expect(actions.getUserPreference).not.toHaveBeenCalled();

  act(() => { result.current.setValue(50); });
  await waitFor(() => expect(actions.setUserPreference).toHaveBeenCalledWith('user-1', 'page-size', 50));
});
