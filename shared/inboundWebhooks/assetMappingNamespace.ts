import { createHash } from 'node:crypto';

/** The prefix separates webhook assets from native providers and existing raw webhook slugs. */
export function inboundAssetMappingNamespace(webhookSlug: string): string {
  // Slugs can exceed the mapping table's varchar(50) key.
  return `asset:${createHash('sha256').update(webhookSlug).digest('base64url')}`;
}
