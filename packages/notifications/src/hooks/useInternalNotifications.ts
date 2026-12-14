// @ts-nocheck
// TODO: Action argument count issues
	"use client";
	
	
	import { useState, useEffect, useCallback, useRef, useContext } from 'react';
import { SessionContext } from 'next-auth/react';
import { useActionPolling } from '@alga-psa/ui/hooks';
import type {
  InternalNotification,
  InternalNotificationListResponse,
} from '@alga-psa/notifications';
import {
  getNotificationsAction,
  markAsReadAction,
  markAllAsReadAction,
	} from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import { collectArrivalToasts } from './notificationArrival';
import type { InboxSeedNotification } from './inboxSeed';
import { reduceIncomingCall, type IncomingCallEntry } from './incomingCall';
import { subscribeNotificationSignals } from './notificationSignalTransport';
	
	// Choose the Hocuspocus URL from the build environment, never the hostname,
	// so a dev server reached over a LAN/tailnet address still targets the
	// configured local Hocuspocus instance instead of deriving a same-origin URL.
	// Development: NEXT_PUBLIC_HOCUSPOCUS_URL, defaulting to ws://localhost:1234.
	// Production: NEXT_PUBLIC_HOCUSPOCUS_URL, otherwise ws(s)://{host}/hocuspocus.
	export const getHocuspocusUrl = () => {
	  const configuredUrl = process.env.NEXT_PUBLIC_HOCUSPOCUS_URL;

	  if (process.env.NODE_ENV !== 'production') {
	    return configuredUrl || 'ws://localhost:1234';
	  }

	  if (configuredUrl) {
	    return configuredUrl;
	  }

	  // This hook can be rendered on the server as part of Client Component SSR.
	  // The connection is only opened from a client effect, so the SSR fallback
	  // is never baked into the HTML.
	  if (typeof window === 'undefined') {
	    return configuredUrl || null;
	  }

	  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
	  return `${protocol}//${window.location.host}/hocuspocus`;
	};
	const POLLING_INTERVAL = 30000;
export interface InternalNotificationsSeed {
  tenant: string;
  userId: string;
  /**
   * The shell sends only the fields the bell and dropdown render (see InboxSeedNotification); a later
   * refresh replaces the list with full records from the action.
   */
  response: PromiseLike<{
    notifications: InboxSeedNotification[];
    unread_count: number;
    unread_high?: number;
  }>;
}

interface UseInternalNotificationsOptions {
  initialInbox?: InternalNotificationsSeed;
  tenant: string;
  userId: string;
  limit?: number;
  enablePolling?: boolean;
  /**
   * When false the hook is ring-only: it never reads the inbox, neither on
   * connect, on a `notifications.changed` signal, nor by polling. Used by
   * IncomingCallProvider so its second socket does not double the inbox reads.
   */
  enableInbox?: boolean;
  /**
   * Opt-in. Called with notifications that arrived live (a `notifications.changed`
   * signal refresh) and whose subtype is flagged `toast_on_arrival`. Never called
   * for the initial load, reconnect, polling, or manual refresh. Only one mounted
   * instance should pass this, otherwise each socket would report the same arrival.
   */
  onArrival?: (notifications: InternalNotification[]) => void;
}

