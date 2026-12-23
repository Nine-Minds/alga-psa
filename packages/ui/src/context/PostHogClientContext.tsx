'use client';

import React, { createContext, useContext, type ReactNode } from 'react';

/**
 * Minimal structural interface matching the posthog-js client methods used by
 * client components, kept completely free of any `posthog-js` runtime import so
 * PostHog can be dynamically imported after hydration without bloating the
 * initial root bundle.
 */
export interface PostHogClientLike {
  capture: (event: string, properties?: Record<string, any>) => unknown;
  identify: (distinctId?: string, userPropertiesToSet?: Record<string, any>, userPropertiesToSetOnce?: Record<string, any>) => unknown;
  reset?: (resetDeviceId?: boolean) => unknown;
  isFeatureEnabled: (key: string) => boolean | undefined;
  getFeatureFlag: (key: string) => boolean | string | undefined;
  getFeatureFlags?: () => string[];
  featureFlags?: Record<string, any>;
  onFeatureFlags: (callback: () => void) => () => void;
  get_distinct_id?: () => string;
  get_property?: (key: string) => any;
  __loaded?: boolean;
}

export const PostHogClientContext = createContext<PostHogClientLike | null>(null);

export function PostHogClientProvider({
  client,
  children,
}: {
  client: PostHogClientLike | null;
  children: ReactNode;
}) {
  return (
    <PostHogClientContext.Provider value={client}>
      {children}
    </PostHogClientContext.Provider>
  );
}

/**
 * Returns the lazily-loaded PostHog client once initialized, or `null` before
 * PostHog finishes loading (or when analytics are disabled / on `/quote/*`).
 */
export function usePostHogClient(): PostHogClientLike | null {
  return useContext(PostHogClientContext);
}
