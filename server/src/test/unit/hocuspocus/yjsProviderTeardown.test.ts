/**
 * createYjsProvider().destroy() must close the socket the provider owns.
 * HocuspocusProvider.destroy() alone only detaches: the socket stays open, is
 * reopened when the server closes it, and its connection-check interval keeps
 * running. Driven over a real WebSocket against the installed server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createYjsProvider } from '@alga-psa/ui/editor';

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer() {
  const { Hocuspocus } = await import('../../../../../hocuspocus/node_modules/@hocuspocus/server/dist/hocuspocus-server.esm.js');
  const server = new Hocuspocus({ quiet: true, async onAuthenticate() { return {}; } });
  await server.listen(0);
  const sockets = { opened: 0, live: 0 };
  server.server.webSocketServer.on('connection', (socket: { on: (event: string, cb: () => void) => void }) => {
    sockets.opened += 1;
    sockets.live += 1;
    socket.on('close', () => { sockets.live -= 1; });
  });
  return { server, sockets };
}

async function openSynced(port: number) {
  process.env.NEXT_PUBLIC_HOCUSPOCUS_URL = `ws://127.0.0.1:${port}`;
  const connection = createYjsProvider('document:tenant-1:doc-1', { token: 'room-token' });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for sync')), 3000);
    connection.provider.on('synced', () => { clearTimeout(timeout); resolve(); });
  });
  return connection;
}

describe('createYjsProvider teardown', () => {
  const previousUrl = process.env.NEXT_PUBLIC_HOCUSPOCUS_URL;
  afterEach(() => {
    vi.restoreAllMocks();
    if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_HOCUSPOCUS_URL;
    else process.env.NEXT_PUBLIC_HOCUSPOCUS_URL = previousUrl;
  });

  it('destroy() closes the socket for good and stops its connection check', async () => {
    const { server, sockets } = await startServer();
    try {
      const connection = await openSynced(server.address.port);
      const socket = connection.provider.configuration.websocketProvider;
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      expect(sockets.live).toBe(1);

      connection.destroy();
      await settle(500);

      expect(sockets.live).toBe(0);
      expect(sockets.opened).toBe(1);
      expect(socket.shouldConnect).toBe(false);
      expect(clearIntervalSpy).toHaveBeenCalledWith(socket.intervals.connectionChecker);
    } finally {
      await server.destroy();
    }
  });

  it('provider.destroy() alone leaves a socket that reconnects', async () => {
    const { server, sockets } = await startServer();
    const connection = await openSynced(server.address.port);
    try {
      connection.provider.destroy();
      await settle(500);

      expect(sockets.opened).toBe(2);
      expect(sockets.live).toBe(1);
    } finally {
      connection.destroy();
      await server.destroy();
    }
  });
});