interface UseInternalNotificationsReturn {
  notifications: InternalNotification[];
  unreadCount: number;
  // Unread count of `high`-priority notifications, for the priority-aware bell badge.
  highUnreadCount: number;
  isConnected: boolean;
  isLoading: boolean;
  error: string | null;
  markAsRead: (notificationId: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  refresh: () => Promise<void>;
  /** Latest ringing call for this user, until connected/ended, dismiss, or expiry. */
  incomingCall: IncomingCallEntry | null;
  dismissIncomingCall: () => void;
}

const EMPTY = { notifications: [] as InternalNotification[], unreadCount: 0, highUnreadCount: 0 };

export function useInternalNotifications(
  options: UseInternalNotificationsOptions
): UseInternalNotificationsReturn {
  const { tenant, userId, limit = 20, enablePolling = true, enableInbox = true, initialInbox, onArrival } = options;
  const auth = useContext(SessionContext);
  const session = auth?.data;
  const sessionId =
    auth?.status === 'authenticated' && session?.user?.tenant === tenant && session.user.id === userId
      ? session.session_id
      : undefined;
  const socketScope = JSON.stringify([tenant, userId, sessionId]);
  const scope = JSON.stringify([socketScope, limit]);
  const [stream, setStream] = useState<{ scope: string; status: 'available' | 'unauthorized' }>();
  const streamStatus = stream?.scope === socketScope ? stream.status : undefined;
  const retryDeniedRef = useRef<(() => Promise<void> | undefined) | undefined>(undefined);
  const inboxAllowed = useRef(false);
  const canReadInbox = Boolean(sessionId && streamStatus === 'available');
  inboxAllowed.current = canReadInbox;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const requestId = useRef(0);
  const loadedScope = useRef<string | null>(null);
  const pendingInbox = useRef(initialInbox);

  // Ids already seen in this scope, and whether a live signal is awaiting the
  // next read. A signal that lands while a read is in flight is coalesced into
  // that read by useActionPolling; the flag then rides on the next read, which
  // still only toasts unseen, fresh, unread flagged items.
  const seenIds = useRef(new Set<string>());
  const seenScope = useRef<string | null>(null);
  const liveSignalPending = useRef(false);
  const onArrivalRef = useRef(onArrival);
  onArrivalRef.current = onArrival;

  const [inbox, setInbox] = useState({ scope, ...EMPTY });
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(enableInbox);
  const [error, setError] = useState<string | null>(null);
  const [incomingCall, setIncomingCall] = useState<IncomingCallEntry | null>(null);

  const fetchNotifications = useCallback(async () => {
    if (!enableInbox || !inboxAllowed.current) {
      setIsLoading(false);
      return;
    }
    const id = ++requestId.current;
    const fromSignal = liveSignalPending.current;
    liveSignalPending.current = false;
    const current = () => currentScope.current === scope && requestId.current === id && inboxAllowed.current;
    try {
      const seed = pendingInbox.current;
      const matchesSeed = seed?.tenant === tenant && seed?.userId === userId && limit === 20;
      const response = await (matchesSeed ? seed.response : getNotificationsAction({
        tenant,
        user_id: userId,
        limit,
      }));
      if (!current()) return;
      const firstForScope = seenScope.current !== scope;
      if (firstForScope) {
        seenScope.current = scope;
        seenIds.current = new Set();
      }
      const arrivals = collectArrivalToasts(
        seenIds.current,
        response.notifications,
        firstForScope ? 'initial' : fromSignal ? 'signal' : 'other'
      );
      if (arrivals.length > 0) onArrivalRef.current?.(arrivals);
      pendingInbox.current = undefined;
      loadedScope.current = scope;
      setInbox({
        scope,
        notifications: response.notifications,
        unreadCount: response.unread_count,
        // Prefer the server's authoritative unread-high count; fall back to
        // deriving it from the loaded page for older payloads.
        highUnreadCount:
          typeof response.unread_high === 'number'
            ? response.unread_high
            : response.notifications.filter((n) => !n.is_read && n.priority === 'high').length,
      });
      setError(null);
    } catch (err) {
      // A failed read must not leave earlier content looking current, and a
      // response for a previous identity is ignored.
      if (!current()) return;
      loadedScope.current = scope;
      setInbox({ scope, ...EMPTY });
      setError('Failed to load notifications');
      throw err;
    } finally {
      if (current()) setIsLoading(false);
    }
  }, [enableInbox, scope, tenant, userId, limit]);

  const { runNow: refreshNow } = useActionPolling(fetchNotifications, {
    intervalMs: POLLING_INTERVAL,
    // The socket only signals; polling is the fallback while it is down.
    enabled: enablePolling && enableInbox && !isConnected && canReadInbox,
    runImmediately: false,
  });

  useEffect(() => {
    if (!enableInbox || !canReadInbox) return undefined;
    let active = true;
    setIsLoading(true);
    setError(null);
    void refreshNow().then(() => {
      // Polling coalesces concurrent requests. If this waited on a previous
      // identity's request, read the new scope once that settles.
      if (active && inboxAllowed.current && currentScope.current === scope && loadedScope.current !== scope) {
        void refreshNow();
      }
    });
    return () => {
      active = false;
      requestId.current++;
    };
  }, [enableInbox, canReadInbox, scope, refreshNow]);

  useEffect(() => {
    const url = getHocuspocusUrl();
    setIsConnected(false);
    setStream(undefined);
    setInbox({ scope: '', ...EMPTY });
    loadedScope.current = null;
    // A ring belongs to one identity's socket; never let it outlive that socket.
    setIncomingCall(null);
    if (!url || !tenant || !userId || !sessionId) return undefined;

    // The socket is shared by every hook instance for this authenticated session (bell and incoming-call surface).
    const subscription = subscribeNotificationSignals({ url, tenant, userId, sessionId }, {
      onStatusChange: (status) => {
        if (status === 'unauthorized') {
          inboxAllowed.current = false;
          requestId.current++;
          loadedScope.current = null;
          setIncomingCall(null);
          setInbox({ scope: '', ...EMPTY });
          setIsLoading(false);
          setStream({ scope: socketScope, status: 'unauthorized' });
          return;
        }
        inboxAllowed.current = true;
        setStream({ scope: socketScope, status: 'available' });
      },
      onConnectionChange: (connected) => {
        setIsConnected(connected);
        if (connected) void refreshNow();
      },
      onSignal: (signal) => {
        if (signal.type === 'notifications.changed') {
          liveSignalPending.current = true;
          void refreshNow();
          return;
        }
        // The ring is transient UI state on the same per-connection filtered
        // stateless channel. It is never merged into the inbox nor read back
        // from a document, so no later connection can replay it.
        if (signal.type === 'telephony.incoming_call') {
          setIncomingCall((current) => reduceIncomingCall(current, signal.entry));
        }
      },
    });
    retryDeniedRef.current = subscription.retryIfDenied;
    return () => {
      retryDeniedRef.current = undefined;
      subscription.unsubscribe();
    };
  }, [tenant, userId, sessionId, socketScope, refreshNow]);

  useEffect(() => {
    retryDeniedRef.current?.();
  }, [session?.expires]);

  const refresh = useCallback(() => {
    if (!inboxAllowed.current) return retryDeniedRef.current?.() ?? Promise.resolve();
    return refreshNow();
  }, [refreshNow]);

  const markAsRead = useCallback(
    async (notificationId: string) => {
      try {
        await markAsReadAction(tenant, userId, notificationId);
        await refreshNow();
      } catch (err) {
        console.error('Failed to mark notification as read:', err);
      }
    },
    [tenant, userId, refreshNow]
  );

  const markAllAsRead = useCallback(async () => {
    try {
      await markAllAsReadAction(tenant, userId);
      await refreshNow();
    } catch (err) {
      console.error('Failed to mark all notifications as read:', err);
    }
  }, [tenant, userId, refreshNow]);

  const dismissIncomingCall = useCallback(() => setIncomingCall(null), []);

  const visible = canReadInbox && inbox.scope === scope ? inbox : EMPTY;
  return {
    notifications: visible.notifications,
    unreadCount: visible.unreadCount,
    highUnreadCount: visible.highUnreadCount,
    isConnected: canReadInbox && isConnected,
    isLoading: Boolean(sessionId && enableInbox && (streamStatus === undefined || (canReadInbox && isLoading))),
    error: streamStatus === 'unauthorized' ? 'Failed to load notifications' : canReadInbox ? error : null,
    markAsRead,
    markAllAsRead,
    refresh,
    incomingCall: canReadInbox ? incomingCall : null,
    dismissIncomingCall,
  };
}
