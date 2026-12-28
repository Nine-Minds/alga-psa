import axios, { AxiosError, type AxiosResponse } from 'axios';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import {
  getMicrosoftGraphBaseUrl,
  getMicrosoftGraphBetaBaseUrl,
} from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import {
  refreshEntraDirectAccessTokenForTenant,
  refreshEntraDirectToken,
} from '../../auth/refreshDirectToken';
import { ENTRA_DIRECT_SECRET_KEYS } from '../../secrets';
import { normalizeEntraSyncUser } from '../../sync/types';
import {
  EntraOperatorError,
  classifyDirectTransportError,
  directConnectivityGuidance,
  isTimeoutError,
} from '../../entraOperatorError';
import {
  classifyDirectoryGroup,
  collectRequestedGroupIds,
  createSnapshotId,
  createSnapshotRevision,
  dedupeReasons,
  extractAssignedLicenseSkuIds,
  indexCompletePriorUsers,
  isSameOriginGraphUrl,
  isUsablePriorSnapshot,
  normalizeSnapshotId,
  summarizeSnapshotCompleteness,
} from '../../snapshot/helpers';
import type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectoryGroupCatalogFact,
  EntraDirectoryGroupMetadata,
  EntraDirectorySharedMailboxFact,
  EntraDirectorySnapshot,
  EntraDirectorySnapshotGroupMembership,
  EntraDirectorySnapshotUser,
  EntraDirectorySnapshotUsers,
  EntraListManagedTenantsInput,
  EntraListUsersForTenantInput,
  EntraManagedTenantRecord,
  EntraManagedUserRecord,
  EntraProviderAdapter,
  EntraSnapshotIncompleteReason,
  EntraSnapshotUserAttributeField,
} from '../types';

/** How long one Graph page has to arrive before we call it a timeout. */
const GRAPH_REQUEST_TIMEOUT_MS = 20_000;

// Resolved per call: MICROSOFT_GRAPH_BASE_URL points the whole adapter at the
// Graph emulator (test-harness/graph-emulator) so the integration can be walked
// end to end without a CSP tenant. The Lighthouse tenant list lives on the
// beta base (the managedTenants API is beta-only; v1.0 answers 400), with its
// own emulator override MICROSOFT_GRAPH_BETA_BASE_URL. Per-customer directory
// reads (/users, /groups) use v1.0 with a token minted against the customer
// tenant's authority — managedTenants has no user directory.
const graphBaseUrl = (): string => getMicrosoftGraphBaseUrl();
const graphBetaBaseUrl = (): string => getMicrosoftGraphBetaBaseUrl();
const GRAPH_USER_SELECT = ['id','displayName','givenName','surname','mail','userPrincipalName','accountEnabled','jobTitle','mobilePhone','businessPhones','userType','assignedLicenses'].join(',');
const GRAPH_SNAPSHOT_USER_SELECT = [
  'id',
  'displayName',
  'givenName',
  'surname',
  'mail',
  'userPrincipalName',
  'accountEnabled',
  'jobTitle',
  'mobilePhone',
  'businessPhones',
  'userType',
  'assignedLicenses',
  'department',
  'companyName',
].join(',');
const DEFAULT_SNAPSHOT_MAX_PAGES = 1_000;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function extractHttpStatusFromSanitizedError(error: Error): number | null {
  const match = /\(HTTP (\d{3})\b/.exec(error.message);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function classifyDirectSnapshotError(
  error: unknown,
  context: 'users' | 'group_members' | 'groups',
  pagesRead: number
): {
  readonly reasons: readonly EntraSnapshotIncompleteReason[];
  readonly primaryReason: EntraSnapshotIncompleteReason;
  readonly detail: string;
} {
  const sanitized = sanitizeGraphError(error);
  const detail = sanitized.message;

  if (
    isTimeoutError(error) ||
    (sanitized instanceof EntraOperatorError && sanitized.code === 'timeout')
  ) {
    const reasons: EntraSnapshotIncompleteReason[] =
      pagesRead > 0 ? ['timeout', 'missing_page'] : ['timeout'];
    return { reasons, primaryReason: 'timeout', detail };
  }

  const httpStatus =
    (axios.isAxiosError(error) ? error.response?.status ?? null : null) ??
    extractHttpStatusFromSanitizedError(sanitized);

  if (context === 'group_members') {
    if (httpStatus === 404) {
      return { reasons: ['group_not_found'], primaryReason: 'group_not_found', detail };
    }
    if (pagesRead > 0) {
      return {
        reasons: ['missing_page', 'group_read_failed'],
        primaryReason: 'missing_page',
        detail,
      };
    }
    return { reasons: ['group_read_failed'], primaryReason: 'group_read_failed', detail };
  }

  if (httpStatus === 401 || httpStatus === 403) {
    const reasons: EntraSnapshotIncompleteReason[] =
      pagesRead > 0 ? ['credential_error', 'missing_page'] : ['credential_error'];
    return { reasons, primaryReason: 'credential_error', detail };
  }

  if (pagesRead > 0) {
    return {
      reasons: ['missing_page', 'page_fetch_failed'],
      primaryReason: 'missing_page',
      detail,
    };
  }

  return { reasons: ['page_fetch_failed'], primaryReason: 'page_fetch_failed', detail };
}

// Smoke-only: when enabled, swap the GDAP-backed managedTenants/* endpoints for
// /organization and /users so the partner's own tenant acts as a single managed
// tenant for end-to-end testing without a CSP/GDAP relationship. Never enable in production.
const IS_SELF_TENANT_SMOKE =
  (process.env.ENTRA_DIRECT_SMOKE_SELF_TENANT_MODE || '').toLowerCase() === 'true';

// Smoke-only: partition the self-tenant /users response into N synthetic managed
// tenants so Flow 2 (cross-client bleed) can be exercised without real CSP/GDAP.
// Format: comma-separated `id|domain|displayName` entries. Users are distributed
// across buckets by index-mod-N, so each client sees a disjoint subset.
interface SyntheticSmokeTenant {
  id: string;
  domain: string;
  displayName: string;
}

function parseSyntheticSmokeTenants(raw: string | undefined): SyntheticSmokeTenant[] {
  if (!raw) return [];
  const specs: SyntheticSmokeTenant[] = [];
  for (const entry of raw.split(',')) {
    const parts = entry.split('|').map((part) => part.trim());
    if (parts.length < 3) continue;
    const [id, domain, displayName] = parts;
    if (id && domain && displayName) {
      specs.push({ id, domain, displayName });
    }
  }
  return specs;
}

const SYNTHETIC_SMOKE_TENANTS: SyntheticSmokeTenant[] = IS_SELF_TENANT_SMOKE
  ? parseSyntheticSmokeTenants(process.env.ENTRA_DIRECT_SMOKE_SYNTHETIC_TENANTS)
  : [];

// Smoke-only: force accountEnabled=false for listed email/UPN values so Flow 5
// (offboard → deactivate) can be exercised without disabling real Entra users.
// Format: comma-separated email/UPN list.
const SMOKE_DISABLED_USER_EMAILS: Set<string> = IS_SELF_TENANT_SMOKE
  ? new Set(
      (process.env.ENTRA_DIRECT_SMOKE_DISABLED_USER_EMAILS || '')
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    )
  : new Set();

function matchesSmokeDisabledUser(user: EntraManagedUserRecord): boolean {
  if (SMOKE_DISABLED_USER_EMAILS.size === 0) return false;
  const candidates = [user.email, user.userPrincipalName]
    .map((value) => (value || '').trim().toLowerCase())
    .filter(Boolean);
  return candidates.some((candidate) => SMOKE_DISABLED_USER_EMAILS.has(candidate));
}

// Smoke-only: inject extra fake users into the /users response, pinned to a
// specific synthetic tenant bucket so Flow 7 (ambiguous match) can be
// exercised without adding real users to Entra. Format:
// comma-separated `objectId|upn|displayName|bucketIndex` entries.
interface SmokeExtraUser {
  objectId: string;
  upn: string;
  displayName: string;
  bucketIndex: number;
}

function parseSmokeExtraUsers(raw: string | undefined): SmokeExtraUser[] {
  if (!raw) return [];
  const users: SmokeExtraUser[] = [];
  for (const entry of raw.split(',')) {
    const parts = entry.split('|').map((part) => part.trim());
    if (parts.length < 4) continue;
    const [objectId, upn, displayName, bucketIndexRaw] = parts;
    const bucketIndex = Number.parseInt(bucketIndexRaw, 10);
    if (!objectId || !upn || !displayName || !Number.isFinite(bucketIndex)) continue;
    users.push({ objectId, upn, displayName, bucketIndex });
  }
  return users;
}

const SMOKE_EXTRA_USERS: SmokeExtraUser[] = IS_SELF_TENANT_SMOKE
  ? parseSmokeExtraUsers(process.env.ENTRA_DIRECT_SMOKE_EXTRA_USERS)
  : [];

function toObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Classify known Graph failures without returning provider response bodies.
 * Preview passes unexpected exceptions to the route's redacted logger.
 */
function sanitizeGraphError(error: unknown): Error;
function sanitizeGraphError(error: unknown, preserveUnexpectedError: boolean): unknown;
function sanitizeGraphError(error: unknown, preserveUnexpectedError = false): unknown {
  const transport = classifyDirectTransportError(error);
  if (transport === 'timeout') {
    return new EntraOperatorError(
      'timeout',
      `Microsoft Graph did not answer within ${Math.round(GRAPH_REQUEST_TIMEOUT_MS / 1000)} seconds. Large directories are read in pages — try again in a moment.`
    );
  }
  if (transport) {
    return new EntraOperatorError(
      'unreachable',
      `Microsoft Graph could not be reached. ${directConnectivityGuidance(transport, 'Microsoft Graph')}`
    );
  }
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status === 401 || status === 403) {
      return Object.assign(new EntraOperatorError(
        'credential-rejected',
        status === 401
          ? 'Microsoft Graph rejected the access token (HTTP 401). Reconnect Microsoft Entra and retry.'
          : 'Microsoft Graph denied access (HTTP 403). Verify the app permissions and grant admin consent in the managed tenant, then retry.'
      ), { status });
    }
    if (!preserveUnexpectedError) {
      if (status) {
        const graphError = toObject(toObject(error.response?.data).error);
        const code = graphError.code === 'ServiceUnavailable' ? ', ServiceUnavailable' : '';
        return new Error(`Microsoft Graph request failed (HTTP ${status}${code}).`);
      }
      return new Error('Microsoft Graph request failed.');
    }
  }
  return preserveUnexpectedError || error instanceof Error
    ? error
    : new Error('Microsoft Graph threw a non-Error value.');
}

