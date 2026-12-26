/**
 * Object keys for uploads awaiting finalize: `tenants/<tenant>/_staging/<uuid>/bundle.tar.zst`.
 *
 * The key is the only thing a caller sends back between upload, finalize and abort, so it is also
 * what an attacker would forge. Ownership is an exact match of the whole key; nothing is normalized.
 */
import { randomUUID } from 'node:crypto';

const STAGING_KEY = /^tenants\/([^/]+)\/_staging\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/bundle\.tar\.zst$/;

export function newStagingKey(tenant: string): string {
  return `tenants/${tenant}/_staging/${randomUUID()}/bundle.tar.zst`;
}

/** True only for a staging key issued under `tenant`. */
export function isOwnStagingKey(tenant: string, key: string): boolean {
  return STAGING_KEY.exec(key)?.[1] === tenant;
}
