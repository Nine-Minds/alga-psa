import {
  resolveDeploymentCapabilities,
  type TeamsBotCredentialSource,
} from '@alga-psa/shared/core/deploymentProfile';

/**
 * The single source of Bot Framework credentials for every Teams reader:
 * connector, inbound verifier, bot handler, auth callback, settings actions,
 * setup validation and diagnostics.
 *
 * Precedence is the same everywhere. The three `TEAMS_BOT_APP_*` variables win
 * whenever all of them are set, on every deployment, and are read without
 * touching the database or the secret store. Only when they are unset does the
 * deployment capability decide: hosted stops there and fails closed, while the
 * appliance falls back to the Microsoft profile the admin already selected for
 * Teams (the setup guide requires that profile to be the same app registration
 * as the Azure Bot, so it is not a second identity).
 */

export type BotCredentialSource = 'env' | 'profile';

export interface ResolvedBotCredentials {
  /** Bot Framework app (client) id — also the accepted inbound audience. */
  appId: string;
  /** Entra directory (tenant) id that owns the app registration. */
  tenantId: string;
  password: string;
  source: BotCredentialSource;
}

interface CachedCredentials {
  credentials: ResolvedBotCredentials;
  expiresAt: number;
}

/**
 * Short enough that a rotated profile secret is picked up without a restart
 * even if nothing evicts the entry, long enough that a burst of activities
 * costs one profile read. Rejections also evict explicitly (see
 * `evictProfileBotCredentials`), and every admin-facing surface reads with
 * `{ fresh: true }`, so this is only the backstop for the send/inbound paths.
 */
const PROFILE_CACHE_TTL_MS = 60_000;

const profileCredentialsCache = new Map<string, CachedCredentials>();

export function teamsBotCredentialSource(): TeamsBotCredentialSource {
  return resolveDeploymentCapabilities().teamsBot.credentialSource;
}

export const BOT_ENV_CREDENTIAL_GUIDANCE =
  'Configure TEAMS_BOT_APP_ID, TEAMS_BOT_APP_TENANT_ID, and TEAMS_BOT_APP_PASSWORD.';
export const BOT_PROFILE_CREDENTIAL_GUIDANCE =
  'Select a Microsoft profile with a client ID, directory (tenant) ID and client secret for Teams under Settings -> Integrations -> Microsoft.';

/**
 * Operator guidance worded for the credential source actually in play. Pass the
 * resolved source when credentials exist but Microsoft rejected them; omit it
 * when nothing resolved, and the deployment capability decides.
 */
export function teamsBotCredentialGuidance(source?: BotCredentialSource): string {
  const effective =
    source ?? (teamsBotCredentialSource() === 'env_then_profile' ? 'profile' : 'env');
  return effective === 'profile' ? BOT_PROFILE_CREDENTIAL_GUIDANCE : BOT_ENV_CREDENTIAL_GUIDANCE;
}

let loggedPartialEnvCredentials = false;