function getFirstString(value: unknown, fallback = ''): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return fallback;
}

function getNullableString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function getNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

function getBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return fallback;
}

function getStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const output: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      output.push(item.trim());
    }
  }
  return output;
}

function extractPrimaryDomain(raw: Record<string, unknown>): string | null {
  const explicitDomain =
    getNullableString(raw.defaultDomainName) ||
    getNullableString(raw.primaryDomain) ||
    getNullableString(raw.domainName);
  if (explicitDomain) {
    return explicitDomain;
  }

  const domains = raw.domains;
  if (Array.isArray(domains)) {
    for (const domain of domains) {
      if (typeof domain === 'string' && domain.trim().length > 0) {
        return domain.trim();
      }

      if (domain && typeof domain === 'object') {
        const value = domain as Record<string, unknown>;
        const candidate =
          getNullableString(value.defaultDomainName) ||
          getNullableString(value.domainName) ||
          getNullableString(value.name);
        if (candidate) {
          return candidate;
        }
      }
    }
  }

  return null;
}

export class DirectProviderAdapter implements EntraProviderAdapter {
  public readonly connectionType = 'direct' as const;
  public async listSharedMailboxIds(): Promise<Set<string> | null> { return null; }
  private readonly managedTenantTokenCache = new Map<
    string,
    { accessToken: string; expiresAt: number }
  >();
  private readonly managedTenantTokenRefreshes = new Map<string, Promise<string>>();

  private async getAccessToken(tenant: string): Promise<string> {
    const secretProvider = await getSecretProviderInstance();
    const accessToken = await secretProvider.getTenantSecret(
      tenant,
      ENTRA_DIRECT_SECRET_KEYS.accessToken
    );
    const expiresAtRaw = await secretProvider.getTenantSecret(
      tenant,
      ENTRA_DIRECT_SECRET_KEYS.tokenExpiresAt
    );
    const expiresAt = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN;
    const isExpired = Number.isFinite(expiresAt) && expiresAt <= Date.now() + 30_000;

    if (accessToken && !isExpired) {
      return accessToken;
    }

    const refreshed = await refreshEntraDirectToken(tenant);
    return refreshed.accessToken;
  }

  private async getManagedTenantAccessToken(
    tenant: string,
    managedTenantId: string
  ): Promise<string> {
    if (IS_SELF_TENANT_SMOKE) {
      return this.getAccessToken(tenant);
    }

    const cacheKey = `${tenant}:${managedTenantId}`;
    const cached = this.managedTenantTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 30_000) {
      return cached.accessToken;
    }

    const pendingRefresh = this.managedTenantTokenRefreshes.get(cacheKey);
    if (pendingRefresh) {
      return pendingRefresh;
    }

    const refreshPromise = refreshEntraDirectAccessTokenForTenant(tenant, managedTenantId)
      .then((refreshed) => {
        const expiresAt = Date.parse(refreshed.expiresAt);
        if (Number.isFinite(expiresAt)) {
          this.managedTenantTokenCache.set(cacheKey, {
            accessToken: refreshed.accessToken,
            expiresAt,
          });
        }
        return refreshed.accessToken;
      })
      .finally(() => {
        this.managedTenantTokenRefreshes.delete(cacheKey);
      });

