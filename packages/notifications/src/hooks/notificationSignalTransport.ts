import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { requestNotificationLiveToken } from './notificationLiveToken';

const MAX_RECONNECT_DELAY = 30000;
const INITIAL_RECONNECT_DELAY = 1000;

export type NotificationStreamStatus = 'available' | 'unauthorized';

export interface NotificationSignal {
  type?: string;
  entry?: unknown;
}

export interface NotificationSignalListener {
  /** Connection state. Called with the current state on subscribe when already connected. */
  onConnectionChange(connected: boolean): void;
  /** Stream authorization status. Called on subscribe if already determined. */
  onStatusChange(status: NotificationStreamStatus): void;
  onSignal(signal: NotificationSignal): void;
}

export interface NotificationSignalSubscription {
  unsubscribe(): void;
  retryIfDenied(): Promise<void> | undefined;
}

interface Transport {
  listeners: Set<NotificationSignalListener>;
  connected: boolean;
  status: NotificationStreamStatus | undefined;
  retryIfDenied(): Promise<void> | undefined;
  dispose(): void;
}

/**
 * One live socket (and one token) per `(url, tenant, userId, sessionId)`, shared by every
 * subscriber in the tab and closed when the last one leaves. The bell and the incoming-call
 * surface used to open one each. Nothing is replayed to a late subscriber except the current
 * authorization and connected state: a ring is transient UI state, so it is only delivered to
 * listeners present when it arrives.
 */
const transports = new Map<string, Transport>();

function openTransport(
  url: string,
  tenant: string,
  userId: string,
  sessionId: string,
): Transport {
  const listeners = new Set<NotificationSignalListener>();

  let disposed = false;
  let request: ReturnType<typeof requestNotificationLiveToken> | undefined;
  let unauthorized = false;
  let delay = INITIAL_RECONNECT_DELAY;
  let provider: HocuspocusProvider | undefined;
  let ydoc: Y.Doc | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const setConnected = (connected: boolean) => {
    transport.connected = connected;
    for (const listener of [...listeners]) listener.onConnectionChange(connected);
  };

  const setStatus = (status: NotificationStreamStatus) => {
    transport.status = status;
    for (const listener of [...listeners]) listener.onStatusChange(status);
  };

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

  async function connect() {
    if (disposed || request) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    destroy();
    setConnected(false);
    const attempt = requestNotificationLiveToken(tenant, userId, sessionId);
    request = attempt;
    try {
      const access = await attempt.promise;
      if (disposed) return;
      unauthorized = access.status === 'unauthorized';
      if (access.status === 'unauthorized') {
        setStatus('unauthorized');
        return;
      }

      setStatus('available');
      ydoc = new Y.Doc();
      const onConnectionLost = () => {
        if (disposed || provider !== next) return;
        setConnected(false);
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
          delay = INITIAL_RECONNECT_DELAY;
          setConnected(true);
        },
        onDisconnect: onConnectionLost,
        onAuthenticationFailed: onConnectionLost,
        onStateless: ({ payload }) => {
          if (disposed || provider !== next) return;
          let signal: NotificationSignal | null = null;
          try {
            signal = JSON.parse(payload);
          } catch {
            return; // Ignore malformed hints.
          }
          if (!signal) return;
          for (const listener of [...listeners]) listener.onSignal(signal);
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
      if (!unauthorized) setStatus('available');
      backoff();
    } finally {
      if (request === attempt) {
        request = undefined;
        attempt.release();
      }
    }
  }

  const retryIfDenied = () => {
    if (unauthorized) return connect();
  };

  function dispose() {
    disposed = true;
    request?.release();
    request = undefined;
    window.removeEventListener('focus', retryIfDenied);
    window.removeEventListener('online', retryIfDenied);
    if (timer) clearTimeout(timer);
    destroy();
  }

  const transport: Transport = {
    listeners,
    connected: false,
    status: undefined,
    retryIfDenied,
    dispose,
  };

  window.addEventListener('focus', retryIfDenied);
  window.addEventListener('online', retryIfDenied);
  void connect();
  return transport;
}

/** Subscribes to the shared socket for one authenticated session; returns the release and retry handles. */
export function subscribeNotificationSignals(
  identity: { url: string; tenant: string; userId: string; sessionId: string },
  listener: NotificationSignalListener,
): NotificationSignalSubscription {
  const key = JSON.stringify([identity.url, identity.tenant, identity.userId, identity.sessionId]);
  let transport = transports.get(key);
  if (!transport) {
    transport = openTransport(identity.url, identity.tenant, identity.userId, identity.sessionId);
    transports.set(key, transport);
  }
  const held = transport;
  held.listeners.add(listener);
  if (held.status !== undefined) listener.onStatusChange(held.status);
  if (held.connected) listener.onConnectionChange(true);

  return {
    retryIfDenied: held.retryIfDenied,
    unsubscribe() {
      held.listeners.delete(listener);
      if (held.listeners.size === 0) {
        held.dispose();
        if (transports.get(key) === held) transports.delete(key);
      }
    },
  };
}
