import { EVENTS_EXTENSION } from './dialects';

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const DISCOVER_TTL_MS = 5 * 60_000;

/** Both keys together: some clients read the extension, others only the legacy top-level key. */
export function serverCapabilities(eventsEnabled: boolean): Record<string, unknown> {
  return eventsEnabled ? { tools: {}, events: {}, extensions: { [EVENTS_EXTENSION]: {} } } : { tools: {} };
}

/** `server/discover` of protocol 2026-07-28, answered only where events are switched on. */
export function discoverResult(serverInfo: { name: string; version: string }, instructions: string) {
  return {
    resultType: 'complete',
    supportedVersions: [MODERN_PROTOCOL_VERSION],
    capabilities: serverCapabilities(true),
    _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
    instructions,
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: 'private',
  };
}
