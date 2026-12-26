import { subscribe } from 'node:diagnostics_channel';
import type { Server } from 'node:http';

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    // close() drops only the connections idle right now; keep-alive ones that
    // finish their request later would otherwise hold it open.
    const sweep = setInterval(() => server.closeIdleConnections(), 50);
    server.close(() => {
      clearInterval(sweep);
      resolve();
    });
  });
}

/**
 * Next.js does not expose its HTTP server, so learn it from the requests it
 * serves. The returned function stops accepting connections and resolves once
 * the in-flight requests have finished.
 */
export function trackHttpServers(): () => Promise<void> {
  const servers = new Set<Server>();
  subscribe('http.server.request.start', (message) => {
    servers.add((message as { server: Server }).server);
  });
  return async () => {
    await Promise.all([...servers].map(close));
  };
}