function normalize(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * All three variables or nothing. A deployment with one or two of them set is
 * misconfigured, not partially configured: mixing a deployment-level app id
 * with a tenant profile's secret would authenticate as neither identity.
 */
export function readBotCredentialsFromEnv(): ResolvedBotCredentials | null {
  const appId = normalize(process.env.TEAMS_BOT_APP_ID);
  const tenantId = normalize(process.env.TEAMS_BOT_APP_TENANT_ID);
  const password = normalize(process.env.TEAMS_BOT_APP_PASSWORD);

  if (appId && tenantId && password) {
    return { appId, tenantId, password, source: 'env' };
  }

  if ((appId || tenantId || password) && !loggedPartialEnvCredentials) {
    loggedPartialEnvCredentials = true;
    console.warn(
      '[teams-bot] ignoring partially set TEAMS_BOT_APP_* credentials; all three of TEAMS_BOT_APP_ID, TEAMS_BOT_APP_TENANT_ID and TEAMS_BOT_APP_PASSWORD are required',
      {
        appIdPresent: Boolean(appId),
        tenantIdPresent: Boolean(tenantId),
        passwordPresent: Boolean(password),
      }
    );
  }

  return null;
}

interface TeamsIntegrationCredentialRow {
  selected_profile_id: string | null;
  install_status: string | null;
}

interface MicrosoftProfileCredentialRow {
  profile_id: string;
  client_id: string | null;
  tenant_id: string | null;
  client_secret_ref: string | null;
  is_archived: boolean | null;
}

interface ProfileCredentialRead {
  credentials: ResolvedBotCredentials | null;
  /**
   * The install state lets the runtime act with these credentials too, so they
   * may be shared through the cache. False for a read that only resolved
   * because the caller asked about a `not_configured` integration.
   */
  cacheable: boolean;
}

const UNRESOLVED_PROFILE_READ: ProfileCredentialRead = { credentials: null, cacheable: false };

/**
 * The database and secret-store modules are loaded only on the profile path.
 * Keeping them out of the module graph means a deployment with the variables
 * set performs no extra module work (NFR1), and the inbound JWT verifier —
 * which imports this module — stays importable wherever the connector is.
 */
async function readProfileBotCredentials(
  tenant: string,
  includeUnconfigured: boolean
): Promise<ProfileCredentialRead> {
  const [{ getAdminConnection, tenantDb }, { getSecretProviderInstance }] = await Promise.all([
    import('@alga-psa/db'),
    import('@alga-psa/core/secrets'),
  ]);

  const db = tenantDb(await getAdminConnection(), tenant);
  const integration = await db
    .table<TeamsIntegrationCredentialRow>('teams_integrations')
    .first();

  if (!integration || !integration.selected_profile_id) {
    return UNRESOLVED_PROFILE_READ;
  }

  // Runtime readers accept anything but `not_configured`, matching
  // teamsMicrosoftProviderResolution. An admin-driven check asks about the
  // profile rather than the install state, so it opts in to that state too:
  // the guided wizard validates the connector before activation, and a
  // Deactivate puts the row back to `not_configured` with the profile intact.
  const cacheable = integration.install_status !== 'not_configured';
  if (!cacheable && !includeUnconfigured) {
    return UNRESOLVED_PROFILE_READ;
  }

  const profile = await db
    .table<MicrosoftProfileCredentialRow>('microsoft_profiles')
    .where({ profile_id: integration.selected_profile_id })
    .first();
  if (!profile || profile.is_archived) {
    return UNRESOLVED_PROFILE_READ;
  }

  const appId = normalize(profile.client_id);
  const directoryId = normalize(profile.tenant_id);
  const secretRef = normalize(profile.client_secret_ref);
  if (!appId || !directoryId || !secretRef) {
    return UNRESOLVED_PROFILE_READ;
  }

  const secretProvider = await getSecretProviderInstance();
  const password = normalize(await secretProvider.getTenantSecret(tenant, secretRef));
  if (!password) {
    return UNRESOLVED_PROFILE_READ;
  }

  return {
    credentials: { appId, tenantId: directoryId, password, source: 'profile' },
    cacheable,
  };
}

export interface ResolveBotCredentialsOptions {
  /**
   * Skip the cache, read the profile and the secret store now, and refresh the
   * cache with what comes back. Admin-facing surfaces — the settings status,
   * setup validation and diagnostics — always pass this: an admin who just
   * added or rotated the profile's client secret must be told what the profile
   * holds now, not what an inbound activity cached up to a minute ago.
   */
  fresh?: boolean;
  /**
   * Also evaluate the selected profile while the Teams integration row is still
   * `not_configured`. The guided setup wizard checks the Bot Framework
   * connector before the admin activates Teams, and Deactivate puts the row
   * back to `not_configured` without touching the profile, so an admin asking
   * "are these bot credentials good?" must be answered about the profile and
   * not about the install state. Senders never pass this, and credentials
   * resolved under it are never cached, so the runtime still fails closed until
   * Teams is configured.
   */
  includeUnconfigured?: boolean;
}

/**
 * Resolve the credentials the deployment should act with for `tenant`.
 * Returns null when nothing can be resolved; every caller fails closed on that.
 */
export async function resolveBotCredentials(
  tenant?: string | null,
  options: ResolveBotCredentialsOptions = {}
): Promise<ResolvedBotCredentials | null> {
  const envCredentials = readBotCredentialsFromEnv();
  if (envCredentials) {
    return envCredentials;
  }

  if (teamsBotCredentialSource() === 'env') {
    return null;
  }

  const psaTenant = normalize(tenant);
  if (!psaTenant) {
    return null;
  }

  if (!options.fresh) {
    const cached = profileCredentialsCache.get(psaTenant);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.credentials;
    }
  }

  let read: ProfileCredentialRead = UNRESOLVED_PROFILE_READ;
  try {
    read = await readProfileBotCredentials(psaTenant, Boolean(options.includeUnconfigured));
  } catch (error) {
    console.warn('[teams-bot] failed to read bot credentials from the selected Microsoft profile', {
      tenant: psaTenant,
      error: error instanceof Error ? error.message : String(error),
    });
    // A transient database or secret-store failure is not evidence about the
    // profile, so a previously resolved entry is left in place for the send
    // path; this call still fails closed.
    return null;
  }

  // "Nothing resolved" is never cached. It is the state an admin fixes by
  // editing the Microsoft profile, and no profile edit evicts this cache, so
  // caching it would keep the "cannot reply" banner and the diagnostics
  // failure up for another minute after the secret was supplied.
  if (!read.credentials) {
    profileCredentialsCache.delete(psaTenant);
    return null;
  }

  if (!read.cacheable) {
    // Teams is still `not_configured`: only the admin-facing check asked for
    // this answer, and the senders must keep failing closed.
    profileCredentialsCache.delete(psaTenant);
    return read.credentials;
  }

  profileCredentialsCache.set(psaTenant, {
    credentials: read.credentials,
    expiresAt: Date.now() + PROFILE_CACHE_TTL_MS,
  });
  return read.credentials;
}

