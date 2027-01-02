/**
 * One managed node-redis connection. Internal to `@alga-psa/core/redis`.
 *
 * node-redis 4.x has three traps that this wrapper closes:
 * - `connect()` loops through `reconnectStrategy` until it succeeds, so a first
 *   connect with unlimited retries never settles.
 * - `disconnect()` cannot destroy a socket that is still being created. That
 *   socket can finish connecting afterwards and is then orphaned for good.
 * - `MULTI` ignores `disableOfflineQueue` and queues while reconnecting.
 */
import { createClient } from 'redis';

import logger from '../logger';
import { getSecret } from '../secrets';

export type RedisClient = ReturnType<typeof createClient>;

const CONNECT_TIMEOUT_MS = 5_000;
/** Deadline for the whole first connect, including AUTH. */
const CONNECT_DEADLINE_MS = 5_000;
const CONNECT_RETRIES = 2;
const READY_WAIT_MS = 5_000;
const RECONNECT_BASE_MS = 100;
const RECONNECT_MAX_MS = 5_000;

export interface Connection {
  readonly client: RedisClient;
  /** Settles with the first connect; a rejected connection is already closed. */
  readonly connected: Promise<void>;
  /** Resolves once the client can send commands; throws after READY_WAIT_MS. */
  whenReady(): Promise<void>;
  /** Idempotent. Resolves only when no socket remains. */
  close(): Promise<void>;
}

type ClientOptions = NonNullable<Parameters<typeof createClient>[0]>;

/** Explicit settings, for a Redis other than the process's own. Used verbatim. */
export interface RedisConnectionSettings {
  url: string;
  username?: string;
  password?: string;
}

/** Connection settings are read once per connect; under HMR, restart the dev server to change them. */
export async function resolveClientOptions(
  settings?: RedisConnectionSettings,
): Promise<ClientOptions> {
  if (settings) return { ...settings };
  const host = process.env.REDIS_HOST || 'localhost';
  const port = process.env.REDIS_PORT || '6379';
  const password = await getSecret('redis_password', 'REDIS_PASSWORD');
  const options: ClientOptions = { url: `redis://${host}:${port}` };
  // node-redis sends AUTH whenever `password` is present, even when empty.
  if (password) options.password = password;
  return options;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function openConnection(options: ClientOptions, label: string): Connection {
  let everReady = false;
  let closing = false;
  // True while node-redis is creating a socket that disconnect() cannot reach yet.
  let socketPending = false;
  let socketWaiters: Array<() => void> = [];
  let readyWaiter: Promise<void> | null = null;
  let resolveReady: (() => void) | null = null;
  let signalClosing: () => void = () => undefined;
  const closingSignal = new Promise<void>((resolve) => {
    signalClosing = resolve;
  });

  const client: RedisClient = createClient({
    ...options,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries: number) => {
        if (closing) return false;
        if (!everReady) {
          return retries >= CONNECT_RETRIES ? false : RECONNECT_BASE_MS * 2 ** retries;
        }
        // Unlimited: a limit would leave long-lived holders with a closed client.
        const jitter = Math.random() * RECONNECT_BASE_MS;
        return Math.min(RECONNECT_BASE_MS * 2 ** retries + jitter, RECONNECT_MAX_MS);
      },
    },
  });
  // Captured before the shared client overrides it for callers.
  const disconnect = client.disconnect.bind(client);

  const socketSettled = () => {
    socketPending = false;
    const waiters = socketWaiters;
    socketWaiters = [];
    waiters.forEach((resolve) => resolve());
  };

  client.on('connect', socketSettled);
  client.on('reconnecting', () => {
    socketPending = true;
  });
  client.on('error', (error) => {
    socketSettled();
    if (!closing) {
      logger.error('[Redis] Client error', { connection: label, error: errorMessage(error) });
    }
  });
  client.on('ready', () => {
    everReady = true;
    resolveReady?.();
    resolveReady = null;
    readyWaiter = null;
  });

  let closed: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closed ??= (async () => {
      closing = true;
      signalClosing();
      // Bounded by connectTimeout: the attempt ends in 'connect' or 'error'.
      if (socketPending) await new Promise<void>((resolve) => socketWaiters.push(resolve));
      if (client.isOpen) {
        try {
          await disconnect();
        } catch (error) {
          logger.debug('[Redis] Error while disconnecting', { connection: label, error: errorMessage(error) });
        }
      }
    })();
    return closed;
  };

  const connected = (async () => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      socketPending = true;
      const attempt = client.connect();
      // A rejected attempt has no socket left for close() to wait for.
      attempt.catch(socketSettled);
      await Promise.race([
        attempt,
        closingSignal,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error(`Redis connect timed out after ${CONNECT_DEADLINE_MS}ms`)),
            CONNECT_DEADLINE_MS,
          );
        }),
      ]);
      // connect() can also resolve after a disconnect, so readiness is the only success signal.
      if (closing || !client.isReady) {
        throw new Error('Redis connection closed before it became ready');
      }
      everReady = true;
    } catch (error) {
      await close();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  })();

  const whenReady = async (): Promise<void> => {
    if (client.isReady) return;
    readyWaiter ??= new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        readyWaiter,
        closingSignal,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Redis is not ready after ${READY_WAIT_MS}ms`)),
            READY_WAIT_MS,
          );
        }),
      ]);
      if (closing) throw new Error('Redis connection is closed');
    } finally {
      clearTimeout(timer);
    }
  };

  return { client, connected, whenReady, close };
}
