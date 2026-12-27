import axios from 'axios';
import {
  getEntraCippCredentials,
  type EntraCippApiClientCredentials,
  type EntraCippCredentials,
} from './cippSecretStore';
import {
  cippTokenCacheKey,
  getCippTokenService,
  isCippApiClientCredentials,
  isCippTokenError,
} from './cippTokenService';
import {
  cippApiClientRejectedMessage,
  cippEndpointName,
  cippHtmlResponseMessage,
  cippIpBlockedMessage,
  cippListTenantsForbiddenMessage,
  cippRoleBlockedMessage,
  looksLikeHtml,
} from './cippFailureMessages';
import { normalizeEntraSyncUser } from '../../sync/types';
import {
  EntraOperatorError,
  isTimeoutError,
  isProviderNetworkError,
} from '../../entraOperatorError';
import {
  classifyDirectoryGroup,
  collectRequestedGroupIds,
  createSnapshotId,
  createSnapshotRevision,
  dedupeReasons,
  extractAssignedLicenseSkuIds,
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
} from '../types';

function toObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toBoolean(value: unknown, fallback = false): boolean {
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

function toStringArray(value: unknown): string[] {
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

function extractCollection(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }

  const obj = toObject(payload);
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.tenants)) return obj.tenants;
  if (Array.isArray(obj.value)) return obj.value;
  if (Array.isArray(obj.items)) return obj.items;
  return [];
}

function extractRecognizableCollection(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) {
    return payload;
  }

  const obj = toObject(payload);
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.value)) return obj.value;
  if (Array.isArray(obj.items)) return obj.items;
  if (Array.isArray(obj.users)) return obj.users;
  if (Array.isArray(obj.groups)) return obj.groups;
  return null;
}

function sanitizeCippSnapshotError(error: unknown): {
  readonly reason: EntraSnapshotIncompleteReason;
  readonly detail: string;
} {
  if (error instanceof EntraOperatorError) {
    if (error.code === 'timeout') {
      return { reason: 'timeout', detail: error.message };
    }
    if (
      error.code === 'credential-rejected' ||
      error.code === 'token-mint-failed' ||
      error.code === 'token-scope-rejected'
    ) {
      return { reason: 'credential_error', detail: error.message };
    }
    return { reason: 'unavailable', detail: error.message };
  }

  if (axios.isAxiosError(error)) {
    if (isTimeoutError(error)) {
      return {
        reason: 'timeout',
        detail: `CIPP did not answer within ${Math.round(CIPP_REQUEST_TIMEOUT_MS / 1000)} seconds.`,
      };
    }
    const status = error.response?.status;
    if (status === 401 || status === 403) {
      return {
        reason: 'credential_error',
        detail: `CIPP rejected authentication (HTTP ${status}).`,
      };
    }
    if (status === 404) {
      return {
        reason: 'unavailable',
        detail: 'CIPP endpoint returned HTTP 404.',
      };
    }
    return {
      reason: 'page_fetch_failed',
      detail: `CIPP request failed${status ? ` (HTTP ${status})` : error.code ? ` (${error.code})` : ''}.`,
    };
  }

  return {
    reason: 'unavailable',
    detail: error instanceof Error ? error.message : String(error),
  };
}

function extractPrimaryDomain(raw: Record<string, unknown>): string | null {
  const direct =
    toStringOrNull(raw.primaryDomain) ||
    toStringOrNull(raw.defaultDomainName) ||
    toStringOrNull(raw.domainName) ||
    toStringOrNull(raw.domain);
  if (direct) {
    return direct;
  }

  const domains = raw.domains;
  if (Array.isArray(domains)) {
    for (const item of domains) {
      if (typeof item === 'string' && item.trim().length > 0) {
        return item.trim();
      }
      const record = toObject(item);
      const candidate =
        toStringOrNull(record.domainName) ||
        toStringOrNull(record.defaultDomainName) ||
        toStringOrNull(record.name);
      if (candidate) {
        return candidate;
      }
    }
  }

  return null;
}

export type CippTenantProbeOutcome =
  | 'ok'
  | 'auth_rejected'
  | 'http_error'
  | 'invalid_payload'
  | 'html_response'
  | 'unreachable';

export interface CippTenantProbe {
  outcome: CippTenantProbeOutcome;
  reachable: boolean;
  authRejected: boolean;
  endpoint: string | null;
  attempted: string[];
  status?: number;
  networkCode?: string;
  error?: string;
  tenants: EntraManagedTenantRecord[];
}

function isRecognizableTenantList(payload: unknown): boolean {
  if (Array.isArray(payload)) return true;
  const obj = toObject(payload);
  return (
    Array.isArray(obj.data) ||
    Array.isArray(obj.tenants) ||
    Array.isArray(obj.value) ||
    Array.isArray(obj.items)
  );
}

