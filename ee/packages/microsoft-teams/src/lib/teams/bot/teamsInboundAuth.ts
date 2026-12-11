import { NextResponse } from 'next/server';
import type { JWTPayload } from 'jose';
import { verifyTeamsBotRequest } from './teamsBotJwtVerifier';
import { isTrustedServiceUrl } from './teamsBotConnector';
import { teamsBotCredentialGuidance } from './teamsBotCredentials';

/**
 * Shared inbound verification for every Teams surface (bot messages, message
 * extension, quick actions). All three receive Bot Framework activities and
 * must satisfy the same contract:
 *
 * 1. A valid Bot Framework JWT (issuer + audience = the resolved bot app id).
 * 2. Fail closed when bot credentials are unconfigured (403, never process).
 * 3. The activity serviceUrl must be a trusted Bot Framework host and match
 *    the token's serviceurl claim when present.
 * 4. Identity fields in the body (from.aadObjectId, channelData.tenant.id)
 *    must agree with the verified token claims (oid, tid) when both exist;
 *    verified claims are the source of truth.
 * 5. When credentials come from a tenant's Microsoft profile, the PSA tenant
 *    the activity resolves to must be one of the tenants that selected the
 *    profile the token was issued for.
 */

export interface TeamsInboundIdentityShape {
  serviceUrl?: string | null;
  from?: {
    id?: string | null;
    aadObjectId?: string | null;
  } | null;
  channelData?: {
    tenant?: {
      id?: string | null;
    } | null;
  } | null;
}

export interface TeamsVerifiedInboundIdentity {
  /** AAD object id, preferring the verified oid claim over the body. */
  microsoftUserId: string | null;
  /** Microsoft (Entra) tenant id, preferring the verified tid claim. */
  microsoftTenantId: string | null;
  /** Activity serviceUrl (already checked against the trust list). */
  serviceUrl: string | null;
  /**
   * PSA tenants this token's audience is valid for, or null when the deployment
   * authenticates with a single environment-configured bot identity (no
   * per-tenant restriction to apply). Tenant resolution must stay inside this
   * set so a token minted for one tenant's bot cannot act in another.
   */
  allowedPsaTenants: string[] | null;
  payload: JWTPayload;
}

export type TeamsInboundVerification =
  | { status: 'verified'; identity: TeamsVerifiedInboundIdentity }
  | { status: 'unconfigured'; reason: 'bot_credentials_not_configured' }
  | { status: 'rejected'; reason: string };

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function claimString(payload: JWTPayload, key: string): string | null {
  return normalizeOptionalString(payload[key]);
}

function normalizeServiceUrl(value: string): string {
  return value.replace(/\/+$/, '').toLowerCase();
}

function identitiesDiffer(a: string | null, b: string | null): boolean {
  return Boolean(a && b && a.toLowerCase() !== b.toLowerCase());
}

export function checkTeamsActivityAgainstClaims(
  payload: JWTPayload,
  activity: TeamsInboundIdentityShape,
  allowedPsaTenants: string[] | null = null
): TeamsInboundVerification {
  const activityServiceUrl = normalizeOptionalString(activity.serviceUrl);
  const claimServiceUrl = claimString(payload, 'serviceurl');

  if (activityServiceUrl) {
    if (!isTrustedServiceUrl(activityServiceUrl)) {
      return { status: 'rejected', reason: 'untrusted_service_url' };
    }
    if (
      claimServiceUrl &&
      normalizeServiceUrl(claimServiceUrl) !== normalizeServiceUrl(activityServiceUrl)
    ) {
      return { status: 'rejected', reason: 'service_url_claim_mismatch' };
    }
  }

  const claimObjectId = claimString(payload, 'oid');
  const bodyObjectId = normalizeOptionalString(activity.from?.aadObjectId);
  if (identitiesDiffer(claimObjectId, bodyObjectId)) {
    return { status: 'rejected', reason: 'aad_object_id_mismatch' };
  }

  const claimTenantId = claimString(payload, 'tid');
  const bodyTenantId = normalizeOptionalString(activity.channelData?.tenant?.id);
  if (identitiesDiffer(claimTenantId, bodyTenantId)) {
    return { status: 'rejected', reason: 'microsoft_tenant_mismatch' };
  }

  return {
    status: 'verified',
    identity: {
      microsoftUserId: claimObjectId || bodyObjectId || null,
      microsoftTenantId: claimTenantId || bodyTenantId || null,
      serviceUrl: activityServiceUrl || claimServiceUrl || null,
      allowedPsaTenants,
      payload,
    },
  };
}

