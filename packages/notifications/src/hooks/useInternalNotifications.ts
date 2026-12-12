// @ts-nocheck
// TODO: Action argument count issues
	"use client";
	
	
	import { useState, useEffect, useCallback, useRef, useContext } from 'react';
	import * as Y from 'yjs';
	import { HocuspocusProvider } from '@hocuspocus/provider';
import { SessionContext } from 'next-auth/react';
import { requestNotificationLiveToken } from './notificationLiveToken';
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
import { reduceIncomingCall, type IncomingCallEntry } from './incomingCall';
	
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
	const MAX_RECONNECT_DELAY = 30000;
	const INITIAL_RECONNECT_DELAY = 1000;

interface UseInternalNotificationsOptions {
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
  const { tenant, userId, limit = 20, enablePolling = true, enableInbox = true, onArrival } = options;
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
      const response: InternalNotificationListResponse = await getNotificationsAction({
        tenant,
        user_id: userId,
        limit,
      });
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

    let disposed = false;
    let request: ReturnType<typeof requestNotificationLiveToken> | undefined;
    let unauthorized = false;
    let delay = INITIAL_RECONNECT_DELAY;
    let provider: HocuspocusProvider | undefined;
    let ydoc: Y.Doc | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const destroy = () => {
      const old = provider;
      provider = undefined;
      old?.destroy();
      // This provider owns its socket. Hocuspocus v2 detaches the document but
      // leaves the socket's connection-check interval alive after destroy().
      old?.configuration.websocketProvider.destroy();
      ydoc?.destroy();
      ydoc = undefined;
    };

    const schedule = (wait: number) => {
      if (disposed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void connect();
      }, wait);
    };

    const backoff = () => {
      schedule(delay);
      delay = Math.min(MAX_RECONNECT_DELAY, delay * 2);
    };

    const connect = async () => {
      if (disposed || request) return;
      if (timer) clearTimeout(timer);
      timer = undefined;
      destroy();
      setIsConnected(false);
      const attempt = requestNotificationLiveToken(tenant, userId, sessionId);
      request = attempt;
      try {
        const access = await attempt.promise;
        if (disposed) return;
        unauthorized = access.status === 'unauthorized';
        if (access.status === 'unauthorized') {
          inboxAllowed.current = false;
          requestId.current++;
          loadedScope.current = null;
          setIncomingCall(null);
          setInbox({ scope: '', ...EMPTY });
          setIsLoading(false);
          setStream({ scope: socketScope, status: 'unauthorized' });
          return;
        }

        setStream({ scope: socketScope, status: 'available' });
        ydoc = new Y.Doc();
        const onConnectionLost = () => {
          if (disposed || provider !== next) return;
          setIsConnected(false);
          backoff();
        };
        const next: HocuspocusProvider = new HocuspocusProvider({
          url,
          name: `notification-signals:${tenant}:${userId}`,
          document: ydoc,
          // The server's onAuthenticate hook makes it wait for an Auth protocol
          // message, which the provider only sends when `token` is set. The URL
          // parameter stays: the signal validator re-checks ?token= per room.
          token: access.token,
          parameters: { token: access.token },
          connect: false,
          onAuthenticated: () => {
            if (disposed || provider !== next) return;
            setIsConnected(true);
            delay = INITIAL_RECONNECT_DELAY;
            void refreshNow();
          },
          onDisconnect: onConnectionLost,
          onAuthenticationFailed: onConnectionLost,
          onStateless: ({ payload }) => {
            if (disposed || provider !== next) return;
            let signal: { type?: string; entry?: unknown } | null = null;
            try {
              signal = JSON.parse(payload);
            } catch {
              return; // Ignore malformed hints.
            }
            if (signal?.type === 'notifications.changed') {
              liveSignalPending.current = true;
              void refreshNow();
              return;
            }
            // The ring is transient UI state on the same per-connection filtered
            // stateless channel. It is never merged into the inbox nor read back
            // from a document, so no later connection can replay it.
            if (signal?.type === 'telephony.incoming_call') {
              setIncomingCall((current) => reduceIncomingCall(current, signal!.entry));
            }
          },
        });
        provider = next;
        // Nothing in the Yjs document is trusted or read: the socket carries
        // only a request to refresh (inbox) or the transient ring.
        schedule(Math.max(1000, access.rotateAt - Date.now()));
        next.connect();
      } catch {
        if (disposed) return;
        // A transient failure can start fallback polling. A previously denied
        // session must obtain authorization before the inbox can resume.
        if (!unauthorized) setStream({ scope: socketScope, status: 'available' });
        backoff();
      } finally {
        if (request === attempt) {
          request = undefined;
          attempt.release();
        }
      }
    };

    const retryDenied = () => {
      if (unauthorized) return connect();
    };
    retryDeniedRef.current = retryDenied;
    window.addEventListener('focus', retryDenied);
    window.addEventListener('online', retryDenied);
    void connect();
    return () => {
      disposed = true;
      request?.release();
      request = undefined;
      retryDeniedRef.current = undefined;
      window.removeEventListener('focus', retryDenied);
      window.removeEventListener('online', retryDenied);
      if (timer) clearTimeout(timer);
      destroy();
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
