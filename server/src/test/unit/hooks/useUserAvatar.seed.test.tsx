/** @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const action = vi.hoisted(() => vi.fn());
vi.mock('../../../../../packages/user-composition/src/actions', () => ({ getUserAvatarUrlAction: action }));
import { useUserAvatar } from '../../../../../packages/user-composition/src/hooks/useUserAvatar';

const wrapper = ({ children }: { children: React.ReactNode }) =>
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>;

beforeEach(() => action.mockReset().mockResolvedValue('/fetched.png'));
afterEach(cleanup);

it('uses a seed for the same user and tenant without calling the action', async () => {
  const seed = Promise.resolve({ userId: 'u1', tenant: 't1', url: '/seeded.png' });
  const { result } = renderHook(() => useUserAvatar('u1', 't1', seed), { wrapper });
  await waitFor(() => expect(result.current.avatarUrl).toBe('/seeded.png'));
  expect(action).not.toHaveBeenCalled();
});

it('accepts a seeded null (no avatar) as the answer', async () => {
  const seed = Promise.resolve({ userId: 'u1', tenant: 't1', url: null });
  const { result } = renderHook(() => useUserAvatar('u1', 't1', seed), { wrapper });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.avatarUrl).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it('falls back to the action for a failed or mismatched seed, and for revalidation', async () => {
  const mismatched = Promise.resolve({ userId: 'other', tenant: 't1', url: '/other.png' });
  const { result } = renderHook(() => useUserAvatar('u1', 't1', mismatched), { wrapper });
  await waitFor(() => expect(result.current.avatarUrl).toBe('/fetched.png'));
  expect(action).toHaveBeenCalledTimes(1);

  action.mockResolvedValue('/after-upload.png');
  await result.current.refreshAvatar();
  await waitFor(() => expect(result.current.avatarUrl).toBe('/after-upload.png'));

  cleanup();
  action.mockClear();
  const failed = renderHook(() => useUserAvatar('u1', 't1', ({ then: (_ok: unknown, fail: (e: unknown) => void) => fail(new Error('x')) }) as PromiseLike<never>), { wrapper });
  await waitFor(() => expect(failed.result.current.avatarUrl).toBe('/after-upload.png'));
  expect(action).toHaveBeenCalledTimes(1);
});