    this.managedTenantTokenRefreshes.set(cacheKey, refreshPromise);
    const accessToken = await refreshPromise;
    return accessToken;
  }

  /**
   * One Graph call against a managed (customer) tenant, authenticated with a
   * token minted for that tenant's authority. A 401 invalidates the cached
   * token and retries once with a fresh one.
   */
  private async managedTenantGraphRequest(
    tenant: string,
    managedTenantId: string,
    request: (accessToken: string) => Promise<AxiosResponse>,
    preserveUnexpectedError = false
  ): Promise<Record<string, unknown>> {
    const accessToken = await this.getManagedTenantAccessToken(tenant, managedTenantId);

    try {
      const response = await request(accessToken);
      return toObject(response.data);
    } catch (error) {
      const status = (error as AxiosError | null)?.response?.status;
      if (status === 401) {
        this.managedTenantTokenCache.delete(`${tenant}:${managedTenantId}`);
        const refreshedToken = await this.getManagedTenantAccessToken(tenant, managedTenantId);
        try {
          const retry = await request(refreshedToken);
          return toObject(retry.data);
        } catch (retryError) {
          throw sanitizeGraphError(retryError, preserveUnexpectedError);
        }
      }
      throw sanitizeGraphError(error, preserveUnexpectedError);
    }
  }

  private async graphGet(
    tenant: string,
    url: string
  ): Promise<Record<string, unknown>> {
    const request = async (accessToken: string) =>
      axios.get(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: GRAPH_REQUEST_TIMEOUT_MS,
      });

    let accessToken = await this.getAccessToken(tenant);

    try {
      const response = await request(accessToken);
      return toObject(response.data);
    } catch (error) {
      const status = (error as AxiosError | null)?.response?.status;
      if (status === 401) {
        const refreshed = await refreshEntraDirectToken(tenant);
        accessToken = refreshed.accessToken;
        try {
          const retry = await request(accessToken);
          return toObject(retry.data);
        } catch (retryError) {
          throw sanitizeGraphError(retryError);
        }
      }
      throw sanitizeGraphError(error);
    }
  }

  public async listManagedTenants(
    input: EntraListManagedTenantsInput
  ): Promise<EntraManagedTenantRecord[]> {
    if (IS_SELF_TENANT_SMOKE) {
      return this.listSelfTenantAsManaged(input);
    }

    const tenants: EntraManagedTenantRecord[] = [];
    const seenTenantIds = new Set<string>();
    let nextUrl = `${graphBetaBaseUrl()}/tenantRelationships/managedTenants/tenants?$top=999`;

    while (nextUrl) {
      const payload = await this.graphGet(input.tenant, nextUrl);
      const rows = Array.isArray(payload.value) ? payload.value : [];

      for (const row of rows) {
        const raw = toObject(row);
        const entraTenantId =
          getFirstString(raw.tenantId) || getFirstString(raw.id);
        if (!entraTenantId || seenTenantIds.has(entraTenantId)) {
          continue;
        }

        seenTenantIds.add(entraTenantId);

        tenants.push({
          entraTenantId,
          displayName: getNullableString(raw.displayName),
          primaryDomain: extractPrimaryDomain(raw),
          sourceUserCount: getNumber(raw.userCount),
          raw,
        });
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      nextUrl = candidateNextLink || '';
    }

    return tenants;
  }

  private mapUserRows(
    rows: unknown[],
    managedTenantId: string,
    seenObjectIds: Set<string>
  ): EntraManagedUserRecord[] {
    const users: EntraManagedUserRecord[] = [];
    for (const row of rows) {
      const raw = toObject(row);
      const entraObjectId = getFirstString(raw.id);
      if (!entraObjectId || seenObjectIds.has(entraObjectId)) {
        continue;
      }

      seenObjectIds.add(entraObjectId);

      const userPrincipalName = getNullableString(raw.userPrincipalName);
      const email = getNullableString(raw.mail) || userPrincipalName;
      const entraTenantId = getNullableString(raw.tenantId) || managedTenantId;

      users.push(normalizeEntraSyncUser({
        entraTenantId,
        entraObjectId,
        userPrincipalName,
        email,
        displayName: getNullableString(raw.displayName),
        givenName: getNullableString(raw.givenName),
        surname: getNullableString(raw.surname),
        accountEnabled: getBoolean(raw.accountEnabled, true),
        userType: raw.userType === 'Member' || raw.userType === 'Guest' ? raw.userType : null,
        assignedLicenseCount: Array.isArray(raw.assignedLicenses) ? raw.assignedLicenses.length : null,
        jobTitle: getNullableString(raw.jobTitle),
        mobilePhone: getNullableString(raw.mobilePhone),
        businessPhones: getStringArray(raw.businessPhones),
        raw,
      }));
    }
    return users;
  }

  private async collectUsers(
    managedTenantId: string,
    fetchPage: (pageUrl: string) => Promise<Record<string, unknown>>,
    maxPages?: number
  ): Promise<{ users: EntraManagedUserRecord[]; pages: number; truncated: boolean }> {
    const users: EntraManagedUserRecord[] = [];
    const seenObjectIds = new Set<string>();
    const select = GRAPH_USER_SELECT;

    // The Lighthouse managedTenants API has no user directory (real Graph
    // answers 400 for /tenantRelationships/managedTenants/users). A managed
    // tenant's users are read from that tenant's own directory, with a token
    // minted against its authority — the same GDAP pattern
    // listSecurityGroupsForTenant already uses.
    let nextUrl: string | null = `${graphBaseUrl()}/users?$select=${select}&$top=999`;
    let pages = 0;
    let truncated = false;

    while (nextUrl) {
      if (typeof maxPages === 'number' && pages >= maxPages) {
        truncated = true;
        break;
      }

      const pageUrl = nextUrl;
      const payload = await fetchPage(pageUrl);
      const rows = Array.isArray(payload.value) ? payload.value : [];
      users.push(...this.mapUserRows(rows, managedTenantId, seenObjectIds));

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      nextUrl = candidateNextLink || null;
      pages += 1;
    }

    return { users, pages, truncated };
  }

  /**
   * Diagnostics seam: read exactly one page of a managed tenant's directory
   * with a caller-supplied token, returning the next page URL so an expensive
   * preview can resume across requests without serializing the token.
   */
  public async listUsersPageWithToken(input: {
    tenant: string;
    managedTenantId: string;
    accessToken: string;
    url?: string;
    signal?: AbortSignal;
  }): Promise<{ users: EntraManagedUserRecord[]; nextLink: string | null }> {
    const select = GRAPH_USER_SELECT;
    const pageUrl = input.url || `${graphBaseUrl()}/users?$select=${select}&$top=999`;
    const expected = new URL(`${graphBaseUrl()}/users`);
    const requested = new URL(pageUrl);
    if (requested.origin !== expected.origin || requested.pathname !== expected.pathname) {
      throw new Error('Graph returned an unexpected users paging URL. Restart diagnostics or contact support.');
    }

    const response = await axios.get(pageUrl, {
      headers: { Authorization: `Bearer ${input.accessToken}` },
      timeout: GRAPH_REQUEST_TIMEOUT_MS,
      signal: input.signal,
      maxRedirects: 0,
    });
    const payload = toObject(response.data);
    const rows = Array.isArray(payload.value) ? payload.value : [];
    const users = this.mapUserRows(rows, input.managedTenantId, new Set<string>());
    return {
      users,
      nextLink: getNullableString(payload['@odata.nextLink']) || null,
    };
  }

  public async listUsersForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<EntraManagedUserRecord[]> {
    if (IS_SELF_TENANT_SMOKE) {
      return this.listSelfTenantUsers(input);
    }

    const { users } = await this.collectUsers(
      input.managedTenantId,
      (pageUrl) =>
        this.managedTenantGraphRequest(
          input.tenant,
          input.managedTenantId,
          (accessToken) =>
            axios.get(pageUrl, {
              headers: { Authorization: `Bearer ${accessToken}` },
              timeout: GRAPH_REQUEST_TIMEOUT_MS,
            })
        )
    );

    return users;
  }

  /**
   * Diagnostics seam: read a managed tenant's directory with a token the caller
   * already minted, optionally bounded to a page budget. Reuses the same
   * normalization and paging as listUsersForTenant without minting a second
   * token. `truncated` is reported honestly rather than silently dropping pages.
   */
  public async listUsersForTenantWithToken(input: {
    tenant: string;
    managedTenantId: string;
    accessToken: string;
    maxPages?: number;
  }): Promise<{ users: EntraManagedUserRecord[]; pages: number; truncated: boolean }> {
    if (IS_SELF_TENANT_SMOKE) {
      const users = await this.listSelfTenantUsers(input);
      return { users, pages: 1, truncated: false };
    }

    return this.collectUsers(
      input.managedTenantId,
      (pageUrl) =>
        axios
          .get(pageUrl, {
            headers: { Authorization: `Bearer ${input.accessToken}` },
            timeout: GRAPH_REQUEST_TIMEOUT_MS,
          })
          .then((response) => toObject(response.data)),
      input.maxPages
    );
  }

  private async listSelfTenantAsManaged(
    input: EntraListManagedTenantsInput
  ): Promise<EntraManagedTenantRecord[]> {
    if (SYNTHETIC_SMOKE_TENANTS.length > 0) {
      return SYNTHETIC_SMOKE_TENANTS.map((spec) => ({
        entraTenantId: spec.id,
        displayName: spec.displayName,
        primaryDomain: spec.domain,
        sourceUserCount: 0,
        raw: { __smokeSynthetic: true, id: spec.id, domain: spec.domain },
      }));
    }

    const payload = await this.graphGet(input.tenant, `${graphBaseUrl()}/organization`);
    const rows = Array.isArray(payload.value) ? payload.value : [];
    const tenants: EntraManagedTenantRecord[] = [];

    for (const row of rows) {
      const raw = toObject(row);
      const entraTenantId = getFirstString(raw.id);
      if (!entraTenantId) continue;

      const verifiedDomains = Array.isArray(raw.verifiedDomains) ? raw.verifiedDomains : [];
      let primaryDomain: string | null = null;
      let initialDomain: string | null = null;
      for (const domain of verifiedDomains) {
        const d = toObject(domain);
        const name = getNullableString(d.name);
        if (!name) continue;
        if (getBoolean(d.isDefault)) {
          primaryDomain = name;
        } else if (!initialDomain && getBoolean(d.isInitial)) {
          initialDomain = name;
        }
      }

      tenants.push({
        entraTenantId,
        displayName: getNullableString(raw.displayName),
        primaryDomain: primaryDomain || initialDomain,
        sourceUserCount: 0,
        raw,
      });
    }

    return tenants;
  }

  private async listSelfTenantUsers(
    input: EntraListUsersForTenantInput
  ): Promise<EntraManagedUserRecord[]> {
    const allUsers = await this.fetchSelfTenantUsersRaw(input.tenant, input.managedTenantId);
    const withSmokeDisables = allUsers.map((user) =>
      matchesSmokeDisabledUser(user) ? { ...user, accountEnabled: false } : user,
    );

    if (SYNTHETIC_SMOKE_TENANTS.length > 0) {
      const bucketIndex = SYNTHETIC_SMOKE_TENANTS.findIndex((t) => t.id === input.managedTenantId);
      if (bucketIndex < 0) {
        return [];
      }
      const stride = SYNTHETIC_SMOKE_TENANTS.length;
      // Stable ordering so partitions are deterministic across calls.
      const sorted = [...withSmokeDisables].sort((a, b) => a.entraObjectId.localeCompare(b.entraObjectId));
      const bucketed = sorted
        .filter((_, index) => index % stride === bucketIndex)
        .map((user) => ({ ...user, entraTenantId: SYNTHETIC_SMOKE_TENANTS[bucketIndex].id }));

      const extras = SMOKE_EXTRA_USERS.filter((u) => u.bucketIndex === bucketIndex).map((u) =>
        normalizeEntraSyncUser({
          entraTenantId: SYNTHETIC_SMOKE_TENANTS[bucketIndex].id,
          entraObjectId: u.objectId,
          userPrincipalName: u.upn,
          email: u.upn,
          displayName: u.displayName,
          givenName: null,
          surname: null,
          accountEnabled: true,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          raw: { __smokeExtra: true },
        }),
      );

      return [...bucketed, ...extras];
    }

    return withSmokeDisables;
  }

  private async fetchSelfTenantUsersRaw(
    tenant: string,
    defaultEntraTenantId: string
  ): Promise<EntraManagedUserRecord[]> {
    const users: EntraManagedUserRecord[] = [];
    const seenObjectIds = new Set<string>();
    const select = GRAPH_USER_SELECT;

    let nextUrl = `${graphBaseUrl()}/users?$select=${select}&$top=999`;

    while (nextUrl) {
      const payload = await this.graphGet(tenant, nextUrl);
      const rows = Array.isArray(payload.value) ? payload.value : [];

      for (const row of rows) {
        const raw = toObject(row);
        const entraObjectId = getFirstString(raw.id);
        if (!entraObjectId || seenObjectIds.has(entraObjectId)) continue;
        seenObjectIds.add(entraObjectId);

        const userPrincipalName = getNullableString(raw.userPrincipalName);
        const email = getNullableString(raw.mail) || userPrincipalName;

        users.push(normalizeEntraSyncUser({
          entraTenantId: defaultEntraTenantId,
          entraObjectId,
          userPrincipalName,
          email,
          displayName: getNullableString(raw.displayName),
          givenName: getNullableString(raw.givenName),
          surname: getNullableString(raw.surname),
          accountEnabled: getBoolean(raw.accountEnabled, true),
          userType: raw.userType === 'Member' || raw.userType === 'Guest' ? raw.userType : null,
          assignedLicenseCount: Array.isArray(raw.assignedLicenses) ? raw.assignedLicenses.length : null,
          jobTitle: getNullableString(raw.jobTitle),
          mobilePhone: getNullableString(raw.mobilePhone),
          businessPhones: getStringArray(raw.businessPhones),
          raw,
        }));
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      nextUrl = candidateNextLink || '';
    }

    return users;
  }

  public async listSecurityGroupsForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<Array<{ id: string; displayName: string | null }>> {
    const groups: Array<{ id: string; displayName: string | null }> = [];
    const seen = new Set<string>();
    let nextUrl = `${graphBaseUrl()}/groups?$select=id,displayName,securityEnabled&$top=200`;

    while (nextUrl) {
      const pageUrl = nextUrl;
      const payload = await this.managedTenantGraphRequest(
        input.tenant,
        input.managedTenantId,
        (accessToken) =>
          axios.get(pageUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: GRAPH_REQUEST_TIMEOUT_MS,
          })
      );
      const rows = Array.isArray(payload.value) ? payload.value : [];
      for (const row of rows) {
        const raw = toObject(row);
        const id = getNullableString(raw.id);
        if (!id || seen.has(id)) continue;
        const securityEnabled = getBoolean(raw.securityEnabled, true);
        if (!securityEnabled) continue;
        seen.add(id);
        groups.push({
          id,
          displayName: getNullableString(raw.displayName),
        });
      }
      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      nextUrl = candidateNextLink || '';
    }

    return groups;
  }

  public async listDirectoryGroupsForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<EntraDirectoryGroupMetadata[]> {
    const groups: EntraDirectoryGroupMetadata[] = [];
    const seen = new Set<string>();
    const visitedUrls = new Set<string>();
    const baseUrl = graphBaseUrl();
    let nextUrl: string | null =
      `${baseUrl}/groups?$select=id,displayName,securityEnabled,groupTypes&$top=200`;

    while (nextUrl) {
      visitedUrls.add(nextUrl);
      const pageUrl = nextUrl;
      const payload = await this.managedTenantGraphRequest(
        input.tenant,
        input.managedTenantId,
        (accessToken) =>
          axios.get(pageUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: GRAPH_REQUEST_TIMEOUT_MS,
          })
      );
      const rows = Array.isArray(payload.value) ? payload.value : [];
      for (const row of rows) {
        const raw = toObject(row);
        const id = getNullableString(raw.id);
        const normalizedId = normalizeSnapshotId(id);
        if (!id || !normalizedId || seen.has(normalizedId)) continue;

        const groupTypes = getStringArray(raw.groupTypes);
        const securityEnabled = getBoolean(raw.securityEnabled, false);
        const kind = classifyDirectoryGroup(securityEnabled, groupTypes);
        if (!kind) continue;

        seen.add(normalizedId);
        groups.push({
          id,
          displayName: getNullableString(raw.displayName),
          securityEnabled,
          groupTypes,
          kind,
        });
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      if (!candidateNextLink) {
        nextUrl = null;
        continue;
      }
      if (!isSameOriginGraphUrl(candidateNextLink, baseUrl)) {
        throw new Error('Microsoft Graph returned an unexpected groups @odata.nextLink origin.');
      }
      if (visitedUrls.has(candidateNextLink)) {
        throw new Error('Microsoft Graph returned a looping groups @odata.nextLink.');
      }
      nextUrl = candidateNextLink;
    }

    return groups;
  }

  public async isUserInSecurityGroup(input: {
    tenant: string;
    managedTenantId: string;
    userEntraObjectId: string;
    groupId: string;
    membershipMode: 'direct' | 'transitive';
  }): Promise<boolean> {
    if (input.membershipMode === 'direct') {
      return (await this.listSecurityGroupMemberIds({ ...input, membershipMode: 'direct' })).has(input.userEntraObjectId);
    }
    const encodedUser = encodeURIComponent(input.userEntraObjectId);
    const endpoint = `${graphBaseUrl()}/users/${encodedUser}/checkMemberGroups`;
    const payload = await this.managedTenantGraphRequest(
      input.tenant,
      input.managedTenantId,
      (accessToken) =>
        axios.post(
          endpoint,
          { groupIds: [input.groupId] },
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: GRAPH_REQUEST_TIMEOUT_MS,
          }
        )
    );
    const values = Array.isArray(payload.value) ? payload.value : [];
    return values.some((value) => getNullableString(value) === input.groupId);
  }

  public async listSecurityGroupMemberIds(input: { tenant: string; managedTenantId: string; groupId: string; membershipMode: 'direct' | 'transitive' }): Promise<Set<string>> {
    const ids = new Set<string>();
    const groupId = encodeURIComponent(input.groupId);
    let nextUrl = `${graphBaseUrl()}/groups/${groupId}/${input.membershipMode === 'direct' ? 'members' : 'transitiveMembers'}/microsoft.graph.user?$select=id&$top=999`;
    while (nextUrl) {
      const pageUrl = nextUrl;
      const payload = await this.managedTenantGraphRequest(input.tenant, input.managedTenantId, (accessToken) =>
        axios.get(pageUrl, { headers: { Authorization: `Bearer ${accessToken}` }, timeout: GRAPH_REQUEST_TIMEOUT_MS }));
      for (const row of Array.isArray(payload.value) ? payload.value : []) {
        const id = getNullableString(toObject(row).id);
        if (id) ids.add(id);
      }
      nextUrl = getNullableString(payload['@odata.nextLink']) || '';
    }
    return ids;
  }

  private async fetchSnapshotGraphPage(
    tenant: string,
    managedTenantId: string,
    pageUrl: string,
    signal?: AbortSignal,
    preserveUnexpectedError = false
  ): Promise<Record<string, unknown>> {
    if (IS_SELF_TENANT_SMOKE) {
      const request = async (accessToken: string) =>
        axios.get(pageUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
          timeout: GRAPH_REQUEST_TIMEOUT_MS,
          signal,
        });
      let accessToken = await this.getAccessToken(tenant);
      try {
        const response = await request(accessToken);
        return toObject(response.data);
      } catch (error) {
        const status = (error as AxiosError | null)?.response?.status;
        if (status === 401) {
          const refreshed = await refreshEntraDirectToken(tenant);
          accessToken = refreshed.accessToken;
          try {
            const retry = await request(accessToken);
            return toObject(retry.data);
          } catch (retryError) {
            throw sanitizeGraphError(retryError, preserveUnexpectedError);
          }
        }
        throw sanitizeGraphError(error, preserveUnexpectedError);
      }
    }

    return this.managedTenantGraphRequest(tenant, managedTenantId, (accessToken) =>
      axios.get(pageUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: GRAPH_REQUEST_TIMEOUT_MS,
        signal,
      }),
      preserveUnexpectedError
    );
  }

  private mapFullSnapshotUserRow(
    raw: Record<string, unknown>,
    defaultEntraTenantId: string
  ): EntraDirectorySnapshotUser | null {
    const entraObjectId = getFirstString(raw.id);
    if (!entraObjectId) {
      return null;
    }

    const userPrincipalName = getNullableString(raw.userPrincipalName);
    const email = getNullableString(raw.mail);
    const entraTenantId = getNullableString(raw.tenantId) || defaultEntraTenantId;
    const assignedLicenseSkuIds = extractAssignedLicenseSkuIds(raw.assignedLicenses);
    const assignedLicenseCount = Array.isArray(raw.assignedLicenses)
      ? raw.assignedLicenses.length
      : null;

    const normalized = normalizeEntraSyncUser({
      entraTenantId,
      entraObjectId,
      userPrincipalName,
      email,
      displayName: getNullableString(raw.displayName),
      givenName: getNullableString(raw.givenName),
      surname: getNullableString(raw.surname),
      accountEnabled: getBoolean(raw.accountEnabled, true),
      userType: raw.userType === 'Member' || raw.userType === 'Guest' ? raw.userType : null,
      assignedLicenseCount,
      jobTitle: getNullableString(raw.jobTitle),
      mobilePhone: getNullableString(raw.mobilePhone),
      businessPhones: getStringArray(raw.businessPhones),
      raw,
    });

    return {
      ...normalized,
      department: getNullableString(raw.department),
      companyName: getNullableString(raw.companyName),
      assignedLicenseSkuIds,
      directoryStatus: 'active',
      completeness: { status: 'complete' },
    };
  }

  private mergeDeltaSnapshotUserRow(
    raw: Record<string, unknown>,
    defaultEntraTenantId: string,
    priorUser: EntraDirectorySnapshotUser | undefined,
    isIncrementalDelta: boolean
  ): EntraDirectorySnapshotUser | null {
    const entraObjectId = getFirstString(raw.id);
    if (!entraObjectId) {
      return null;
    }

    // Graph delta marks authoritatively deleted objects with `@removed`.
    if (hasOwn(raw, '@removed') && raw['@removed'] != null) {
      const base = normalizeEntraSyncUser({
        entraTenantId:
          getNullableString(raw.tenantId) ||
          priorUser?.entraTenantId ||
          defaultEntraTenantId,
        entraObjectId,
        userPrincipalName:
          getNullableString(raw.userPrincipalName) ?? priorUser?.userPrincipalName ?? null,
        email: getNullableString(raw.mail) ?? priorUser?.email ?? null,
        displayName: getNullableString(raw.displayName) ?? priorUser?.displayName ?? null,
        givenName: getNullableString(raw.givenName) ?? priorUser?.givenName ?? null,
        surname: getNullableString(raw.surname) ?? priorUser?.surname ?? null,
        accountEnabled: false,
        userType: priorUser?.userType ?? null,
        assignedLicenseCount: priorUser?.assignedLicenseCount ?? null,
        mailboxKind: priorUser?.mailboxKind ?? null,
        jobTitle: priorUser?.jobTitle ?? null,
        mobilePhone: priorUser?.mobilePhone ?? null,
        businessPhones: priorUser ? [...priorUser.businessPhones] : [],
        raw,
      });

      return {
        ...base,
        department: priorUser?.department ?? null,
        companyName: priorUser?.companyName ?? null,
        assignedLicenseSkuIds: priorUser?.assignedLicenseSkuIds ?? null,
        directoryStatus: 'deleted',
        completeness: { status: 'complete' },
      };
    }

    const usablePrior =
      priorUser &&
      priorUser.completeness.status === 'complete' &&
      priorUser.directoryStatus !== 'deleted'
        ? priorUser
        : undefined;

    if (usablePrior) {
      const hasAssignedLicenses = hasOwn(raw, 'assignedLicenses');
      const assignedLicenseSkuIds = hasAssignedLicenses
        ? extractAssignedLicenseSkuIds(raw.assignedLicenses)
        : usablePrior.assignedLicenseSkuIds;
      const assignedLicenseCount = hasAssignedLicenses
        ? Array.isArray(raw.assignedLicenses)
          ? raw.assignedLicenses.length
          : null
        : usablePrior.assignedLicenseCount ?? null;

      const base = normalizeEntraSyncUser({
        entraTenantId:
          getNullableString(raw.tenantId) || usablePrior.entraTenantId || defaultEntraTenantId,
        entraObjectId,
        userPrincipalName: hasOwn(raw, 'userPrincipalName')
          ? getNullableString(raw.userPrincipalName)
          : usablePrior.userPrincipalName,
        email: hasOwn(raw, 'mail') ? getNullableString(raw.mail) : usablePrior.email,
        displayName: hasOwn(raw, 'displayName')
          ? getNullableString(raw.displayName)
          : usablePrior.displayName,
        givenName: hasOwn(raw, 'givenName')
          ? getNullableString(raw.givenName)
          : usablePrior.givenName,
        surname: hasOwn(raw, 'surname') ? getNullableString(raw.surname) : usablePrior.surname,
        accountEnabled: hasOwn(raw, 'accountEnabled')
          ? getBoolean(raw.accountEnabled, usablePrior.accountEnabled)
          : usablePrior.accountEnabled,
        userType: hasOwn(raw, 'userType')
          ? raw.userType === 'Member' || raw.userType === 'Guest'
            ? raw.userType
            : null
          : usablePrior.userType ?? null,
        assignedLicenseCount,
        mailboxKind: usablePrior.mailboxKind ?? null,
        jobTitle: hasOwn(raw, 'jobTitle') ? getNullableString(raw.jobTitle) : usablePrior.jobTitle,
        mobilePhone: hasOwn(raw, 'mobilePhone')
          ? getNullableString(raw.mobilePhone)
          : usablePrior.mobilePhone,
        businessPhones: hasOwn(raw, 'businessPhones')
          ? getStringArray(raw.businessPhones)
          : [...usablePrior.businessPhones],
        raw,
      });

      return {
        ...base,
        department: hasOwn(raw, 'department')
          ? getNullableString(raw.department)
          : usablePrior.department,
        companyName: hasOwn(raw, 'companyName')
          ? getNullableString(raw.companyName)
          : usablePrior.companyName,
        assignedLicenseSkuIds,
        directoryStatus: 'active',
        completeness: { status: 'complete' },
      };
    }

    const mapped = this.mapFullSnapshotUserRow(raw, defaultEntraTenantId);
    if (!mapped) {
      return null;
    }

    if (!isIncrementalDelta) {
      return mapped;
    }

    const unavailableFields: EntraSnapshotUserAttributeField[] = [];
    if (!hasOwn(raw, 'accountEnabled')) unavailableFields.push('accountEnabled');
    if (!hasOwn(raw, 'userPrincipalName')) unavailableFields.push('userPrincipalName');
    if (!hasOwn(raw, 'mail')) unavailableFields.push('email');
    if (!hasOwn(raw, 'department')) unavailableFields.push('department');
    if (!hasOwn(raw, 'companyName')) unavailableFields.push('companyName');
    if (!hasOwn(raw, 'assignedLicenses')) unavailableFields.push('assignedLicenses');
    if (!hasOwn(raw, 'userType')) unavailableFields.push('userType');

    if (unavailableFields.length === 0) {
      return mapped;
    }

    return {
      ...mapped,
      completeness: {
        status: 'incomplete',
        reasons: ['incomplete_delta', 'missing_prior_facts'],
        freshReadRequired: true,
        unavailableFields,
        detail:
          'Incremental delta entry omitted attributes and no complete prior user record was available to merge.',
      },
    };
  }

  private async collectSnapshotUsersFull(
    input: EntraCollectDirectorySnapshotInput,
    entraTenantId: string
  ): Promise<EntraDirectorySnapshotUsers> {
    const baseUrl = graphBaseUrl();
    const initialUrl = `${baseUrl}/users?$select=${GRAPH_SNAPSHOT_USER_SELECT}&$top=999`;
    const maxPages =
      typeof input.maxUserPages === 'number' && input.maxUserPages > 0
        ? input.maxUserPages
        : DEFAULT_SNAPSHOT_MAX_PAGES;

    const users: EntraDirectorySnapshotUser[] = [];
    const seenObjectIds = new Set<string>();
    const visitedUrls = new Set<string>();
    const reasons: EntraSnapshotIncompleteReason[] = [];
    let detail: string | undefined;
    let nextUrl: string | null = initialUrl;
    let pages = 0;

    while (nextUrl) {
      if (pages >= maxPages) {
        reasons.push('truncated', 'missing_page');
        detail = `Directory user read hit the page budget (${maxPages} pages) before exhausting @odata.nextLink.`;
        break;
      }

      visitedUrls.add(nextUrl);
      const pageUrl = nextUrl;

      let payload: Record<string, unknown>;
      try {
        payload = await this.fetchSnapshotGraphPage(
          input.tenant,
          entraTenantId,
          pageUrl,
          input.signal,
          input.throwOnUserReadFailure
        );
      } catch (error) {
        if (input.throwOnUserReadFailure) throw error;
        const classified = classifyDirectSnapshotError(error, 'users', pages);
        reasons.push(...classified.reasons);
        detail = classified.detail;
        break;
      }

      if (!Array.isArray(payload.value)) {
        reasons.push('invalid_payload');
        if (pages > 0) {
          reasons.push('missing_page');
        }
        detail = 'Microsoft Graph returned a users page without a valid value array.';
        break;
      }

      pages += 1;

      for (const row of payload.value) {
        const mapped = this.mapFullSnapshotUserRow(toObject(row), entraTenantId);
        if (!mapped) continue;
        const key = normalizeSnapshotId(mapped.entraObjectId);
        if (!key || seenObjectIds.has(key)) continue;
        seenObjectIds.add(key);
        users.push(mapped);
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      if (!candidateNextLink) {
        nextUrl = null;
        continue;
      }

      if (!isSameOriginGraphUrl(candidateNextLink, baseUrl)) {
        reasons.push('unexpected_next_link', 'missing_page');
        detail = 'Microsoft Graph returned an unexpected users @odata.nextLink origin.';
        break;
      }

      if (visitedUrls.has(candidateNextLink)) {
        reasons.push('next_link_loop', 'missing_page');
        detail = 'Microsoft Graph returned a looping users @odata.nextLink.';
        break;
      }

      nextUrl = candidateNextLink;
    }

    let finalUsers: EntraDirectorySnapshotUser[] = users;
    if (IS_SELF_TENANT_SMOKE) {
      const withSmokeDisables = users.map((user) =>
        matchesSmokeDisabledUser(user) ? { ...user, accountEnabled: false } : user
      );

      if (SYNTHETIC_SMOKE_TENANTS.length > 0) {
        const bucketIndex = SYNTHETIC_SMOKE_TENANTS.findIndex(
          (t) => t.id === entraTenantId || t.id === input.managedTenantId
        );
        if (bucketIndex < 0) {
          finalUsers = [];
        } else {
          const stride = SYNTHETIC_SMOKE_TENANTS.length;
          const sorted = [...withSmokeDisables].sort((a, b) =>
            a.entraObjectId.localeCompare(b.entraObjectId)
          );
          const bucketed = sorted
            .filter((_, index) => index % stride === bucketIndex)
            .map((user) => ({
              ...user,
              entraTenantId: SYNTHETIC_SMOKE_TENANTS[bucketIndex].id,
            }));

          const extras: EntraDirectorySnapshotUser[] = SMOKE_EXTRA_USERS.filter(
            (u) => u.bucketIndex === bucketIndex
          ).map((u) => ({
            ...normalizeEntraSyncUser({
              entraTenantId: SYNTHETIC_SMOKE_TENANTS[bucketIndex].id,
              entraObjectId: u.objectId,
              userPrincipalName: u.upn,
              email: u.upn,
              displayName: u.displayName,
              givenName: null,
              surname: null,
              accountEnabled: true,
              jobTitle: null,
              mobilePhone: null,
              businessPhones: [],
              raw: { __smokeExtra: true },
            }),
            department: null,
            companyName: null,
            assignedLicenseSkuIds: null,
            directoryStatus: 'active',
            completeness: { status: 'complete' },
          }));

          finalUsers = [...bucketed, ...extras];
        }
      } else {
        finalUsers = withSmokeDisables;
      }
    }

    const dedupedReasons = dedupeReasons(reasons);
    return {
      status: dedupedReasons.length === 0 ? 'complete' : 'incomplete',
      pages,
      items: finalUsers,
      reasons: dedupedReasons,
      ...(detail ? { detail } : {}),
    };
  }

  private async collectSnapshotUsersDelta(
    input: EntraCollectDirectorySnapshotInput,
    entraTenantId: string
  ): Promise<{
    readonly users: EntraDirectorySnapshotUsers;
    readonly deltaLink: string | null;
    readonly changedActiveObjectIds: readonly string[];
  }> {
    const baseUrl = graphBaseUrl();
    const suppliedDeltaLink = getNullableString(input.deltaLink);
    const isIncrementalDelta = Boolean(suppliedDeltaLink);
    const maxPages =
      typeof input.maxUserPages === 'number' && input.maxUserPages > 0
        ? input.maxUserPages
        : DEFAULT_SNAPSHOT_MAX_PAGES;

    const reasons: EntraSnapshotIncompleteReason[] = [];
    let detail: string | undefined;

    if (IS_SELF_TENANT_SMOKE && SYNTHETIC_SMOKE_TENANTS.length > 0) {
      return {
        users: {
          status: 'incomplete',
          pages: 0,
          items: [],
          reasons: ['delta_not_supported', 'incomplete_delta'],
          detail: 'Delta reads are not supported for synthetic self-tenant smoke buckets.',
        },
        deltaLink: null,
        changedActiveObjectIds: [],
      };
    }

    if (suppliedDeltaLink && !isSameOriginGraphUrl(suppliedDeltaLink, baseUrl)) {
      return {
        users: {
          status: 'incomplete',
          pages: 0,
          items: [],
          reasons: ['incomplete_delta', 'unexpected_next_link'],
          detail: 'Supplied Graph deltaLink does not match the configured Microsoft Graph origin.',
        },
        deltaLink: null,
        changedActiveObjectIds: [],
      };
    }

    const initialUrl =
      suppliedDeltaLink ??
      `${baseUrl}/users/delta?$select=${GRAPH_SNAPSHOT_USER_SELECT}&$top=999`;

    const hasUsablePrior = isUsablePriorSnapshot(input.priorSnapshot, entraTenantId);
    const priorUsersById = indexCompletePriorUsers(input.priorSnapshot, entraTenantId);
    const mergedUsersById = new Map<string, EntraDirectorySnapshotUser>();

    if (hasUsablePrior && input.priorSnapshot) {
      for (const priorUser of input.priorSnapshot.users.items) {
        const key = normalizeSnapshotId(priorUser.entraObjectId);
        if (key) {
          mergedUsersById.set(key, priorUser);
        }
      }
    }

    const changedActiveObjectIds: string[] = [];
    const seenChangedIds = new Set<string>();
    const visitedUrls = new Set<string>();
    let nextUrl: string | null = initialUrl;
    let capturedDeltaLink: string | null = null;
    let pages = 0;

    while (nextUrl) {
      if (pages >= maxPages) {
        reasons.push('incomplete_delta', 'truncated', 'missing_page');
        detail = `Directory delta read hit the page budget (${maxPages} pages) before reaching @odata.deltaLink.`;
        break;
      }

      visitedUrls.add(nextUrl);
      const pageUrl = nextUrl;

      let payload: Record<string, unknown>;
      try {
        payload = await this.fetchSnapshotGraphPage(
          input.tenant,
          entraTenantId,
          pageUrl,
          input.signal,
          input.throwOnUserReadFailure
        );
      } catch (error) {
        if (input.throwOnUserReadFailure) throw error;
        const classified = classifyDirectSnapshotError(error, 'users', pages);
        reasons.push('incomplete_delta', ...classified.reasons);
        detail = classified.detail;
        break;
      }

      if (!Array.isArray(payload.value)) {
        reasons.push('incomplete_delta', 'invalid_payload');
        if (pages > 0) {
          reasons.push('missing_page');
        }
        detail = 'Microsoft Graph returned a users delta page without a valid value array.';
        break;
      }

      pages += 1;

      for (const row of payload.value) {
        const raw = toObject(row);
        const rawId = getFirstString(raw.id);
        const key = normalizeSnapshotId(rawId);
        if (!key) continue;

        const existing = mergedUsersById.get(key) ?? priorUsersById.get(key);
        const merged = this.mergeDeltaSnapshotUserRow(
          raw,
          entraTenantId,
          existing,
          isIncrementalDelta
        );
        if (!merged) continue;

        mergedUsersById.set(key, merged);
        if (
          merged.directoryStatus === 'active' &&
          (merged.accountEnabled || merged.mailboxKind === 'shared') &&
          !seenChangedIds.has(key)
        ) {
          seenChangedIds.add(key);
          changedActiveObjectIds.push(merged.entraObjectId);
        }
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      const candidateDeltaLink = getNullableString(payload['@odata.deltaLink']);

      if (candidateNextLink) {
        if (!isSameOriginGraphUrl(candidateNextLink, baseUrl)) {
          reasons.push('incomplete_delta', 'unexpected_next_link', 'missing_page');
          detail = 'Microsoft Graph returned an unexpected delta @odata.nextLink origin.';
          break;
        }
        if (visitedUrls.has(candidateNextLink)) {
          reasons.push('incomplete_delta', 'next_link_loop', 'missing_page');
          detail = 'Microsoft Graph returned a looping delta @odata.nextLink.';
          break;
        }
        nextUrl = candidateNextLink;
        continue;
      }

      if (candidateDeltaLink) {
        capturedDeltaLink = candidateDeltaLink;
      } else {
        reasons.push('incomplete_delta', 'missing_page');
        detail = 'Microsoft Graph delta stream terminated without an @odata.deltaLink token.';
      }
      nextUrl = null;
    }

    if (isIncrementalDelta && !hasUsablePrior) {
      reasons.push('incomplete_delta', 'missing_prior_facts');
      if (!detail) {
        detail =
          'Incremental delta read requires a complete prior snapshot for the same Entra tenant to prove unchanged identities.';
      }
    }

    const dedupedReasons = dedupeReasons(reasons);
    return {
      users: {
        status: dedupedReasons.length === 0 ? 'complete' : 'incomplete',
        pages,
        items: [...mergedUsersById.values()],
        reasons: dedupedReasons,
        ...(detail ? { detail } : {}),
      },
      deltaLink: capturedDeltaLink,
      changedActiveObjectIds,
    };
  }

  private async collectSnapshotGroupCatalog(
    input: EntraCollectDirectorySnapshotInput,
    entraTenantId: string
  ): Promise<EntraDirectoryGroupCatalogFact> {
    if (input.includeGroupCatalog === false) {
      return {
        status: 'not_requested',
        groups: [],
        pages: 0,
      };
    }

    const baseUrl = graphBaseUrl();
    const initialUrl = `${baseUrl}/groups?$select=id,displayName,securityEnabled,groupTypes&$top=200`;
    const maxPages =
      typeof input.maxGroupCatalogPages === 'number' && input.maxGroupCatalogPages > 0
        ? input.maxGroupCatalogPages
        : DEFAULT_SNAPSHOT_MAX_PAGES;

    const groups: EntraDirectoryGroupMetadata[] = [];
    const seen = new Set<string>();
    const visitedUrls = new Set<string>();
    const reasons: EntraSnapshotIncompleteReason[] = [];
    let detail: string | undefined;
    let nextUrl: string | null = initialUrl;
    let pages = 0;

    while (nextUrl) {
      if (pages >= maxPages) {
        reasons.push('truncated', 'missing_page');
        detail = `Directory group catalog read hit the page budget (${maxPages} pages).`;
        break;
      }

      visitedUrls.add(nextUrl);
      const pageUrl = nextUrl;

      let payload: Record<string, unknown>;
      try {
        payload = await this.fetchSnapshotGraphPage(
          input.tenant,
          entraTenantId,
          pageUrl,
          input.signal
        );
      } catch (error) {
        const classified = classifyDirectSnapshotError(error, 'groups', pages);
        reasons.push(...classified.reasons);
        detail = classified.detail;
        break;
      }

      if (!Array.isArray(payload.value)) {
        reasons.push('invalid_payload');
        detail = 'Microsoft Graph returned a groups page without a valid value array.';
        break;
      }

      pages += 1;

      for (const row of payload.value) {
        const raw = toObject(row);
        const id = getNullableString(raw.id);
        const normalizedId = normalizeSnapshotId(id);
        if (!id || !normalizedId || seen.has(normalizedId)) continue;

        const groupTypes = getStringArray(raw.groupTypes);
        const securityEnabled = getBoolean(raw.securityEnabled, false);
        const kind = classifyDirectoryGroup(securityEnabled, groupTypes);
        if (!kind) continue;

        seen.add(normalizedId);
        groups.push({
          id,
          displayName: getNullableString(raw.displayName),
          securityEnabled,
          groupTypes,
          kind,
        });
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      if (!candidateNextLink) {
        nextUrl = null;
        continue;
      }

      if (!isSameOriginGraphUrl(candidateNextLink, baseUrl)) {
        reasons.push('unexpected_next_link', 'missing_page');
        detail = 'Microsoft Graph returned an unexpected groups @odata.nextLink origin.';
        break;
      }

      if (visitedUrls.has(candidateNextLink)) {
        reasons.push('next_link_loop', 'missing_page');
        detail = 'Microsoft Graph returned a looping groups @odata.nextLink.';
        break;
      }

      nextUrl = candidateNextLink;
    }

    const dedupedReasons = dedupeReasons(reasons);
    if (dedupedReasons.length > 0) {
      return {
        status: 'unknown',
        groups,
        pages,
        reasons: dedupedReasons,
        ...(detail ? { detail } : {}),
      };
    }

    return {
      status: 'known',
      groups,
      pages,
    };
  }

  private async collectSnapshotGroupMembership(
    input: EntraCollectDirectorySnapshotInput,
    entraTenantId: string,
    normalizedGroupId: string,
    rawGroupId: string,
    membershipMode: 'direct' | 'transitive'
  ): Promise<EntraDirectorySnapshotGroupMembership> {
    const baseUrl = graphBaseUrl();
    const encodedGroupId = encodeURIComponent(rawGroupId);
    const initialUrl = `${graphBaseUrl()}/groups/${encodedGroupId}/${membershipMode === 'direct' ? 'members' : 'transitiveMembers'}/microsoft.graph.user?$select=id&$top=999`;
    const maxPages =
      typeof input.maxGroupMemberPages === 'number' && input.maxGroupMemberPages > 0
        ? input.maxGroupMemberPages
        : DEFAULT_SNAPSHOT_MAX_PAGES;

    const memberIdsByKey = new Map<string, string>();
    const visitedUrls = new Set<string>();
    let nextUrl: string | null = initialUrl;
    let pages = 0;

    while (nextUrl) {
      if (pages >= maxPages) {
        return {
          status: 'unknown',
          groupId: normalizedGroupId,
          reason: 'truncated',
          detail: `Group membership read hit the page budget (${maxPages} pages) before exhausting @odata.nextLink.`,
          pages,
        };
      }

      visitedUrls.add(nextUrl);
      const pageUrl = nextUrl;

      let payload: Record<string, unknown>;
      try {
        payload = await this.fetchSnapshotGraphPage(
          input.tenant,
          entraTenantId,
          pageUrl,
          input.signal
        );
      } catch (error) {
        const classified = classifyDirectSnapshotError(error, 'group_members', pages);
        return {
          status: 'unknown',
          groupId: normalizedGroupId,
          reason: classified.primaryReason,
          detail: classified.detail,
          pages,
        };
      }

      if (!Array.isArray(payload.value)) {
        return {
          status: 'unknown',
          groupId: normalizedGroupId,
          reason: 'invalid_payload',
          detail: 'Microsoft Graph returned a group members page without a valid value array.',
          pages,
        };
      }

      pages += 1;

      for (const row of payload.value) {
        const id = getNullableString(toObject(row).id);
        const key = normalizeSnapshotId(id);
        if (id && key && !memberIdsByKey.has(key)) {
          memberIdsByKey.set(key, id);
        }
      }

      const candidateNextLink = getNullableString(payload['@odata.nextLink']);
      if (!candidateNextLink) {
        nextUrl = null;
        continue;
      }

      if (!isSameOriginGraphUrl(candidateNextLink, baseUrl)) {
        return {
          status: 'unknown',
          groupId: normalizedGroupId,
          reason: 'unexpected_next_link',
          detail: 'Microsoft Graph returned an unexpected group members @odata.nextLink origin.',
          pages,
        };
      }

      if (visitedUrls.has(candidateNextLink)) {
        return {
          status: 'unknown',
          groupId: normalizedGroupId,
          reason: 'next_link_loop',
          detail: 'Microsoft Graph returned a looping group members @odata.nextLink.',
          pages,
        };
      }

      nextUrl = candidateNextLink;
    }

    const memberObjectIds = [...memberIdsByKey.values()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    return {
      status: 'known',
      groupId: normalizedGroupId,
      memberObjectIds,
      pages,
    };
  }

  public async collectDirectorySnapshot(
    input: EntraCollectDirectorySnapshotInput
  ): Promise<EntraDirectorySnapshot> {
    const readMode = input.readMode ?? 'full';
    const membershipMode = input.membershipMode ?? 'transitive';
    const entraTenantId =
      getNullableString(input.entraTenantId) || getFirstString(input.managedTenantId);
    const { normalizedIds: requestedGroupIds, rawByNormalizedId } =
      collectRequestedGroupIds(input);

    let users: EntraDirectorySnapshotUsers;
    let deltaLink: string | null = null;
    let changedActiveObjectIds: readonly string[] = [];

    if (readMode === 'delta') {
      const deltaResult = await this.collectSnapshotUsersDelta(input, entraTenantId);
      users = deltaResult.users;
      deltaLink = deltaResult.deltaLink;
      changedActiveObjectIds = deltaResult.changedActiveObjectIds;
    } else {
      users = await this.collectSnapshotUsersFull(input, entraTenantId);
    }

    const groups = await this.collectSnapshotGroupCatalog(input, entraTenantId);

    const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {};
    const reusePriorGroups =
      readMode === 'delta' && input.reusePriorGroupMemberships === true;
    const priorMatchesTenant =
      Boolean(input.priorSnapshot) &&
      normalizeSnapshotId(input.priorSnapshot?.entraTenantId) ===
        normalizeSnapshotId(entraTenantId);
    const priorMatchesMembershipMode =
      input.priorSnapshot?.membershipMode === membershipMode;

    for (const normalizedGroupId of requestedGroupIds) {
      if (reusePriorGroups) {
        const priorFact =
          priorMatchesTenant && priorMatchesMembershipMode
            ? input.priorSnapshot?.groupMemberships[normalizedGroupId]
            : undefined;
        if (priorFact?.status === 'known') {
          groupMemberships[normalizedGroupId] = priorFact;
        } else {
          groupMemberships[normalizedGroupId] = {
            status: 'unknown',
            groupId: normalizedGroupId,
            reason: 'missing_prior_facts',
            detail:
              priorMatchesTenant && !priorMatchesMembershipMode
                ? `Prior snapshot group membership mode (${input.priorSnapshot?.membershipMode ?? 'unknown'}) does not match requested mode (${membershipMode}).`
                : 'Prior snapshot lacks complete membership facts for a requested sibling or eligibility group.',
          };
        }
      } else {
        const rawGroupId = rawByNormalizedId.get(normalizedGroupId) ?? normalizedGroupId;
        groupMemberships[normalizedGroupId] = await this.collectSnapshotGroupMembership(
          input,
          entraTenantId,
          normalizedGroupId,
          rawGroupId,
          membershipMode
        );
      }
    }

    const extraFreshReadIdentityIds: string[] = [];
    if (readMode === 'delta') {
      const hasMissingPriorGroupFacts = requestedGroupIds.some(
        (groupId) => groupMemberships[groupId]?.status === 'unknown'
      );
      if (hasMissingPriorGroupFacts && changedActiveObjectIds.length > 0) {
        extraFreshReadIdentityIds.push(...changedActiveObjectIds);
      }
    }

    const sharedMailboxes: EntraDirectorySharedMailboxFact = {
      status: 'unknown',
      reason: 'unavailable',
      detail:
        input.includeSharedMailboxes === false
          ? 'Shared-mailbox classification was not requested.'
          : 'Direct Microsoft Graph adapter does not expose Exchange shared-mailbox classification.',
    };

    const summary = summarizeSnapshotCompleteness({
      users,
      requestedGroupIds,
      groupMemberships,
      extraFreshReadIdentityIds,
    });

    const snapshotId = createSnapshotId();
    const collectedAt = new Date().toISOString();
    const revision = createSnapshotRevision({
      snapshotId,
      entraTenantId,
      connectionType: this.connectionType,
      readMode,
      collectedAt,
      complete: summary.complete,
      deltaLink,
      userCount: users.items.length,
      requestedGroupIds,
    });

    return {
      snapshotId,
      revision,
      collectedAt,
      entraTenantId,
      managedTenantId: input.managedTenantId,
      connectionType: this.connectionType,
      readMode,
      membershipMode,
      deltaLink,
      priorSnapshotRevision:
        priorMatchesTenant && input.priorSnapshot ? input.priorSnapshot.revision : null,
      requestedGroupIds,
      users,
      groups,
      groupMemberships,
      sharedMailboxes,
      complete: summary.complete,
      incompleteReasons: summary.incompleteReasons,
      freshReadIdentityIds: summary.freshReadIdentityIds,
    };
  }
}

export function createDirectProviderAdapter(): EntraProviderAdapter {
  return new DirectProviderAdapter();
}
