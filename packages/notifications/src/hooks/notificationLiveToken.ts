interface LiveToken {
  token: string;
  tenant: string;
  userId: string;
  sessionId: string;
  expiresInMs: number;
}

export type LiveTokenResult =
  | { status: 'authorized'; token: string; rotateAt: number }
  | { status: 'unauthorized' };

interface TokenRequest {
  controller: AbortController;
  promise: Promise<LiveTokenResult>;
  consumers: number;
}

const pending = new Map<string, TokenRequest>();

async function fetchToken(
  tenant: string,
  userId: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<LiveTokenResult> {
  const response = await fetch('/api/notifications/live-token', {
    credentials: 'include',
    cache: 'no-store',
    signal,
  });
  if (response.status === 401 || response.status === 403) return { status: 'unauthorized' };
  if (!response.ok) throw new Error('Unable to open notification stream');

  const access: LiveToken = await response.json();
  if (access.tenant !== tenant || access.userId !== userId || access.sessionId !== sessionId) {
    return { status: 'unauthorized' };
  }
  if (!access.token || !Number.isFinite(access.expiresInMs) || access.expiresInMs <= 0) {
    throw new Error('Invalid notification stream token');
  }

  // Short tokens can be clamped to the end of a session. Rotate near expiry
  // so their remaining lifetime does not cause a series of one-second retries.
  const lead = Math.min(15_000, access.expiresInMs / 2);
  return { status: 'authorized', token: access.token, rotateAt: Date.now() + access.expiresInMs - lead };
}

export function requestNotificationLiveToken(tenant: string, userId: string, sessionId: string) {
  const key = JSON.stringify([tenant, userId, sessionId]);
  let entry = pending.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = fetchToken(tenant, userId, sessionId, controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    entry = { controller, promise, consumers: 0 };
    pending.set(key, entry);
  }

  const request = entry;
  request.consumers++;
  return {
    promise: request.promise,
    release() {
      request.consumers--;
      // Let a synchronous cleanup/setup pair reuse the request.
      queueMicrotask(() => {
        if (request.consumers === 0 && pending.get(key) === request) {
          pending.delete(key);
          request.controller.abort();
        }
      });
    },
  };
}