export async function verifyTeamsInboundActivity(params: {
  authorizationHeader: string | null;
  activity: TeamsInboundIdentityShape;
}): Promise<TeamsInboundVerification> {
  const verification = await verifyTeamsBotRequest(params.authorizationHeader);
  if (verification.status === 'unconfigured') {
    return { status: 'unconfigured', reason: 'bot_credentials_not_configured' };
  }
  if (verification.status === 'rejected') {
    return { status: 'rejected', reason: verification.reason };
  }
  return checkTeamsActivityAgainstClaims(
    verification.payload,
    params.activity,
    verification.allowedPsaTenants
  );
}

export type TeamsInboundSurface = 'bot' | 'message_extension' | 'quick_actions';

function unconfiguredMessage(): string {
  return (
    'Teams bot connector credentials are not configured, so inbound Teams requests are rejected. ' +
    teamsBotCredentialGuidance() +
    ' Then retry.'
  );
}

function unauthorizedResponse(): NextResponse {
  return NextResponse.json(
    { error: 'unauthorized', message: 'Bot Framework request verification failed.' },
    { status: 401 }
  );
}

export type AuthenticatedTeamsInboundRequest<TActivity> =
  | { ok: true; activity: TActivity; identity: TeamsVerifiedInboundIdentity }
  | { ok: false; response: NextResponse };

/**
 * Type guard for the rejection branch. Callers use this instead of a bare
 * `if (!auth.ok)` because the EE server app typechecks these files with
 * `strict: false`, where boolean-discriminant narrowing does not apply; a type
 * predicate narrows correctly under both strict and non-strict settings.
 */
export function isTeamsInboundRejected<TActivity>(
  result: AuthenticatedTeamsInboundRequest<TActivity>,
): result is { ok: false; response: NextResponse } {
  return !result.ok;
}

/**
 * Route-level guard used by all Teams inbound POST handlers. Verifies the
 * Bot Framework JWT before touching the body, then parses the activity and
 * checks it against the verified claims. Callers receive either the parsed
 * activity plus verified identity, or a ready-to-return error response.
 */
export async function authenticateTeamsInboundRequest<TActivity extends TeamsInboundIdentityShape>(
  request: Request,
  surface: TeamsInboundSurface
): Promise<AuthenticatedTeamsInboundRequest<TActivity>> {
  const verification = await verifyTeamsBotRequest(request.headers.get('authorization'));

  if (verification.status === 'unconfigured') {
    console.warn(`[teams-${surface}] rejected inbound request`, {
      reason: 'bot_credentials_not_configured',
    });
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'bot_connector_not_configured', message: unconfiguredMessage() },
        { status: 403 }
      ),
    };
  }

  if (verification.status === 'rejected') {
    console.warn(`[teams-${surface}] rejected inbound request`, { reason: verification.reason });
    return { ok: false, response: unauthorizedResponse() };
  }

  let activity: TActivity;
  try {
    activity = (await request.json()) as TActivity;
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'invalid_json',
          message: 'The Teams request body must be valid JSON.',
        },
        { status: 400 }
      ),
    };
  }

  const consistency = checkTeamsActivityAgainstClaims(
    verification.payload,
    activity,
    verification.allowedPsaTenants
  );
  if (consistency.status !== 'verified') {
    const reason = consistency.status === 'rejected' ? consistency.reason : consistency.status;
    console.warn(`[teams-${surface}] rejected inbound request`, { reason });
    return { ok: false, response: unauthorizedResponse() };
  }

  return { ok: true, activity, identity: consistency.identity };
}
