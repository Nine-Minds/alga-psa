import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';

const MAX_RECONNECT_DELAY = 30000;
const INITIAL_RECONNECT_DELAY = 1000;
// Tokens live 300s (hocuspocus caps exp - iat at 300). Reconnect with a fresh
// one shortly before expiry: ~285s, not the 55s a 60s token would force.
const TOKEN_ROTATION_LEAD_MS = 15000;

export interface NotificationSignal {
  type?: string;
  entry?: unknown;
}

export interface NotificationSignalListener {
  /** Connection state. Called with the current state on subscribe when already connected. */
  onConnectionChange(connected: boolean): void;
  /** A connection attempt failed; the subscriber may fall back to polling. */
  onAttemptFailed(): void;
  onSignal(signal: NotificationSignal): void;
}

interface Transport {
  listeners: Set<NotificationSignalListener>;
  connected: boolean;
  dispose(): void;
}

/**
 * One live socket (and one token) per `url:tenant:userId`, shared by every subscriber in the tab and
 * closed when the last one leaves. The bell and the incoming-call surface used to open one each.
 * Nothing is replayed to a late subscriber except the current connected state: a ring is transient UI
 * state, so it is only delivered to listeners present when it arrives.
 */
const transports = new Map<string, Transport>();

function openTransport(url: string, tenant: string, userId: string): Transport {
  const listeners = new Set<NotificationSignalListener>();
  const transport: Transport = { listeners, connected: false, dispose };

  let disposed = false;
  let generation = 0;
  let delay = INITIAL_RECONNECT_DELAY;
  let provider: HocuspocusProvider | undefined;
  let ydoc: Y.Doc | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const setConnected = (connected: boolean) => {
    transport.connected = connected;
    for (const listener of [...listeners]) listener.onConnectionChange(connected);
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
    const attempt = ++generation;
    destroy();
    setConnected(false);
    try {
      // A fresh token per connection: the signer only mints for a live session.
      const response = await fetch('/api/notifications/live-token', {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Notification stream authentication failed');
      const access = (await response.json()) as {
        token: string;
        tenant: string;
        userId: string;
        expiresAt: number;
        expiresInMs: number;
      };
      const receivedAt = Date.now();
      if (disposed || attempt !== generation) return;
      if (
        !access.token ||
        access.tenant !== tenant ||
        access.userId !== userId ||
        // Relative to the server's clock; expiresAt is never compared with the browser's.
        !Number.isFinite(access.expiresInMs) ||
        access.expiresInMs <= 0
      ) {
        throw new Error('Invalid notification stream identity');
      }

      ydoc = new Y.Doc();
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
        onConnect: () => {
          if (disposed || provider !== next) return;
          delay = INITIAL_RECONNECT_DELAY;
          setConnected(true);
        },
        onDisconnect: () => {
          if (disposed || provider !== next) return;
          setConnected(false);
          backoff();
        },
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
      next.connect();
      schedule(Math.max(1000, receivedAt + access.expiresInMs - TOKEN_ROTATION_LEAD_MS - Date.now()));
    } catch {
      if (!disposed && attempt === generation) {
        backoff();
        for (const listener of [...listeners]) listener.onAttemptFailed();
      }
    }
  }

  function dispose() {
    disposed = true;
    generation++;
    if (timer) clearTimeout(timer);
    destroy();
  }

  void connect();
  return transport;
}

/** Subscribes to the shared socket for one identity; returns the release function. */
export function subscribeNotificationSignals(
  identity: { url: string; tenant: string; userId: string },
  listener: NotificationSignalListener,
): () => void {
  const key = `${identity.url}|${identity.tenant}|${identity.userId}`;
  let transport = transports.get(key);
  if (!transport) {
    transport = openTransport(identity.url, identity.tenant, identity.userId);
    transports.set(key, transport);
  }
  const held = transport;
  held.listeners.add(listener);
  if (held.connected) listener.onConnectionChange(true);

  return () => {
    held.listeners.delete(listener);
    if (held.listeners.size === 0) {
      held.dispose();
      if (transports.get(key) === held) transports.delete(key);
    }
  };
}
