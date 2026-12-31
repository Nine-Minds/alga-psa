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
import {
  foreignIncomingCallStorageKeys,
  incomingCallStorageKey,
  mergeIncomingCalls,
  parseStoredIncomingCalls,
  patchIncomingCall,
  pruneIncomingCalls,
  reduceIncomingCalls,
  serializeIncomingCalls,
  touchIncomingCall,
  type IncomingCallCardEntry,
} from './incomingCall';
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
   * Whether this instance owns the stored call cards.
   *
   * Every instance in the tab receives the same ring signal, but only the
   * surface that renders the cards holds the notes, the collapsed state and the
   * claim. `storage` events never fire in the document that wrote them, so a
   * second instance writing its own (noteless) copy would silently overwrite
   * the live one — and a reload would come back without the typed notes. One
   * owner per tab: IncomingCallProvider.
   */
  ownsCallCards?: boolean;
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
  /**
   * Every call still on screen for this user: a ring, a call in progress, or
   * one in wrap-up. Survives navigation, reload and a second concurrent call.
   */
  incomingCalls: IncomingCallCardEntry[];
  dismissIncomingCall: (key?: string) => void;
  /** Agent-typed notes for one card; kept until the agent saves or dismisses. */
  setIncomingCallNotes: (key: string, notes: string) => void;
  setIncomingCallCollapsed: (key: string, collapsed: boolean) => void;
  /**
   * Says the agent is still working this call, so the wrap-up window (counted
   * from the hangup) starts again. For the card's actions that take them to
   * another screen rather than change the card.
   */
  touchIncomingCall: (key: string) => void;
  /** Applies a server answer (picked party, opened claim) to one card. */
  patchIncomingCallEntry: (key: string, patch: Partial<IncomingCallCardEntry>) => void;
}

const EMPTY = { notifications: [] as InternalNotification[], unreadCount: 0, highUnreadCount: 0 };

