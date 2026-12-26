/**
 * @alga-psa/core/redis
 *
 * The only place that creates Redis connections. Ordinary commands share one
 * client per process; blocking reads and subscriptions get a dedicated client
 * that is tracked by purpose and always closed.
 *
 * Server-only. Not re-exported from the package root.
 */
import { globalSlot } from '../globalSlot';
import {
  openConnection,
  resolveClientOptions,
  type Connection,
  type RedisClient,
  type RedisConnectionSettings,
} from './connection';

export type { RedisClient, RedisConnectionSettings } from './connection';

/** Would close the shared connection, open untracked ones, or stall every other caller. */
const SHARED_FORBIDDEN_METHODS = [
  'connect', 'quit', 'QUIT', 'disconnect',
  'subscribe', 'SUBSCRIBE', 'unsubscribe', 'UNSUBSCRIBE',
  'pSubscribe', 'PSUBSCRIBE', 'pUnsubscribe', 'PUNSUBSCRIBE',
  'sSubscribe', 'SSUBSCRIBE', 'sUnsubscribe', 'SUNSUBSCRIBE',
  'duplicate', 'executeIsolated', 'watch', 'WATCH', 'select', 'SELECT',
] as const;

export type SharedRedisClient = Omit<RedisClient, (typeof SHARED_FORBIDDEN_METHODS)[number]>;

export interface DedicatedRedisClient {
  client: RedisClient;
  /** Idempotent. Does not wait for a pending blocking read. */
  close(): Promise<void>;
}

export interface RedisClientStats {
  shared: 0 | 1;
  dedicated: Record<string, number>;
}

const CONNECT_COOLDOWN_MS = 2_000;

interface Entry {
  connection: Connection | null;
  connected: Promise<Connection>;
  close(): Promise<void>;
}

interface RedisState {
  shared: Entry | null;
  lastFailure: { at: number; error: unknown } | null;
  dedicated: Map<Entry, string>;
}

const state = globalSlot<RedisState>('alga.core.redis', () => ({
  shared: null,
  lastFailure: null,
  dedicated: new Map(),
}));

function startEntry(
  label: string,
  prepare?: (client: RedisClient) => void,
  settings?: RedisConnectionSettings,
): Entry {
  let cancelled = false;
  const entry = {
    connection: null as Connection | null,
    async close() {
      cancelled = true;
      await entry.connection?.close();
      await entry.connected.catch(() => undefined);
    },
  } as Entry;
  entry.connected = (async () => {
    const options = await resolveClientOptions(settings);
    if (cancelled) throw new Error('Redis connection is closed');
    const connection = openConnection(options, label);
    prepare?.(connection.client);
    entry.connection = connection;
    await connection.connected;
    return connection;
  })();
  return entry;
}

function hardenSharedClient(client: RedisClient): void {
  const target = client as unknown as Record<string, any>;
  for (const method of SHARED_FORBIDDEN_METHODS) {
    Object.defineProperty(client, method, {
      configurable: true,
      value: () => {
        throw new Error(
          `${method}() is not allowed on the shared Redis client; use openDedicatedRedisClient() or withDedicatedRedisClient()`,
        );
      },
    });
  }
  // MULTI ignores disableOfflineQueue, so fail it here like any other command,
  // including for holders that kept a reference across a reconnect.
  const multiExecutor = target.multiExecutor;
  if (typeof multiExecutor === 'function') {
    Object.defineProperty(client, 'multiExecutor', {
      configurable: true,
      value: (...args: unknown[]) =>
        client.isReady
          ? multiExecutor.apply(client, args)
          : Promise.reject(new Error('The Redis client is offline')),
    });
  }
}

/**
 * The process-wide client for ordinary commands. Never close it.
 *
 * Waits up to 5 s for a reconnect, then throws. Commands sent while
 * disconnected fail rather than queue, so call this again instead of retrying
 * on a stored reference. Do not send blocking commands on it.
 */
export function getSharedRedisClient(): Promise<SharedRedisClient> {
  const slot = state();
  let entry = slot.shared;
  if (entry?.connection?.client.isReady === false && entry.connection.client.isOpen === false) {
    slot.shared = null;
    void entry.close();
    entry = null;
  }
  if (!entry) {
    const failure = slot.lastFailure;
    if (failure && Date.now() - failure.at < CONNECT_COOLDOWN_MS) {
      return Promise.reject(failure.error);
    }
    const created = startEntry('shared', hardenSharedClient);
    slot.shared = created;
    created.connected.then(
      () => {
        slot.lastFailure = null;
      },
      (error) => {
        if (slot.shared !== created) return;
        slot.shared = null;
        slot.lastFailure = { at: Date.now(), error };
      },
    );
    entry = created;
  }
  return entry.connected.then(async (connection) => {
    await connection.whenReady();
    return connection.client as SharedRedisClient;
  });
}

/** True while the shared connection exists and can send commands. Opens nothing. */
export function isSharedRedisClientReady(): boolean {
  return state().shared?.connection?.client.isReady === true;
}

/**
 * A private connection that outlives one call. The owner must call close().
 * Pass `settings` only to reach a different Redis than the process's own.
 */
export async function openDedicatedRedisClient(
  purpose: string,
  settings?: RedisConnectionSettings,
): Promise<DedicatedRedisClient> {
  const slot = state();
  const entry = startEntry(purpose, undefined, settings);
  slot.dedicated.set(entry, purpose);
  const close = async () => {
    await entry.close();
    slot.dedicated.delete(entry);
  };
  try {
    const connection = await entry.connected;
    return { client: connection.client, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A private connection for blocking reads or subscriptions, closed when `fn` settles. */
export async function withDedicatedRedisClient<T>(
  purpose: string,
  fn: (client: RedisClient) => Promise<T>,
): Promise<T> {
  const dedicated = await openDedicatedRedisClient(purpose);
  try {
    return await fn(dedicated.client);
  } finally {
    await dedicated.close();
  }
}

/** Shutdown and test teardown only. */
export async function closeAllRedisClients(): Promise<void> {
  const slot = state();
  const entries = [...slot.dedicated.keys()];
  if (slot.shared) entries.push(slot.shared);
  slot.shared = null;
  slot.lastFailure = null;
  await Promise.all(entries.map((entry) => entry.close()));
  entries.forEach((entry) => slot.dedicated.delete(entry));
}

/** Counts only, safe to log. */
export function getRedisClientStats(): RedisClientStats {
  const slot = state();
  const dedicated: Record<string, number> = {};
  for (const purpose of slot.dedicated.values()) {
    dedicated[purpose] = (dedicated[purpose] ?? 0) + 1;
  }
  return { shared: slot.shared ? 1 : 0, dedicated };
}
