/**
 * Public addresses of this deployment, read from runtime settings on the server.
 *
 * One image serves every hosted region and every self-hosted install, so an
 * address always comes from settings. In production a missing address is an
 * error: a built-in default would point one region's callbacks at another.
 *
 * No Node builtins here: client code can reach this module through server
 * actions. Webhook addresses need one, so they are in webhookUrl.ts.
 */
const LOCAL_URL = 'http://localhost:3000';

/** Where people open the app: links in emails, docs and generated clients. */
const APP_URL_SETTINGS = ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_BASE_URL', 'NEXTAUTH_URL'] as const;

export class DeploymentUrlNotConfiguredError extends Error {
  constructor(purpose: string, settings: readonly string[]) {
    super(`No address is configured for ${purpose}. Set one of: ${settings.join(', ')}.`);
    this.name = 'DeploymentUrlNotConfiguredError';
  }
}

export function isDevelopment(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.APP_ENV === 'development';
}

// Settings are read by computed name: Next.js would otherwise replace
// NEXT_PUBLIC_* with the value from the machine that built the image.
export function resolveFromSettings(settings: readonly string[], purpose: string): string {
  for (const name of settings) {
    const value = process.env[name]?.trim();
    if (value) return value.replace(/\/+$/, '');
  }
  if (process.env.NODE_ENV === 'production' && !isDevelopment()) {
    throw new DeploymentUrlNotConfiguredError(purpose, settings);
  }
  return LOCAL_URL;
}

/** Address of this deployment's web app, without a trailing slash. */
export function resolveAppUrl(): string {
  return resolveFromSettings(APP_URL_SETTINGS, 'the application');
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