export function useInternalNotifications(
  options: UseInternalNotificationsOptions
): UseInternalNotificationsReturn {
  const {
    tenant,
    userId,
    limit = 20,
    enablePolling = true,
    enableInbox = true,
    ownsCallCards = false,
    initialInbox,
    onArrival,
  } = options;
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
  const [incomingCalls, setIncomingCalls] = useState<IncomingCallCardEntry[]>([]);
  const callStorageKey = tenant && userId ? incomingCallStorageKey(tenant, userId) : null;
  const callStorageKeyRef = useRef(callStorageKey);
  callStorageKeyRef.current = callStorageKey;
  const ownsCards = useRef(ownsCallCards);
  ownsCards.current = ownsCallCards;

  // Write-through to localStorage on every change, so a navigation, a reload
  // or a second tab picks the live card up instead of losing the call. Only the
  // owning instance writes: a bell that also heard the ring holds no notes.
  const applyCards = useCallback(
    (updater: (cards: IncomingCallCardEntry[]) => IncomingCallCardEntry[]) => {
      setIncomingCalls((current) => {
        const next = updater(current);
        if (next === current) return current;
        const key = ownsCards.current ? callStorageKeyRef.current : null;
        if (key && typeof window !== 'undefined') {
          try {
            if (next.length === 0) window.localStorage.removeItem(key);
            else window.localStorage.setItem(key, serializeIncomingCalls(next));
          } catch {
            // A full or blocked store must not break the card.
          }
        }
        return next;
      });
    },
    [],
  );

  const clearCards = useCallback((forget: boolean) => {
    const key = callStorageKeyRef.current;
    if (forget && key && typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    }
    setIncomingCalls([]);
  }, []);

  // Nobody else's cards stay on this computer. A sign-out that never comes
  // back cannot clear anything itself, so the next identity to mount the card
  // surface sweeps every stored list that is not its own — and an explicitly
  // unauthenticated session forgets this one's too, with its caller names and
  // notes, rather than waiting out STORED_CALL_MAX_AGE_MS.
  useEffect(() => {
    if (!ownsCallCards || typeof window === 'undefined') return;
    try {
      // Enumerated by index: `Object.keys` on a Storage is not dependable.
      const keys: Array<string | null> = [];
      for (let index = 0; index < window.localStorage.length; index += 1) {
        keys.push(window.localStorage.key(index));
      }
      for (const key of foreignIncomingCallStorageKeys(keys, callStorageKey)) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // A blocked store is not a reason to fail the card surface.
    }
  }, [callStorageKey, ownsCallCards]);

  useEffect(() => {
    if (auth?.status !== 'unauthenticated') return;
    clearCards(true);
  }, [auth?.status, clearCards]);

  // Restore this identity's cards, and follow other tabs. Cards are keyed by
  // tenant and user, so one user's call never shows on another's screen. Only
  // the owning instance restores, for the same reason only it writes.
  useEffect(() => {
    if (!ownsCallCards || !callStorageKey || typeof window === 'undefined') {
      setIncomingCalls([]);
      return undefined;
    }
    try {
      setIncomingCalls(parseStoredIncomingCalls(window.localStorage.getItem(callStorageKey)));
    } catch {
      setIncomingCalls([]);
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== callStorageKey) return;
      let theirs: IncomingCallCardEntry[] = [];
      try {
        theirs = parseStoredIncomingCalls(
          event.key === null ? window.localStorage.getItem(callStorageKey) : event.newValue,
        );
      } catch {
        theirs = [];
      }
      setIncomingCalls((mine) => mergeIncomingCalls(mine, theirs));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [callStorageKey, ownsCallCards]);

  // Retire stale rings and untouched wrap-up cards without a timer per card.
  useEffect(() => {
    if (incomingCalls.length === 0) return undefined;
    const timer = setInterval(() => applyCards((cards) => pruneIncomingCalls(cards)), 15_000);
    return () => clearInterval(timer);
  }, [applyCards, incomingCalls.length]);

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
    // A card now outlives the socket on purpose (reload mid-call restores it);
    // the restore effect is what keys it to an identity, so re-subscribing
    // must not wipe it.
    if (!url || !tenant || !userId || !sessionId) return undefined;

    // The socket is shared by every hook instance for this authenticated session (bell and incoming-call surface).
    const subscription = subscribeNotificationSignals({ url, tenant, userId, sessionId }, {
      onStatusChange: (status) => {
        if (status === 'unauthorized') {
          inboxAllowed.current = false;
          requestId.current++;
          loadedScope.current = null;
          // Sign-out (or a revoked session) also forgets the stored cards:
          // they hold caller names and notes on a possibly shared computer.
          clearCards(true);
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
          applyCards((cards) => reduceIncomingCalls(cards, signal.entry));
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

  const dismissIncomingCall = useCallback(
    (key?: string) => {
      if (!key) {
        clearCards(true);
        return;
      }
      applyCards((cards) => cards.filter((card) => card.key !== key));
    },
    [applyCards, clearCards],
  );

  const setIncomingCallNotes = useCallback(
    (key: string, notes: string) => applyCards((cards) => patchIncomingCall(cards, key, { notes })),
    [applyCards],
  );

  const setIncomingCallCollapsed = useCallback(
    (key: string, collapsed: boolean) => applyCards((cards) => patchIncomingCall(cards, key, { collapsed })),
    [applyCards],
  );

  const touchCard = useCallback(
    (key: string) => applyCards((cards) => touchIncomingCall(cards, key)),
    [applyCards],
  );

  const patchIncomingCallEntry = useCallback(
    (key: string, patch: Partial<IncomingCallCardEntry>) =>
      applyCards((cards) => patchIncomingCall(cards, key, patch)),
    [applyCards],
  );

  // Cards belong to the signed-in identity, not to the socket: a reload during
  // a call restores them before (or without) the stateless channel coming back.
  const visibleCalls = sessionId ? incomingCalls : [];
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
    incomingCalls: visibleCalls,
    dismissIncomingCall,
    setIncomingCallNotes,
    setIncomingCallCollapsed,
    touchIncomingCall: touchCard,
    patchIncomingCallEntry,
  };
}