function mapCippTenants(payload: unknown): EntraManagedTenantRecord[] {
  const rows = extractCollection(payload);
  const tenants: EntraManagedTenantRecord[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const raw = toObject(row);
    // Real CIPP ListTenants identifies a tenant as `customerId`.
    const entraTenantId =
      toStringOrNull(raw.customerId) ||
      toStringOrNull(raw.tenantId) ||
      toStringOrNull(raw.id) ||
      toStringOrNull(raw.customerTenantId);
    if (!entraTenantId || seen.has(entraTenantId)) {
      continue;
    }

    seen.add(entraTenantId);
    tenants.push({
      entraTenantId,
      displayName:
        toStringOrNull(raw.displayName) ||
        toStringOrNull(raw.name) ||
        toStringOrNull(raw.tenantName),
      primaryDomain: extractPrimaryDomain(raw),
      sourceUserCount:
        toNumber(raw.userCount) ||
        toNumber(raw.usersCount) ||
        toNumber(raw.licensedUsers),
      raw,
    });
  }

  return tenants;
}

/** How long CIPP gets to answer one call before we call it a timeout. */
const CIPP_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Candidate tenant-list endpoints in the order the integration has always
 * tried them. The first is stock CIPP-API; the aliases are kept for older
 * deployments.
 */
const CIPP_TENANT_LIST_CANDIDATES = [
  '/api/listtenants',
  '/api/tenant/list',
  '/api/tenants',
];

export class CippProviderAdapter implements EntraProviderAdapter {
  public readonly connectionType = 'cipp' as const;

