import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

/** Reports readiness the way node-redis does, from the events the fake emits. */
export function trackReadiness<T extends EventEmitter>(client: T): T {
  const state = client as T & { isOpen: boolean; isReady: boolean };
  state.isOpen = false;
  state.isReady = false;
  const closable = client as T & { disconnect?: () => unknown };
  closable.disconnect ??= async () => {
    client.emit('end');
  };
  client.on('ready', () => {
    state.isOpen = true;
    state.isReady = true;
  });
  client.on('end', () => {
    state.isOpen = false;
    state.isReady = false;
  });
  return client;
}

/**
 * A `createClient` for one fake server. The first call returns `server` itself
 * (the event bus's shared connection). Later calls, such as the consumer's
 * blocking-read connection, get their own lifecycle and share its command spies.
 */
export function connectionsTo<T extends EventEmitter & Record<string, any>>(server: T): () => any {
  let first = true;
  return () => {
    if (first) {
      first = false;
      return server;
    }
    const connection = trackReadiness(new EventEmitter()) as EventEmitter & Record<string, any>;
    for (const [name, value] of Object.entries(server)) {
      if (/^x[A-Z]/.test(name)) connection[name] = value;
    }
    connection.connect = vi.fn(async () => {
      connection.emit('connect');
      connection.emit('ready');
    });
    connection.disconnect = vi.fn(async () => {
      connection.emit('end');
    });
    return connection;
  };
}
