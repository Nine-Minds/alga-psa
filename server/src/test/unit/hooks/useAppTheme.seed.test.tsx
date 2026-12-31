/** @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const theme = vi.hoisted(() => ({ setTheme: vi.fn(), current: 'light' }));
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: theme.current, setTheme: theme.setTheme, resolvedTheme: theme.current }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ status: 'authenticated' }) }));
import { ThemeActionsProvider, useAppTheme } from '../../../../../packages/ui/src/hooks/useAppTheme';

const getPreference = vi.fn();
const actions = { getPreference, savePreference: vi.fn().mockResolvedValue(undefined) };
const wrapper = ({ children }: { children: React.ReactNode }) => <ThemeActionsProvider actions={actions}>{children}</ThemeActionsProvider>;

beforeEach(() => { theme.setTheme.mockReset(); getPreference.mockReset().mockResolvedValue('dark'); theme.current = 'light'; });
afterEach(cleanup);

it('applies the seeded preference without calling the action', async () => {
  const { result } = renderHook(() => useAppTheme(Promise.resolve({ preference: 'dark' as const })), { wrapper });
  await waitFor(() => expect(result.current.hasLoadedFromDb).toBe(true));
  expect(theme.setTheme).toHaveBeenCalledWith('dark');
  expect(getPreference).not.toHaveBeenCalled();
});

it('a seeded null means no saved preference: system', async () => {
  const { result } = renderHook(() => useAppTheme(Promise.resolve({ preference: null })), { wrapper });
  await waitFor(() => expect(result.current.hasLoadedFromDb).toBe(true));
  expect(theme.setTheme).toHaveBeenCalledWith('system');
  expect(getPreference).not.toHaveBeenCalled();
});

it('asks the action when the shell could not read it', async () => {
  const { result } = renderHook(() => useAppTheme(Promise.resolve(null)), { wrapper });
  await waitFor(() => expect(result.current.hasLoadedFromDb).toBe(true));
  expect(getPreference).toHaveBeenCalledTimes(1);
  expect(theme.setTheme).toHaveBeenCalledWith('dark');
});

it('does not save a theme the server already holds, and still saves one it does not', async () => {
  actions.savePreference.mockClear();
  theme.current = 'dark';
  const matching = renderHook(() => useAppTheme(Promise.resolve({ preference: 'dark' as const })), { wrapper });
  await waitFor(() => expect(matching.result.current.hasLoadedFromDb).toBe(true));
  expect(actions.savePreference).not.toHaveBeenCalled();
  matching.unmount();

  theme.current = 'system';
  const noSavedPreference = renderHook(() => useAppTheme(Promise.resolve({ preference: null })), { wrapper });
  await waitFor(() => expect(noSavedPreference.result.current.hasLoadedFromDb).toBe(true));
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledWith('system'));
});

it('holds the first save until the seeded load has finished', async () => {
  actions.savePreference.mockClear();
  theme.current = 'light';
  let release: (value: { preference: 'light' }) => void = () => undefined;
  const seed = new Promise<{ preference: 'light' }>((resolve) => { release = resolve; });
  const view = renderHook(() => useAppTheme(seed), { wrapper });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(actions.savePreference).not.toHaveBeenCalled();
  release({ preference: 'light' });
  await waitFor(() => expect(view.result.current.hasLoadedFromDb).toBe(true));
  expect(actions.savePreference).not.toHaveBeenCalled();
});

it('a theme change while the seed is pending does not fall through to the action', async () => {
  getPreference.mockClear();
  theme.current = 'light';
  let release: (value: { preference: 'dark' }) => void = () => undefined;
  const seed = new Promise<{ preference: 'dark' }>((resolve) => { release = resolve; });
  const view = renderHook(() => useAppTheme(seed), { wrapper });
  theme.current = 'dark'; // next-themes reports a new theme, so the load effect re-runs
  view.rerender();
  release({ preference: 'dark' });
  await waitFor(() => expect(view.result.current.hasLoadedFromDb).toBe(true));
  expect(getPreference).not.toHaveBeenCalled();
});

it('saves a switch back to the seeded theme after a different one was saved', async () => {
  actions.savePreference.mockClear();
  theme.current = 'light';
  const view = renderHook(() => useAppTheme(Promise.resolve({ preference: 'light' as const })), { wrapper });
  await waitFor(() => expect(view.result.current.hasLoadedFromDb).toBe(true));
  expect(actions.savePreference).not.toHaveBeenCalled();

  theme.current = 'dark';
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledTimes(1));
  expect(actions.savePreference).toHaveBeenLastCalledWith('dark');

  theme.current = 'light';
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledTimes(2));
  expect(actions.savePreference).toHaveBeenLastCalledWith('light');
});

it('a failed save clears the confirmed value so the next change saves', async () => {
  actions.savePreference.mockClear();
  theme.current = 'light';
  const view = renderHook(() => useAppTheme(Promise.resolve({ preference: 'light' as const })), { wrapper });
  await waitFor(() => expect(view.result.current.hasLoadedFromDb).toBe(true));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  actions.savePreference.mockRejectedValueOnce(new Error('offline'));
  theme.current = 'dark';
  view.rerender();
  await waitFor(() => expect(errorSpy).toHaveBeenCalled());
  theme.current = 'light';
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenLastCalledWith('light'));
  errorSpy.mockRestore();
});

it('a switch back while the previous save is still in flight is saved too', async () => {
  actions.savePreference.mockClear();
  theme.current = 'light';
  const view = renderHook(() => useAppTheme(Promise.resolve({ preference: 'light' as const })), { wrapper });
  await waitFor(() => expect(view.result.current.hasLoadedFromDb).toBe(true));

  let resolveDark: () => void = () => undefined;
  actions.savePreference.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveDark = resolve; }));
  theme.current = 'dark';
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledTimes(1));

  theme.current = 'light'; // the Dark save has not resolved yet
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledTimes(2));
  expect(actions.savePreference).toHaveBeenLastCalledWith('light');

  resolveDark(); // a late older save must not mark Dark as confirmed
  await new Promise((resolve) => setTimeout(resolve, 20));
  theme.current = 'dark';
  view.rerender();
  await waitFor(() => expect(actions.savePreference).toHaveBeenCalledTimes(3));
  expect(actions.savePreference).toHaveBeenLastCalledWith('dark');
});