  public async listSharedMailboxIds(input: EntraListUsersForTenantInput): Promise<Set<string> | null> {
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) return null;
    try {
      const tenantId = encodeURIComponent(input.managedTenantId);
      const payload = await this.requestFromCandidates(input.tenant, credentials, [
        `/api/ListMailboxes?tenantFilter=${tenantId}&RecipientTypeDetails=SharedMailbox`,
      ]);
      const rows = Array.isArray(payload)
        ? payload
        : (() => {
            const value = toObject(payload);
            for (const key of ['data', 'value', 'items']) {
              if (Array.isArray(value[key])) return value[key] as unknown[];
            }
            return null;
          })();
      if (!rows) return null;
      const ids = new Set<string>();
      for (const item of rows) {
        const row = toObject(item);
        const get = (key: string) => row[key] ?? row[key[0].toUpperCase() + key.slice(1)];
        const recipientType = get('recipientTypeDetails');
        const externalId = get('externalDirectoryObjectId');
        if (typeof recipientType !== 'string' || typeof externalId !== 'string') return null;
        if (recipientType === 'SharedMailbox' && externalId.trim()) ids.add(externalId.trim());
      }
      return ids;
    } catch (error: unknown) {
      if (
        (axios.isAxiosError(error) && (error.response?.status === 401 || error.response?.status === 403 || error.response?.status === 404))
        || (error instanceof EntraOperatorError && error.code === 'credential-rejected')
        || (error instanceof EntraOperatorError && error.code === 'unreachable' && /HTTP 404\b/.test(error.message))
      ) return null;
      throw error;
    }
  }

  /**
   * One authenticated GET. Legacy sends exactly the headers it always has. An
   * API client sends only `Authorization: Bearer <minted token>`; on a 401 the
   * cached token is dropped, a new one minted, and the call retried ONCE. A
   * second 401 propagates and is reported as the credential being rejected.
   */
  private async authenticatedGet(
    tenant: string,
    credentials: EntraCippCredentials,
    url: string,
    signal?: AbortSignal
  ) {
    if (!isCippApiClientCredentials(credentials)) {
      return axios.get(url, {
        timeout: CIPP_REQUEST_TIMEOUT_MS,
        signal,
        headers: {
          Authorization: `Bearer ${credentials.apiToken}`,
          'X-API-KEY': credentials.apiToken,
        },
      });
    }

    const tokens = getCippTokenService();
    const key = cippTokenCacheKey(tenant, credentials);
    const get = (token: string) =>
      axios.get(url, {
        timeout: CIPP_REQUEST_TIMEOUT_MS,
        signal,
        headers: { Authorization: `Bearer ${token}` },
      });

    const token = await this.mintToken(tenant, credentials);
    try {
      return await get(token);
    } catch (error: unknown) {
      if (!axios.isAxiosError(error) || error.response?.status !== 401) {
        throw error;
      }
      tokens.invalidate(key, token);
      return get(await this.mintToken(tenant, credentials));
    }
  }

  /** Mint failures become operator errors; the message is already actionable. */
  private async mintToken(tenant: string, credentials: EntraCippApiClientCredentials): Promise<string> {
    try {
      return await getCippTokenService().getToken(tenant, credentials);
    } catch (error: unknown) {
      if (isCippTokenError(error)) {
        throw new EntraOperatorError(error.code, error.message, error.category);
      }
      throw error;
    }
  }

  /**
   * Tell an IP-allowlist 403 from a Custom Role 403. They look identical on
   * the wire; the difference is whether anything else works. listtenants is the
   * baseline: if it too is refused, the caller is shut out entirely (allowlist);
   * if it answers, the role is blocking just this endpoint.
   */
  private async classifyForbidden(
    tenant: string,
    credentials: EntraCippApiClientCredentials,
    baseUrl: string,
    endpoint: string,
    signal?: AbortSignal
  ): Promise<EntraOperatorError> {
    if (endpoint.toLowerCase() === 'listtenants') {
      return new EntraOperatorError('credential-rejected', cippListTenantsForbiddenMessage(), 'ip-blocked');
    }
    try {
      await this.authenticatedGet(tenant, credentials, `${baseUrl}/api/listtenants`, signal);
      return new EntraOperatorError('credential-rejected', cippRoleBlockedMessage(endpoint), 'role-blocked');
    } catch {
      return new EntraOperatorError('credential-rejected', cippIpBlockedMessage(), 'ip-blocked');
    }
  }

  private async requestFromCandidates(
    tenant: string,
    credentials: EntraCippCredentials,
    candidates: string[],
    signal?: AbortSignal
  ): Promise<unknown> {
    let lastError: Error | null = null;
    const isApiClient = isCippApiClientCredentials(credentials);
    const baseUrl = credentials.baseUrl.replace(/\/+$/, '');

    for (const candidate of candidates) {
      const url = `${baseUrl}${candidate}`;
      try {
        const response = await this.authenticatedGet(tenant, credentials, url, signal);
        if (isApiClient && looksLikeHtml(response.headers?.['content-type'], response.data)) {
          throw new EntraOperatorError('unreachable', cippHtmlResponseMessage(), 'html-response');
        }
        return response.data;
      } catch (error: unknown) {
        if (isApiClient && axios.isAxiosError(error)
          && looksLikeHtml(error.response?.headers?.['content-type'], error.response?.data)) {
          throw new EntraOperatorError('unreachable', cippHtmlResponseMessage(), 'html-response');
        }

        if (axios.isAxiosError(error) && error.response?.status === 404) {
          lastError = error;
          continue;
        }

        // A rotated or revoked API key is the usual way a working CIPP
        // connection stops working, and it is the one an operator can fix.
        // Raw axios reaches the run history as "Request failed with status
        // code 401", which names neither the cause nor the remedy.
        if (axios.isAxiosError(error)) {
          const status = error.response?.status;
          if (isApiClient && status === 403) {
            throw await this.classifyForbidden(
              tenant, credentials, baseUrl, cippEndpointName(candidate), signal
            );
          }
          if (status === 401 || status === 403) {
            throw new EntraOperatorError(
              'credential-rejected',
              isApiClient
                ? cippApiClientRejectedMessage()
                : 'CIPP rejected the stored API credential. Rotate it from the Connection tab to resume syncing.',
              isApiClient ? 'token-rejected' : undefined
            );
          }
          // A timeout is not a refusal: CIPP is up and still working, and the
          // remedy is to try again rather than to go looking at the connection.
          if (isTimeoutError(error)) {
            throw new EntraOperatorError(
              'timeout',
              `CIPP did not answer within ${Math.round(CIPP_REQUEST_TIMEOUT_MS / 1000)} seconds. It may still be gathering the directory — try again in a moment.`
            );
          }
          if (isProviderNetworkError(error)) {
            throw new EntraOperatorError(
              'unreachable',
              'CIPP could not be reached. Check the configured API URL and outbound connectivity, then retry.'
            );
          }
        }

        throw error;
      }
    }

    if (lastError) {
      throw lastError;
    }

    throw new Error('No CIPP endpoint candidates were configured.');
  }

  public async listManagedTenants(
    input: EntraListManagedTenantsInput
  ): Promise<EntraManagedTenantRecord[]> {
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    // CIPP-API exposes Azure Functions by name: ListTenants is the endpoint.
    // The REST-style aliases this adapter used to guess at (/api/tenant/list,
    // /api/tenants) do not exist in stock CIPP.
    const payload = await this.requestFromCandidates(input.tenant, credentials, [
      '/api/listtenants',
    ]);
    return mapCippTenants(payload);
  }

  /**
   * Read-only tenant-list probe that preserves endpoint-fallback and
   * normalization evidence for diagnostics. It reuses the same candidate
   * order, credential remedies, and tenant mapping as listManagedTenants.
   */
  public async probeTenantList(tenant: string): Promise<CippTenantProbe> {
    const credentials = await getEntraCippCredentials(tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    const base = credentials.baseUrl.replace(/\/+$/, '');
    const isApiClientProbe = isCippApiClientCredentials(credentials);
    const attempted: string[] = [];
    let lastError: unknown = null;

    for (const candidate of CIPP_TENANT_LIST_CANDIDATES) {
      const url = `${base}${candidate}`;
      attempted.push(url);
      try {
        const response = await this.authenticatedGet(tenant, credentials, url);
        if (isApiClientProbe && looksLikeHtml(response.headers?.['content-type'], response.data)) {
          return {
            outcome: 'html_response',
            reachable: true,
            authRejected: false,
            endpoint: url,
            attempted,
            status: response.status,
            error: cippHtmlResponseMessage(),
            tenants: [],
          };
        }
        if (!isRecognizableTenantList(response.data)) {
          return {
            outcome: 'invalid_payload',
            reachable: true,
            authRejected: false,
            endpoint: url,
            attempted,
            status: response.status,
            error: 'CIPP returned a payload that is not a tenant list.',
            tenants: [],
          };
        }
        return {
          outcome: 'ok',
          reachable: true,
          authRejected: false,
          endpoint: url,
          attempted,
          status: response.status,
          tenants: mapCippTenants(response.data),
        };
      } catch (error: unknown) {
        // A mint failure is not a reachability or auth verdict about CIPP; the
        // token-mint diagnostic reports it, so let it through unmangled.
        if (error instanceof EntraOperatorError
          && (error.code === 'token-mint-failed' || error.code === 'token-scope-rejected')) {
          throw error;
        }
        if (axios.isAxiosError(error)) {
          const status = error.response?.status;
          if (isApiClientProbe
            && looksLikeHtml(error.response?.headers?.['content-type'], error.response?.data)) {
            return {
              outcome: 'html_response',
              reachable: true,
              authRejected: false,
              endpoint: url,
              attempted,
              status,
              error: cippHtmlResponseMessage(),
              tenants: [],
            };
          }
          if (status === 401 || status === 403) {
            return {
              outcome: 'auth_rejected',
              reachable: true,
              authRejected: true,
              endpoint: url,
              attempted,
              status,
              // listtenants is the baseline endpoint, so an API-client 403 here
              // is the allowlist (or a role that blocks even listtenants).
              ...(isApiClientProbe
                ? { error: status === 403 ? cippListTenantsForbiddenMessage() : cippApiClientRejectedMessage() }
                : {}),
              tenants: [],
            };
          }
          if (status === 404) {
            lastError = error;
            continue;
          }
        }
        lastError = error;
      }
    }

    const axiosError = axios.isAxiosError(lastError) ? lastError : null;
    if (axiosError?.response) {
      return {
        outcome: 'http_error',
        reachable: true,
        authRejected: false,
        endpoint: null,
        attempted,
        status: axiosError.response.status,
        error: axiosError.message,
        tenants: [],
      };
    }
    return {
      outcome: 'unreachable',
      reachable: false,
      authRejected: false,
      endpoint: null,
      attempted,
      networkCode: axiosError?.code,
      error: axiosError ? axiosError.message : (lastError as Error)?.message,
      tenants: [],
    };
  }

  public async listUsersForTenant(
    input: EntraListUsersForTenantInput,
    options: { signal?: AbortSignal } = {}
  ): Promise<EntraManagedUserRecord[]> {
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    // Per CIPP-API source (Invoke-ListUsers.ps1): the tenant scope parameter
    // is `tenantFilter` — a customerId GUID or default domain — and the
    // response is a plain array of Graph beta user objects.
    const tenantId = encodeURIComponent(input.managedTenantId);
    const payload = await this.requestFromCandidates(input.tenant, credentials, [
      `/api/listusers?tenantFilter=${tenantId}`,
    ], options.signal);
    const rows = extractCollection(payload);

    const users: EntraManagedUserRecord[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const raw = toObject(row);
      const entraObjectId =
        toStringOrNull(raw.id) ||
        toStringOrNull(raw.objectId) ||
        toStringOrNull(raw.userId);
      if (!entraObjectId || seen.has(entraObjectId)) {
        continue;
      }

      seen.add(entraObjectId);

      const userPrincipalName =
        toStringOrNull(raw.userPrincipalName) ||
        toStringOrNull(raw.upn);
      const email =
        toStringOrNull(raw.mail) ||
        toStringOrNull(raw.email) ||
        userPrincipalName;

      users.push(normalizeEntraSyncUser({
        entraTenantId:
          toStringOrNull(raw.tenantId) ||
          toStringOrNull(raw.customerTenantId) ||
          input.managedTenantId,
        entraObjectId,
        userPrincipalName,
        email,
        displayName: toStringOrNull(raw.displayName) || toStringOrNull(raw.name),
        givenName: toStringOrNull(raw.givenName),
        surname: toStringOrNull(raw.surname),
        accountEnabled:
          toBoolean(raw.accountEnabled, true) &&
          toBoolean(raw.enabled, true) &&
          toBoolean(raw.isEnabled, true),
        userType: raw.userType === 'Member' || raw.userType === 'Guest' ? raw.userType : null,
        assignedLicenseCount: Array.isArray(raw.assignedLicenses) ? raw.assignedLicenses.length : null,
        jobTitle: toStringOrNull(raw.jobTitle) || toStringOrNull(raw.title),
        mobilePhone: toStringOrNull(raw.mobilePhone) || toStringOrNull(raw.phoneNumber),
        businessPhones:
          toStringArray(raw.businessPhones).length > 0
            ? toStringArray(raw.businessPhones)
            : toStringArray(raw.phones),
        raw,
      }));
    }

    return users;
  }

  public async listSecurityGroupsForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<Array<{ id: string; displayName: string | null }>> {
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    // Per CIPP-API source (Invoke-ListGroups.ps1): `tenantFilter` scopes the
    // read, and the rows are Graph group objects that include ALL group types
    // — securityEnabled is selected precisely so callers can filter, which
    // the direct adapter already does and this one must match.
    const tenantId = encodeURIComponent(input.managedTenantId);
    const payload = await this.requestFromCandidates(input.tenant, credentials, [
      `/api/listgroups?tenantFilter=${tenantId}`,
    ]);
    const rows = extractCollection(payload);
    const groups: Array<{ id: string; displayName: string | null }> = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const raw = toObject(row);
      const id = toStringOrNull(raw.id) || toStringOrNull(raw.groupId) || toStringOrNull(raw.objectId);
      if (!id || seen.has(id)) continue;
      if (!toBoolean(raw.securityEnabled, true)) continue;
      seen.add(id);
      groups.push({
        id,
        displayName: toStringOrNull(raw.displayName) || toStringOrNull(raw.name),
      });
    }

    return groups;
  }

  public async listDirectoryGroupsForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<EntraDirectoryGroupMetadata[]> {
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    const tenantId = encodeURIComponent(input.managedTenantId);
    const payload = await this.requestFromCandidates(input.tenant, credentials, [
      `/api/listgroups?tenantFilter=${tenantId}`,
    ]);
    const rows = extractCollection(payload);
    const groups: EntraDirectoryGroupMetadata[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const raw = toObject(row);
      const id =
        toStringOrNull(raw.id) ||
        toStringOrNull(raw.groupId) ||
        toStringOrNull(raw.objectId) ||
        toStringOrNull(raw.Id);
      const normalizedId = normalizeSnapshotId(id);
      if (!id || !normalizedId || seen.has(normalizedId)) continue;

      const groupTypes = toStringArray(raw.groupTypes ?? raw.GroupTypes);
      const isUnified = groupTypes.some((type) => type.toLowerCase() === 'unified');
      const rawSec = raw.securityEnabled ?? raw.SecurityEnabled ?? raw.SecurityGroup;
      const securityEnabled = rawSec === undefined ? !isUnified : toBoolean(rawSec, false);
      const kind = classifyDirectoryGroup(securityEnabled, groupTypes);
      if (!kind) continue;

      seen.add(normalizedId);
      groups.push({
        id,
        displayName:
          toStringOrNull(raw.displayName) ||
          toStringOrNull(raw.name) ||
          toStringOrNull(raw.DisplayName),
        securityEnabled,
        groupTypes,
        kind,
      });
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
    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    // Per CIPP-API source (Invoke-ListUserGroups.ps1): `tenantFilter` +
    // `userId`, returning the user's memberOf groups with a lowercase `id`
    // (the display fields are PascalCase — DisplayName, SecurityGroup).
    const tenantId = encodeURIComponent(input.managedTenantId);
    const userId = encodeURIComponent(input.userEntraObjectId);
    const payload = await this.requestFromCandidates(input.tenant, credentials, [
      `/api/listusergroups?tenantFilter=${tenantId}&userId=${userId}`,
    ]);
    const rows = extractCollection(payload);
    const groupIds = new Set(
      rows
        .map((row) => {
          const raw = toObject(row);
          return toStringOrNull(raw.id) || toStringOrNull(raw.groupId) || toStringOrNull(raw.objectId);
        })
        .filter((value): value is string => Boolean(value))
    );
    return groupIds.has(input.groupId);
  }

  public async listSecurityGroupMemberIds(input: { tenant: string; managedTenantId: string; groupId: string; membershipMode: 'direct' | 'transitive'; users?: EntraManagedUserRecord[] }): Promise<Set<string>> {
    if (!input.users) throw new Error('CIPP group membership fallback requires the tenant user list.');
    const matching: Array<{ id: string; member: boolean }> = [];
    for (let offset = 0; offset < input.users.length; offset += 8) {
      const page = input.users.slice(offset, offset + 8);
      matching.push(...await Promise.all(page.map(async (user) => ({ id: user.entraObjectId, member: await this.isUserInSecurityGroup({
        tenant: input.tenant, managedTenantId: input.managedTenantId, userEntraObjectId: user.entraObjectId, groupId: input.groupId, membershipMode: input.membershipMode,
      }) }))));
    }
    return new Set(matching.filter((entry) => entry.member).map((entry) => entry.id));
  }

  private mapCippSnapshotUserRow(
    raw: Record<string, unknown>,
    defaultEntraTenantId: string
  ): EntraDirectorySnapshotUser | null {
    const entraObjectId =
      toStringOrNull(raw.id) ||
      toStringOrNull(raw.objectId) ||
      toStringOrNull(raw.userId) ||
      toStringOrNull(raw.Id);
    if (!entraObjectId) {
      return null;
    }

    const userPrincipalName =
      toStringOrNull(raw.userPrincipalName) ||
      toStringOrNull(raw.upn) ||
      toStringOrNull(raw.UserPrincipalName);
    const email =
      toStringOrNull(raw.mail) ||
      toStringOrNull(raw.email) ||
      toStringOrNull(raw.Mail);
    const rawAssignedLicenses = raw.assignedLicenses ?? raw.AssignedLicenses;
    const assignedLicenseSkuIds = extractAssignedLicenseSkuIds(rawAssignedLicenses);
    const assignedLicenseCount = Array.isArray(rawAssignedLicenses)
      ? rawAssignedLicenses.length
      : null;
    const rawUserType = raw.userType ?? raw.UserType;
    const userType =
      rawUserType === 'Member' || rawUserType === 'Guest' ? rawUserType : null;

    const base = normalizeEntraSyncUser({
      entraTenantId:
        toStringOrNull(raw.tenantId) ||
        toStringOrNull(raw.customerTenantId) ||
        defaultEntraTenantId,
      entraObjectId,
      userPrincipalName,
      email,
      displayName:
        toStringOrNull(raw.displayName) ||
        toStringOrNull(raw.name) ||
        toStringOrNull(raw.DisplayName),
      givenName: toStringOrNull(raw.givenName) || toStringOrNull(raw.GivenName),
      surname: toStringOrNull(raw.surname) || toStringOrNull(raw.Surname),
      accountEnabled:
        toBoolean(raw.accountEnabled, true) &&
        toBoolean(raw.enabled, true) &&
        toBoolean(raw.isEnabled, true),
      userType,
      assignedLicenseCount,
      jobTitle:
        toStringOrNull(raw.jobTitle) ||
        toStringOrNull(raw.title) ||
        toStringOrNull(raw.JobTitle),
      mobilePhone:
        toStringOrNull(raw.mobilePhone) ||
        toStringOrNull(raw.phoneNumber) ||
        toStringOrNull(raw.MobilePhone),
      businessPhones:
        toStringArray(raw.businessPhones).length > 0
          ? toStringArray(raw.businessPhones)
          : toStringArray(raw.phones),
      raw,
    });

    return {
      ...base,
      department: toStringOrNull(raw.department) || toStringOrNull(raw.Department),
      companyName: toStringOrNull(raw.companyName) || toStringOrNull(raw.CompanyName),
      assignedLicenseSkuIds,
      directoryStatus: 'active',
      completeness: { status: 'complete' },
    };
  }

  private buildCippDeltaFallbackSnapshot(
    input: EntraCollectDirectorySnapshotInput,
    entraTenantId: string,
    requestedGroupIds: readonly string[],
    membershipMode: 'direct' | 'transitive'
  ): EntraDirectorySnapshot {
    const prior = input.priorSnapshot;
    const priorMatchesTenant =
      Boolean(prior) &&
      normalizeSnapshotId(prior?.entraTenantId) === normalizeSnapshotId(entraTenantId);
    const priorMatchesMembershipMode = prior?.membershipMode === membershipMode;
    const hasUsablePriorUsers = isUsablePriorSnapshot(prior, entraTenantId);

    const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {};
    let hasMissingPriorGroups = false;

    for (const groupId of requestedGroupIds) {
      const priorFact =
        priorMatchesTenant && priorMatchesMembershipMode
          ? prior?.groupMemberships[groupId]
          : undefined;
      if (priorFact?.status === 'known') {
        groupMemberships[groupId] = priorFact;
      } else {
        hasMissingPriorGroups = true;
        groupMemberships[groupId] = {
          status: 'unknown',
          groupId,
          reason: 'missing_prior_facts',
          detail:
            priorMatchesTenant && !priorMatchesMembershipMode
              ? `CIPP prior snapshot group membership mode (${prior?.membershipMode ?? 'unknown'}) does not match requested mode (${membershipMode}).`
              : 'CIPP does not expose a Graph user delta feed and prior membership facts for this group are unavailable.',
        };
      }
    }

    const deltaReasons: readonly EntraSnapshotIncompleteReason[] = dedupeReasons([
      'delta_not_supported',
      'incomplete_delta',
      ...(!hasUsablePriorUsers || hasMissingPriorGroups ? (['missing_prior_facts'] as const) : []),
    ]);

    const items: EntraDirectorySnapshotUser[] =
      priorMatchesTenant && prior
        ? prior.users.items.map((user) =>
            user.directoryStatus === 'deleted'
              ? user
              : {
                  ...user,
                  completeness: {
                    status: 'incomplete',
                    reasons: deltaReasons,
                    freshReadRequired: true,
                    detail:
                      'CIPP does not provide an incremental Graph delta feed; a fresh full snapshot read is required.',
                  },
                }
          )
        : [];

    const users: EntraDirectorySnapshotUsers = {
      status: 'incomplete',
      pages: 0,
      items,
      reasons: deltaReasons,
      detail:
        'CIPP does not expose a Graph user delta feed; perform a full directory snapshot read.',
    };

    const groups: EntraDirectoryGroupCatalogFact =
      priorMatchesTenant && prior
        ? prior.groups
        : {
            status: input.includeGroupCatalog === false ? 'not_requested' : 'unknown',
            groups: [],
            pages: 0,
            ...(input.includeGroupCatalog === false
              ? {}
              : {
                  reasons: ['delta_not_supported'] as const,
                  detail: 'CIPP does not expose a delta feed for directory groups.',
                }),
          } as EntraDirectoryGroupCatalogFact;

    const sharedMailboxes: EntraDirectorySharedMailboxFact =
      priorMatchesTenant && prior
        ? prior.sharedMailboxes
        : {
            status: 'unknown',
            reason: 'unavailable',
            detail: 'CIPP delta read did not query shared mailboxes.',
          };

    const summary = summarizeSnapshotCompleteness({
      users,
      requestedGroupIds,
      groupMemberships,
    });

    const snapshotId = createSnapshotId();
    const collectedAt = new Date().toISOString();
    const revision = createSnapshotRevision({
      snapshotId,
      entraTenantId,
      connectionType: this.connectionType,
      readMode: 'delta',
      collectedAt,
      complete: summary.complete,
      deltaLink: null,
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
      readMode: 'delta',
      membershipMode,
      deltaLink: null,
      priorSnapshotRevision: priorMatchesTenant && prior ? prior.revision : null,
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

  public async collectDirectorySnapshot(
    input: EntraCollectDirectorySnapshotInput
  ): Promise<EntraDirectorySnapshot> {
    const readMode = input.readMode ?? 'full';
    const membershipMode = input.membershipMode ?? 'transitive';
    const entraTenantId =
      toStringOrNull(input.entraTenantId) ||
      toStringOrNull(input.managedTenantId) ||
      input.managedTenantId;
    const { normalizedIds: requestedGroupIds } = collectRequestedGroupIds(input);

    if (readMode === 'delta') {
      return this.buildCippDeltaFallbackSnapshot(
        input,
        entraTenantId,
        requestedGroupIds,
        membershipMode
      );
    }

    const credentials = await getEntraCippCredentials(input.tenant);
    if (!credentials) {
      throw new EntraOperatorError('credential-missing', 'CIPP credentials are not configured. Connect CIPP and retry.');
    }

    const tenantFilter = encodeURIComponent(entraTenantId);

    // 1. Collect directory users
    let usersList: EntraDirectorySnapshotUser[] = [];
    let usersStatus: 'complete' | 'incomplete' = 'complete';
    let usersPages = 0;
    const usersReasons: EntraSnapshotIncompleteReason[] = [];
    let usersDetail: string | undefined;

    try {
      const payload = await this.requestFromCandidates(
        input.tenant,
        credentials,
        [`/api/listusers?tenantFilter=${tenantFilter}`],
        input.signal
      );
      usersPages = 1;
      const rows = extractRecognizableCollection(payload);
      if (rows === null) {
        usersStatus = 'incomplete';
        usersReasons.push('invalid_payload');
        usersDetail = 'CIPP returned an unrecognized payload from /api/listusers.';
      } else {
        const seenObjectIds = new Set<string>();
        for (const row of rows) {
          const mapped = this.mapCippSnapshotUserRow(toObject(row), entraTenantId);
          if (!mapped) continue;
          const key = normalizeSnapshotId(mapped.entraObjectId);
          if (!key || seenObjectIds.has(key)) continue;
          seenObjectIds.add(key);
          usersList.push(mapped);
        }
      }
    } catch (error) {
      if (input.throwOnUserReadFailure) throw error;
      const sanitized = sanitizeCippSnapshotError(error);
      usersStatus = 'incomplete';
      usersReasons.push(sanitized.reason);
      usersDetail = sanitized.detail;
    }

    // 2. Collect shared mailboxes (explicitly distinguishing known empty from unavailable)
    let sharedMailboxes: EntraDirectorySharedMailboxFact;
    if (input.includeSharedMailboxes === false) {
      sharedMailboxes = {
        status: 'unknown',
        reason: 'unavailable',
        detail: 'Shared-mailbox classification was not requested.',
      };
    } else {
      try {
        const mailboxIds = await this.listSharedMailboxIds({
          tenant: input.tenant,
          managedTenantId: entraTenantId,
        });
        if (mailboxIds === null) {
          sharedMailboxes = {
            status: 'unknown',
            reason: 'unavailable',
            detail: 'CIPP shared-mailbox classification is unavailable.',
          };
        } else {
          const sortedIds = [...mailboxIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          sharedMailboxes = {
            status: 'known',
            mailboxObjectIds: sortedIds,
          };
          const normalizedSharedIds = new Set(
            sortedIds
              .map((id) => normalizeSnapshotId(id))
              .filter((id): id is string => id !== null)
          );
          if (normalizedSharedIds.size > 0) {
            usersList = usersList.map((user) => {
              const key = normalizeSnapshotId(user.entraObjectId);
              return key && normalizedSharedIds.has(key)
                ? { ...user, mailboxKind: 'shared' as const }
                : user;
            });
          }
        }
      } catch (error) {
        const sanitized = sanitizeCippSnapshotError(error);
        sharedMailboxes = {
          status: 'unknown',
          reason: sanitized.reason,
          detail: sanitized.detail,
        };
      }
    }

    // 3. Collect group catalog (both security groups and Microsoft 365 Unified groups)
    let groups: EntraDirectoryGroupCatalogFact;
    if (input.includeGroupCatalog === false) {
      groups = {
        status: 'not_requested',
        groups: [],
        pages: 0,
      };
    } else {
      try {
        const payload = await this.requestFromCandidates(
          input.tenant,
          credentials,
          [`/api/listgroups?tenantFilter=${tenantFilter}`],
          input.signal
        );
        const rows = extractRecognizableCollection(payload);
        if (rows === null) {
          groups = {
            status: 'unknown',
            groups: [],
            pages: 1,
            reasons: ['invalid_payload'],
            detail: 'CIPP returned an unrecognized payload from /api/listgroups.',
          };
        } else {
          const catalog: EntraDirectoryGroupMetadata[] = [];
          const seenGroups = new Set<string>();
          for (const row of rows) {
            const raw = toObject(row);
            const id =
              toStringOrNull(raw.id) ||
              toStringOrNull(raw.groupId) ||
              toStringOrNull(raw.objectId) ||
              toStringOrNull(raw.Id);
            const normalizedId = normalizeSnapshotId(id);
            if (!id || !normalizedId || seenGroups.has(normalizedId)) continue;

            const groupTypes = toStringArray(raw.groupTypes ?? raw.GroupTypes);
            const isUnified = groupTypes.some((type) => type.toLowerCase() === 'unified');
            const rawSec =
              raw.securityEnabled ?? raw.SecurityEnabled ?? raw.SecurityGroup;
            const securityEnabled =
              rawSec === undefined ? !isUnified : toBoolean(rawSec, false);
            const kind = classifyDirectoryGroup(securityEnabled, groupTypes);
            if (!kind) continue;

            seenGroups.add(normalizedId);
            catalog.push({
              id,
              displayName:
                toStringOrNull(raw.displayName) ||
                toStringOrNull(raw.name) ||
                toStringOrNull(raw.DisplayName),
              securityEnabled,
              groupTypes,
              kind,
            });
          }

          groups = {
            status: 'known',
            groups: catalog,
            pages: 1,
          };
        }
      } catch (error) {
        const sanitized = sanitizeCippSnapshotError(error);
        groups = {
          status: 'unknown',
          groups: [],
          pages: 0,
          reasons: [sanitized.reason],
          detail: sanitized.detail,
        };
      }
    }

    // 4. Collect requested group memberships in a single pass per user (batched, no O(users * groups))
    const groupMemberships: Record<string, EntraDirectorySnapshotGroupMembership> = {};
    if (requestedGroupIds.length > 0) {
      if (usersStatus !== 'complete') {
        for (const groupId of requestedGroupIds) {
          groupMemberships[groupId] = {
            status: 'unknown',
            groupId,
            reason: 'unavailable',
            detail:
              'CIPP group memberships cannot be proven complete when the directory user list is incomplete.',
          };
        }
      } else {
        const requestedGroupSet = new Set(requestedGroupIds);
        const membersByGroupId = new Map<string, Map<string, string>>();
        for (const groupId of requestedGroupIds) {
          membersByGroupId.set(groupId, new Map());
        }

        const failedUserReasons = new Map<
          string,
          { reason: EntraSnapshotIncompleteReason; detail: string }
        >();

        for (let offset = 0; offset < usersList.length; offset += 8) {
          const batch = usersList.slice(offset, offset + 8);
          await Promise.all(
            batch.map(async (user) => {
              const encodedUserId = encodeURIComponent(user.entraObjectId);
              const userKey = normalizeSnapshotId(user.entraObjectId);
              if (!userKey) return;

              try {
                const payload = await this.requestFromCandidates(
                  input.tenant,
                  credentials,
                  [`/api/listusergroups?tenantFilter=${tenantFilter}&userId=${encodedUserId}`],
                  input.signal
                );
                const rows = extractRecognizableCollection(payload);
                if (rows === null) {
                  failedUserReasons.set(userKey, {
                    reason: 'invalid_payload',
                    detail:
                      'CIPP returned an unrecognized payload from /api/listusergroups.',
                  });
                  return;
                }

                for (const row of rows) {
                  const raw = toObject(row);
                  const rawGroupId =
                    toStringOrNull(raw.id) ||
                    toStringOrNull(raw.groupId) ||
                    toStringOrNull(raw.objectId) ||
                    toStringOrNull(raw.Id) ||
                    toStringOrNull(raw.GroupId);
                  const normalizedGroupId = normalizeSnapshotId(rawGroupId);
                  if (!normalizedGroupId || !requestedGroupSet.has(normalizedGroupId)) {
                    continue;
                  }
                  const members = membersByGroupId.get(normalizedGroupId);
                  if (members && !members.has(userKey)) {
                    members.set(userKey, user.entraObjectId);
                  }
                }
              } catch (error) {
                const sanitized = sanitizeCippSnapshotError(error);
                failedUserReasons.set(userKey, sanitized);
              }
            })
          );
        }

        if (failedUserReasons.size === 0) {
          for (const groupId of requestedGroupIds) {
            const members = membersByGroupId.get(groupId);
            const memberObjectIds = members
              ? [...members.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
              : [];
            groupMemberships[groupId] = {
              status: 'known',
              groupId,
              memberObjectIds,
              pages: usersList.length,
            };
          }
        } else {
          // Mark affected users incomplete so downstream resolvers defer them cleanly,
          // and mark requested group membership sets unknown because any failed user
          // might belong to them.
          const firstFailure = [...failedUserReasons.values()][0];
          usersList = usersList.map((user) => {
            const userKey = normalizeSnapshotId(user.entraObjectId);
            const failure = userKey ? failedUserReasons.get(userKey) : undefined;
            if (!failure) return user;
            return {
              ...user,
              completeness: {
                status: 'incomplete',
                reasons: dedupeReasons(['user_groups_read_failed', failure.reason]),
                freshReadRequired: true,
                detail: failure.detail,
              },
            };
          });

          for (const groupId of requestedGroupIds) {
            groupMemberships[groupId] = {
              status: 'unknown',
              groupId,
              reason: 'user_groups_read_failed',
              detail: `Failed to read group memberships for ${failedUserReasons.size} user(s): ${firstFailure.detail}`,
              pages: usersList.length,
            };
          }
        }
      }
    }

    const users: EntraDirectorySnapshotUsers = {
      status: usersStatus,
      pages: usersPages,
      items: usersList,
      reasons: dedupeReasons(usersReasons),
      ...(usersDetail ? { detail: usersDetail } : {}),
    };

    const summary = summarizeSnapshotCompleteness({
      users,
      requestedGroupIds,
      groupMemberships,
    });

    const snapshotId = createSnapshotId();
    const collectedAt = new Date().toISOString();
    const revision = createSnapshotRevision({
      snapshotId,
      entraTenantId,
      connectionType: this.connectionType,
      readMode: 'full',
      collectedAt,
      complete: summary.complete,
      deltaLink: null,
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
      readMode: 'full',
      membershipMode,
      deltaLink: null,
      priorSnapshotRevision: null,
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

export function createCippProviderAdapter(): EntraProviderAdapter {
  return new CippProviderAdapter();
}
