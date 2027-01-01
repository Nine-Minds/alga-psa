/**
 * Single source of truth for whether the environment-backed system email
 * provider exists.
 *
 * - `disabled`:     EMAIL_ENABLE is "false" (trimmed, case-insensitive).
 * - `unconfigured`: not disabled, but the credential for the resolved provider
 *                   type is missing (RESEND_API_KEY for resend, EMAIL_HOST for smtp).
 * - `configured`:   not disabled and credentials are present.
 *
 * EMAIL_ENABLE is an off switch only. Any other value (unset, empty, "true",
 * anything else) counts as "not disabled".
 */
export type SystemEmailProviderType = 'smtp' | 'resend';

export type SystemEmailState =
  | { state: 'disabled' }
  | { state: 'unconfigured' }
  | { state: 'configured'; providerType: SystemEmailProviderType };

function isSet(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

export function resolveSystemEmailState(env: NodeJS.ProcessEnv = process.env): SystemEmailState {
  if ((env.EMAIL_ENABLE ?? '').trim().toLowerCase() === 'false') {
    return { state: 'disabled' };
  }

  const requested = (env.EMAIL_PROVIDER_TYPE ?? '').trim().toLowerCase();
  let providerType: SystemEmailProviderType;
  if (requested === 'resend') {
    providerType = 'resend';
  } else if (requested !== '') {
    // 'smtp' or any unrecognised name: the factory has always treated these as smtp.
    providerType = 'smtp';
  } else {
    providerType = isSet(env.RESEND_API_KEY) ? 'resend' : 'smtp';
  }

  const hasCredential = providerType === 'resend' ? isSet(env.RESEND_API_KEY) : isSet(env.EMAIL_HOST);
  return hasCredential ? { state: 'configured', providerType } : { state: 'unconfigured' };
}

/** Convenience for callers that only need a yes/no. */
export function isSystemEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSystemEmailState(env).state === 'configured';
}

/**
 * Was mail clearly intended, even though the credential is missing?
 *
 * Only meaningful for the `unconfigured` state; `disabled` and `configured`
 * are never "intended but missing". Intent is judged ONLY from settings a human
 * explicitly supplied, never from values that compose files or charts inject
 * on every install:
 *
 *  - docker-compose*.yaml always set EMAIL_FROM=noreply@example.com,
 *    EMAIL_PORT=587 and EMAIL_USERNAME=noreply@example.com; docker-compose.ee.yaml
 *    (and prebuilt.ee) also always set EMAIL_PROVIDER_TYPE=smtp and an empty
 *    RESEND_API_KEY. The app Helm chart always renders EMAIL_FROM/EMAIL_HOST/
 *    EMAIL_PORT/EMAIL_USERNAME/EMAIL_PASSWORD (possibly empty) but renders
 *    EMAIL_PROVIDER_TYPE only when set. ee/helm/workflow-worker defaults to
 *    provider "" and renders nothing.
 *
 * Rule:
 *  - resend intent: EMAIL_PROVIDER_TYPE=resend (never defaulted anywhere) and
 *    RESEND_API_KEY missing.
 *  - smtp intent: an SMTP-only setting no default supplies (EMAIL_PASSWORD /
 *    EMAIL_PASS, or legacy SMTP_HOST / SMTP_USER / SMTP_PASS) while EMAIL_HOST
 *    is missing. EMAIL_PROVIDER_TYPE=smtp, EMAIL_FROM, EMAIL_PORT and
 *    EMAIL_USERNAME/EMAIL_USER alone are NOT intent, because defaults inject them.
 */
export type SystemEmailIntent =
  | { intended: false }
  | { intended: true; providerType: SystemEmailProviderType; missing: 'RESEND_API_KEY' | 'EMAIL_HOST'; because: string };

const SMTP_INTENT_KEYS = ['EMAIL_PASSWORD', 'EMAIL_PASS', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'] as const;

export function resolveSystemEmailIntent(env: NodeJS.ProcessEnv = process.env): SystemEmailIntent {
  if (resolveSystemEmailState(env).state !== 'unconfigured') {
    return { intended: false };
  }
  if ((env.EMAIL_PROVIDER_TYPE ?? '').trim().toLowerCase() === 'resend') {
    return { intended: true, providerType: 'resend', missing: 'RESEND_API_KEY', because: 'EMAIL_PROVIDER_TYPE=resend' };
  }
  const smtpKey = SMTP_INTENT_KEYS.find((key) => isSet(env[key]));
  if (smtpKey) {
    return { intended: true, providerType: 'smtp', missing: 'EMAIL_HOST', because: `${smtpKey} is set` };
  }
  return { intended: false };
}

/** The warning text for an intended-but-missing setup, or null. Names variables only, never values. */
export function getSystemEmailIntentWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const intent = resolveSystemEmailIntent(env);
  if (!intent.intended) return null;
  return (
    `System email will not be sent: ${intent.missing} is not set (${intent.because}). ` +
    `Set ${intent.missing}, or set EMAIL_ENABLE=false to turn system email off deliberately.`
  );
}
