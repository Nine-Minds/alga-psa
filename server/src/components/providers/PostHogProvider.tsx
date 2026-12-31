'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { attachPostHogClient, isPostHogEnabled, posthogConfig } from '@alga-psa/analytics/client';
import type { PostHogConnection } from '@alga-psa/core/posthogConnection';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/hooks';
import {
  PostHogClientProvider,
  usePostHogClient,
  type PostHogClientLike,
} from '@alga-psa/ui/context/PostHogClientContext';

function SuspendedPostHogPageView() {
  const posthogClient = usePostHogClient();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  useEffect(() => {
    if (!posthogClient) return;
    const search = searchParams?.toString() ?? '';
    const url = search ? `${pathname}?${search}` : pathname;
    posthogClient.capture('$pageview', { path: pathname, url });
  }, [posthogClient, pathname, searchParams]);

  return null;
}

// Bearer-token pages: the URL itself is the credential, so analytics must never
// see it (a $pageview would ship the token to a third-party host).
const ANALYTICS_FREE_PATH = /^\/quote\/[^/]+/;

interface PostHogProviderProps {
  children: React.ReactNode;
  // Read by the server at runtime, so one image can serve every region. Null
  // keeps the browser from contacting PostHog.
  connection: PostHogConnection | null;
  // Server-evaluated flags handed to the client so gated UI renders without a
  // flicker. Empty unless a rollout in progress needs it.
  initialFeatureFlags?: Record<string, boolean | string>;
}

export function PostHogProvider({ children, connection, initialFeatureFlags = {} }: PostHogProviderProps) {
  const [posthogClient, setPosthogClient] = useState<PostHogClientLike | null>(null);
  const [isHydrated, setIsHydrated] = useState(false);
  const initialFeatureFlagsRef = useRef(initialFeatureFlags);
  const connectionRef = useRef(connection);

  useEffect(() => {
    setIsHydrated(true);
  }, []);

  useEffect(() => {
    if (!isHydrated) return;

    if (ANALYTICS_FREE_PATH.test(window.location.pathname)) return;

    if (!isPostHogEnabled()) {
      console.log('Usage statistics disabled by ALGA_USAGE_STATS environment variable');
      return;
    }

    const project = connectionRef.current;
    if (!project) return;

    let cancelled = false;
    const loadPostHog = async () => {
      try {
        const { default: posthog } = await import('posthog-js');
        if (cancelled) return;
        posthog.init(project.key, {
          api_host: project.host,
          ui_host: project.uiHost,
          ...posthogConfig.defaultConfig,
          debug: process.env.NODE_ENV === 'development',
          loaded: (client) => {
            if (cancelled) return;
            // IMPORTANT:
            // Do not call `identify()` here.
            //
            // `PostHogUserIdentifier` is responsible for identifying the current session with
            // tenant/user properties and then reloading feature flags.
            //
            // Calling `identify()` here can race with (and overwrite) tenant identification,
            // leaving PostHog with `distinct_id=anonymous_<hostname>` and no tenant properties,
            // which breaks tenant-scoped feature flags for newly logged-in users.
            const adapter = client as unknown as PostHogClientLike;
            attachPostHogClient(adapter);
            setPosthogClient(adapter);
          },
          bootstrap: {
            distinctID: undefined,
            isIdentifiedID: false,
            featureFlags: initialFeatureFlagsRef.current,
          },
          disable_session_recording: posthogConfig.features.sessionRecording === false,
        });
      } catch (error) {
        if (!cancelled) {
          console.error('Failed to lazily load PostHog:', error);
        }
      }
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let idleHandle: number | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    if (typeof win.requestIdleCallback === 'function') {
      idleHandle = win.requestIdleCallback(() => {
        void loadPostHog();
      }, { timeout: 1500 });
    } else {
      timeoutHandle = setTimeout(() => {
        void loadPostHog();
      }, 1500);
    }

    return () => {
      cancelled = true;
      if (idleHandle !== undefined) win.cancelIdleCallback?.(idleHandle);
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    };
  }, [isHydrated]);

  return (
    <PostHogClientProvider client={posthogClient}>
      <FeatureFlagBootstrapProvider initialFeatureFlags={initialFeatureFlagsRef.current}>
        {posthogClient && <SuspendedPostHogPageView />}
        {children}
      </FeatureFlagBootstrapProvider>
    </PostHogClientProvider>
  );
}