export async function isBotConnectorConfigured(
  tenant?: string | null,
  options: ResolveBotCredentialsOptions = {}
): Promise<boolean> {
  return (await resolveBotCredentials(tenant, options)) !== null;
}

export interface TeamsBotConnectorStatus {
  configured: boolean;
  /** The deployment's credential source, so surfaces can word their guidance. */
  credentialSource: TeamsBotCredentialSource;
}

export async function resolveTeamsBotConnectorStatus(
  tenant?: string | null,
  options: ResolveBotCredentialsOptions = {}
): Promise<TeamsBotConnectorStatus> {
  return {
    configured: await isBotConnectorConfigured(tenant, options),
    credentialSource: teamsBotCredentialSource(),
  };
}

/**
 * Drop cached profile credentials so the next resolution re-reads the secret.
 * Called when Microsoft rejects the credentials we hold, which is what a secret
 * rotation looks like from here — the admin edits the profile and the next send
 * must pick the new value up without a restart.
 */
export function evictProfileBotCredentials(tenant?: string | null): void {
  const psaTenant = normalize(tenant);
  if (!psaTenant) {
    profileCredentialsCache.clear();
    return;
  }
  profileCredentialsCache.delete(psaTenant);
}

export function resetTeamsBotCredentialsCacheForTests(): void {
  profileCredentialsCache.clear();
  loggedPartialEnvCredentials = false;
}

export interface TeamsBotIdentity {
  tenant: string;
  clientId: string;
}

/**
 * Every PSA tenant whose Teams integration is active and selects a non-archived
 * Microsoft profile, with that profile's client id. Used by inbound
 * verification in profile mode to pin the accepted token audience before a PSA
 * tenant is known.
 *
 * Same query shape `resolveTeamsTenantContext` already runs on every inbound
 * request: admin connection, justified unscoped `teams_integrations` joined to
 * `microsoft_profiles` on tenant and profile id. The two tables are colocated
 * on `tenant` and hold at most one integration row per tenant, so this needs no
 * new index. Runs only in profile mode.
 */
export async function listActiveTeamsBotIdentities(): Promise<TeamsBotIdentity[]> {
  const { getAdminConnection, tenantDb } = await import('@alga-psa/db');
  const db = tenantDb(await getAdminConnection(), 'teams-bot-audience-discovery');
  const rowsQuery = db
    .unscoped<{ tenant: string; client_id: string | null }>(
      'teams_integrations as teams',
      'Teams inbound verification pins the accepted bot token audience before the PSA tenant is known'
    )
    .select('teams.tenant', 'profiles.client_id')
    .where('teams.install_status', 'active')
    .andWhere('profiles.is_archived', false);

  db.tenantJoin(rowsQuery, 'microsoft_profiles as profiles', 'teams.selected_profile_id', 'profiles.profile_id');

  const rows = (await rowsQuery) || [];
  return rows
    .map((row) => ({ tenant: row.tenant, clientId: normalize(row.client_id) }))
    .filter((row): row is TeamsBotIdentity => Boolean(row.tenant && row.clientId));
}
