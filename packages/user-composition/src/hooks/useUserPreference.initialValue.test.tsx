/* @vitest-environment jsdom */

/**
 * A page whose server component has already read a preference (it needed the
 * value to render the right data in the first place) hands it in, and the hook
 * spends no server action on mount: `getCurrentUser` + `getUserPreference` per
 * hook instance was four of the ticket list's fifteen startup calls.
 *
 * The value is authoritative exactly as the server read is — it outranks what
 * this browser last stored — and saving still works.
 */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';

const getCurrentUser = vi.fn(async () => ({ user_id: 'user-1' }));
const getUserPreference = vi.fn(async () => 50);
const setUserPreference = vi.fn(async () => undefined);

vi.mock('../actions', () => ({
  getCurrentUser: (...args: unknown[]) => getCurrentUser(...(args as [])),
  getUserPreference: (...args: unknown[]) => getUserPreference(...(args as [])),
  setUserPreference: (...args: unknown[]) => setUserPreference(...(args as [])),
}));

vi.mock('@alga-psa/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const { useUserPreference } = await import('./useUserPreference');

const KEY = 'tickets_list_page_size';

function Probe({ initialValue }: { initialValue?: number }) {
  const { value, setValue, hasResolved } = useUserPreference<number>(KEY, {
    defaultValue: 10,
    localStorageKey: KEY,
    debounceMs: 0,
    userId: 'user-1',
    ...(initialValue === undefined ? {} : { initialValue }),
  });
  return (
    <div>
      <span data-testid="value">{value}</span>
      <span data-testid="resolved">{hasResolved ? 'resolved' : 'pending'}</span>
      <button id="set-page-size" type="button" onClick={() => setValue(100)}>set</button>
    </div>
  );
}

describe('useUserPreference with a server-read initial value', () => {
  beforeEach(() => {
    getCurrentUser.mockClear();
    getUserPreference.mockClear();
    setUserPreference.mockClear();
    localStorage.clear();
  });

  it('makes no server call on mount and starts on the given value', async () => {
    const view = render(<Probe initialValue={25} />);

    await waitFor(() => expect(view.getByTestId('resolved').textContent).toBe('resolved'));
    expect(view.getByTestId('value').textContent).toBe('25');
    expect(getCurrentUser).not.toHaveBeenCalled();
    expect(getUserPreference).not.toHaveBeenCalled();
  });

  it('outranks a stale localStorage value and brings it into step', async () => {
    localStorage.setItem(KEY, '10');

    const view = render(<Probe initialValue={25} />);

    await waitFor(() => expect(view.getByTestId('resolved').textContent).toBe('resolved'));
    expect(view.getByTestId('value').textContent).toBe('25');
    expect(localStorage.getItem(KEY)).toBe('25');
  });

  it('still saves a change', async () => {
    const view = render(<Probe initialValue={25} />);
    await waitFor(() => expect(view.getByTestId('resolved').textContent).toBe('resolved'));

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('#set-page-size')!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(setUserPreference).toHaveBeenCalledWith('user-1', KEY, 100);
    expect(localStorage.getItem(KEY)).toBe('100');
  });

  it('reads the preference from the server when no value is given', async () => {
    const view = render(<Probe />);

    await waitFor(() => expect(getUserPreference).toHaveBeenCalledWith('user-1', KEY));
    await waitFor(() => expect(view.getByTestId('value').textContent).toBe('50'));
  });
});
