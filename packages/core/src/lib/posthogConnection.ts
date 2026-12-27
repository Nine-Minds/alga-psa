/**
 * Which PostHog project this deployment reports to and reads flags from.
 *
 * PostHog's US and EU clouds are separate services: a project, its key and its
 * feature flags exist in one of them only. The host and the key therefore
 * belong together, and a host without its own key is refused.
 *
 * Read on the server at runtime. The browser gets the result from the root
 * layout, because NEXT_PUBLIC_* values are fixed when the image is built.
 */
import logger from './logger';

export interface PostHogConnection {
  /** Project key. Public by design: it is sent to every browser. */
  key: string;
  /** Where events go and flags are read. */
  host: string;
  /** PostHog's own web app, used for links and its management API. */
  uiHost: string;
}

const DEFAULT_KEY = 'phc_RiwIhTqFG1NOWw6TS53fpnj3B7fAGv2Ixx7JD2S4IIn';
const DEFAULT_HOST = 'https://us.i.posthog.com';

/** PostHog Cloud serves ingestion from `<region>.i.posthog.com` and the app from `<region>.posthog.com`. */
function uiHostFor(host: string): string {
  return host.replace(/\.i\.posthog\.com$/, '.posthog.com');
}

function readSetting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim().replace(/\/+$/, '') || undefined;
}

let reportedMissingKey = false;

/** Null means "do not contact PostHog": sending to the wrong project is worse than sending nothing. */
export function resolvePostHogConnection(env: NodeJS.ProcessEnv = process.env): PostHogConnection | null {
  const configuredHost = readSetting(env, 'POSTHOG_HOST');
  const configuredKey = readSetting(env, 'POSTHOG_KEY');
  const host = configuredHost ?? DEFAULT_HOST;

  if (host !== DEFAULT_HOST && !configuredKey) {
    if (!reportedMissingKey) {
      reportedMissingKey = true;
      logger.error('[posthog] POSTHOG_HOST is set without POSTHOG_KEY. Analytics is off and feature flags use their defaults.', { host });
    }
    return null;
  }

  return {
    key: configuredKey ?? DEFAULT_KEY,
    host,
    uiHost: readSetting(env, 'POSTHOG_UI_HOST') ?? uiHostFor(host),
  };
}
