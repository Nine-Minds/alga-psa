/**
 * Address that outside services call back. Server-only: it reads a file in
 * local development, so client code must not be able to reach it.
 */
import fs from 'fs';
import { isDevelopment, resolveFromSettings } from './deploymentUrls';
import logger from './logger';

/** Written by the ngrok-sync container in local development. */
const NGROK_URL_FILE = '/app/ngrok/url';

/**
 * Where outside services call back. APPLICATION_URL precedes the browser URLs
 * because sign-in can be served from a different origin than callbacks.
 */
const WEBHOOK_URL_SETTINGS = [
  'PUBLIC_WEBHOOK_BASE_URL',
  'APPLICATION_URL',
  'NEXT_PUBLIC_BASE_URL',
  'NEXTAUTH_URL',
] as const;

function readNgrokUrlFile(): string | null {
  try {
    return fs.readFileSync(NGROK_URL_FILE, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Base address for callbacks from outside services, without a trailing slash.
 * In development a tunnel wins, so providers can reach a local machine.
 *
 * @param settings overrides the order for integrations with their own setting.
 */
export function resolveWebhookBaseUrl(settings: readonly string[] = WEBHOOK_URL_SETTINGS): string {
  if (isDevelopment()) {
    const tunnel = readNgrokUrlFile() || process.env.NGROK_URL?.trim();
    if (tunnel) {
      logger.debug('[deploymentUrls] Using the development tunnel for webhooks', { url: tunnel });
      return tunnel.replace(/\/+$/, '');
    }
  }
  return resolveFromSettings(settings, 'webhooks');
}
