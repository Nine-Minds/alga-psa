import { createLocalJWKSet, decodeJwt, jwtVerify, type JWTPayload } from 'jose';
import { isTeamsEmulatorModeEnabled } from '../emulatorMode';
import {
  listActiveTeamsBotIdentities,
  readBotCredentialsFromEnv,
  teamsBotCredentialSource,
} from './teamsBotCredentials';

const BOT_FRAMEWORK_OPENID_URL =
  'https://login.botframework.com/v1/.well-known/openidconfiguration';
const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';

/**
 * With the emulator gate explicitly on, the OpenID discovery document may be
 * redirected at a local emulator (algasim), which publishes its own JWKS and
 * signs the activities it injects. Verification itself is untouched: signature,
 * issuer, and audience are still fully checked against whatever JWKS is
 * discovered.
 */
function openIdConfigUrl(): string {
  if (!isTeamsEmulatorModeEnabled()) {
    return BOT_FRAMEWORK_OPENID_URL;
  }
  return process.env.TEAMS_BOT_OPENID_CONFIG_URL?.trim() || BOT_FRAMEWORK_OPENID_URL;
}

interface OpenIdConfig {
  jwks_uri?: string;
  issuer?: string;
}

interface CachedJwksContext {
  jwks: ReturnType<typeof createLocalJWKSet>;
  issuer: string;
  refreshedAt: number;
}

const JWKS_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const EMULATOR_JWKS_CACHE_TTL_MS = 30 * 1000;

/**
 * A restarted emulator regenerates its signing keypair, so caching its JWKS for
 * 12h would reject every injected activity until the app itself is restarted.
 * Keying off the resolved URL keeps production — and any run without the
 * override — on the long TTL automatically.
 */
function jwksCacheTtlMs(): number {
  return openIdConfigUrl() === BOT_FRAMEWORK_OPENID_URL
    ? JWKS_CACHE_TTL_MS
    : EMULATOR_JWKS_CACHE_TTL_MS;
}

let cachedContext: CachedJwksContext | null = null;
let inFlightConfigFetch: Promise<CachedJwksContext> | null = null;

export function resetTeamsBotJwksCacheForTests(): void {
  cachedContext = null;
  inFlightConfigFetch = null;
}

async function loadJwksContext(): Promise<CachedJwksContext> {
  if (cachedContext && Date.now() - cachedContext.refreshedAt < jwksCacheTtlMs()) {
    return cachedContext;
  }

  if (inFlightConfigFetch) {
    return inFlightConfigFetch;
  }

  inFlightConfigFetch = (async () => {
    const response = await fetch(openIdConfigUrl());
    if (!response.ok) {
      throw new Error(
        `Failed to fetch Bot Framework OpenID config (${response.status} ${response.statusText})`
      );
    }
    const config = (await response.json()) as OpenIdConfig;
    if (!config.jwks_uri) {
      throw new Error('Bot Framework OpenID config did not include jwks_uri.');
    }
    const jwksResponse = await fetch(config.jwks_uri);
    if (!jwksResponse.ok) {
      throw new Error(
        `Failed to fetch Bot Framework JWKS (${jwksResponse.status} ${jwksResponse.statusText})`
      );
    }
    const jwks = createLocalJWKSet(await jwksResponse.json());
    const next: CachedJwksContext = {
      jwks,
      issuer: config.issuer || BOT_FRAMEWORK_ISSUER,
      refreshedAt: Date.now(),
    };
    cachedContext = next;
    return next;
  })().finally(() => {
    inFlightConfigFetch = null;
  });

  return inFlightConfigFetch;
}

export type TeamsBotVerificationResult =
  | {
      status: 'verified';
      payload: JWTPayload;
      /**
       * The PSA tenants whose Teams integration selects the Microsoft profile
       * this token's audience belongs to. Null in environment-variable mode,
       * where the deployment has a single bot identity and the audience says
       * nothing about which tenant an activity belongs to.
       */
      allowedPsaTenants: string[] | null;
    }
  | { status: 'unconfigured' }
  | { status: 'rejected'; reason: string };

function extractBearer(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

/**
 * The audience claim of the *unverified* token, used only to pick which app id
 * the signature is then verified against. A token whose audience matches no
 * active Teams integration is rejected before any tenant work happens, and
 * nothing is ever processed on the strength of this claim alone.
 */
function readUnverifiedAudience(token: string): string | null {
  let payload: JWTPayload;
  try {
    payload = decodeJwt(token);
  } catch {
    return null;
  }
  const audience = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
  const normalized = typeof audience === 'string' ? audience.trim() : '';
  return normalized || null;
}

async function verifyAgainstAudience(
  token: string,
  audience: string,
  allowedPsaTenants: string[] | null
): Promise<TeamsBotVerificationResult> {
  let context: CachedJwksContext;
  try {
    context = await loadJwksContext();
  } catch (err) {
    return {
      status: 'rejected',
      reason: `openid_config_fetch_failed: ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }

  try {
    const { payload } = await jwtVerify(token, context.jwks, {
      issuer: context.issuer,
      audience,
    });
    return { status: 'verified', payload, allowedPsaTenants };
  } catch (err) {
    return {
      status: 'rejected',
      reason: err instanceof Error ? err.message : 'invalid_token',
    };
  }
}

export async function verifyTeamsBotRequest(
  authHeader: string | null
): Promise<TeamsBotVerificationResult> {
  const envCredentials = readBotCredentialsFromEnv();
  const token = extractBearer(authHeader);

  if (envCredentials) {
    if (!token) {
      return { status: 'rejected', reason: 'missing_bearer_token' };
    }
    return verifyAgainstAudience(token, envCredentials.appId, null);
  }

  if (teamsBotCredentialSource() === 'env') {
    // Without bot credentials there is no audience to validate against, so no
    // inbound request can ever be verified. Callers must fail closed on this
    // status; processing unauthenticated activities is never acceptable.
    return { status: 'unconfigured' };
  }

  if (!token) {
    return { status: 'rejected', reason: 'missing_bearer_token' };
  }

  const audience = readUnverifiedAudience(token);
  if (!audience) {
    return { status: 'rejected', reason: 'missing_audience_claim' };
  }

  let identities: Awaited<ReturnType<typeof listActiveTeamsBotIdentities>>;
  try {
    identities = await listActiveTeamsBotIdentities();
  } catch (err) {
    return {
      status: 'rejected',
      reason: `bot_audience_lookup_failed: ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }

  if (identities.length === 0) {
    // No tenant has finished Teams setup, so this deployment has no bot
    // identity at all — the same fail-closed state as missing variables.
    return { status: 'unconfigured' };
  }

  const wanted = audience.toLowerCase();
  const matched = identities.filter((identity) => identity.clientId.toLowerCase() === wanted);
  if (matched.length === 0) {
    return { status: 'rejected', reason: 'bot_audience_not_recognized' };
  }

  // The audience the signature is checked against is the token's own claim, not
  // the stored client id: app ids are case-insensitive GUIDs, the match above
  // treats them that way, but jose compares the audience exactly. Verifying
  // against the stored casing would reject every activity for a profile whose
  // client id an admin pasted in uppercase — while the diagnostics, which
  // compare case-insensitively too, reported the bot as healthy.
  return verifyAgainstAudience(
    token,
    audience,
    matched.map((identity) => identity.tenant)
  );
}
