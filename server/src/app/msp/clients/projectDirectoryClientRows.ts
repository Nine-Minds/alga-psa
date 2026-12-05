/**
 * Client rows for the directory list. A legacy client can carry its logo inline as a `data:image/...` URI in
 * `properties.logo`; the list renders `logoUrl` and the streamed thumbnail, never that property, so the full
 * encoded image would only inflate every directory response. Only an affected row is copied; every other
 * property is kept, and the stored record is untouched (edits merge properties key by key).
 */
export function withoutInlineLogos<T extends { properties?: Record<string, unknown> | null }>(clients: T[]): T[] {
  return clients.map((client) => {
    const logo = client.properties?.logo;
    if (typeof logo !== 'string' || !logo.startsWith('data:image')) return client;
    const { logo: _inlineLogo, ...properties } = client.properties as Record<string, unknown>;
    return { ...client, properties };
  });
}
