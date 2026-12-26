/**
 * Public addresses of this deployment. Server-only (reads runtime settings).
 *
 * One image serves every hosted region and every self-hosted install, so an
 * address always comes from settings. In production a missing address is an
 * error: a built-in default would point one region's callbacks at another.
 */
import fs from 'fs';
import logger from './logger';

/** Written by the ngrok-sync container in local development. */
const NGROK_URL_FILE = '/app/ngrok/url';
const LOCAL_URL = 'http://localhost:3000';

/** Where people open the app: links in emails, docs and generated clients. */
const APP_URL_SETTINGS = ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_BASE_URL', 'NEXTAUTH_URL'] as const;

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

export class DeploymentUrlNotConfiguredError extends Error {
  constructor(purpose: string, settings: readonly string[]) {
    super(`No address is configured for ${purpose}. Set one of: ${settings.join(', ')}.`);
    this.name = 'DeploymentUrlNotConfiguredError';
  }
}

function isDevelopment(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.APP_ENV === 'development';
}

// Settings are read by computed name: Next.js would otherwise replace
// NEXT_PUBLIC_* with the value from the machine that built the image.
function resolveFromSettings(settings: readonly string[], purpose: string): string {
  for (const name of settings) {
    const value = process.env[name]?.trim();
    if (value) return value.replace(/\/+$/, '');
  }
  if (process.env.NODE_ENV === 'production' && !isDevelopment()) {
    throw new DeploymentUrlNotConfiguredError(purpose, settings);
  }
  return LOCAL_URL;
}

function readNgrokUrlFile(): string | null {
  try {
    return fs.readFileSync(NGROK_URL_FILE, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

/** Address of this deployment's web app, without a trailing slash. */
export function resolveAppUrl(): string {
  return resolveFromSettings(APP_URL_SETTINGS, 'the application');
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

/** Host a tenant's custom portal domain points its CNAME at. */
export function computeCanonicalHost(tenantId: string): string {
  const prefix = tenantId.trim().slice(0, 7);
  const appUrl = resolveFromSettings(['NEXTAUTH_URL'], 'client portal domains');
  let hostname: string;
  try {
    hostname = new URL(appUrl).hostname;
  } catch {
    throw new Error('NEXTAUTH_URL is not a valid URL, so client portal domains cannot be set up.');
  }
  return `${prefix}.portal.${hostname}`;
}
