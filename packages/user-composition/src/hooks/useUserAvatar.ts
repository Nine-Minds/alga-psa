'use client';

import { useRef } from 'react';
import useSWR, { mutate as globalMutate } from 'swr';
import { getUserAvatarUrlAction } from '../actions';

/** The avatar URL the server already resolved for one user while rendering the page. */
export interface UserAvatarSeed {
  userId: string;
  tenant: string;
  url: string | null;
}

/**
 * Hook to fetch and cache user avatar URL using SWR.
 * When avatar is updated, call refreshAvatar() to invalidate the cache.
 *
 * `seed` is consumed by the first load only, and only when it names this user and tenant; anything
 * else (no seed, a failed or mismatched seed, every later revalidation) calls the action as before.
 */
export function useUserAvatar(
  userId: string | undefined,
  tenant: string | undefined,
  seed?: PromiseLike<UserAvatarSeed | null>,
) {
  const pendingSeed = useRef(seed);
  const { data: avatarUrl, mutate, isLoading } = useSWR(
    userId && tenant ? ['user-avatar', userId, tenant] : null,
    async ([_, id, t]) => {
      const first = pendingSeed.current;
      pendingSeed.current = undefined;
      if (first) {
        const seeded = await Promise.resolve(first).catch(() => null);
        if (seeded && seeded.userId === id && seeded.tenant === t) return seeded.url;
      }
      return getUserAvatarUrlAction(id, t);
    },
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    }
  );

  return { avatarUrl: avatarUrl ?? null, refreshAvatar: mutate, isLoading };
}

/**
 * Utility to invalidate user avatar cache from anywhere (e.g., after upload).
 * Call this after successfully uploading a new avatar.
 */
export function invalidateUserAvatar(userId: string, tenant: string) {
  return globalMutate(['user-avatar', userId, tenant]);
}
