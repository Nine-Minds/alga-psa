'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolveEntraCallbackUrl } from '@alga-psa/shared/services/entra/entraCallbackUrl';
import { routes } from '@alga-psa/integrations/entra/routes/entry';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { generateMicrosoftAuthUrl, generateNonce } from '../../utils/email/oauthHelpers';
import { issueEntraDirectOAuthState } from '../../utils/oauth/entraDirectOAuthState';
import { createIntegrationClient } from '../clientLookupActions';

const isEnterpriseEdition =
  (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
  (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

type RouteHandler = (request: Request) => Promise<Response>;

type EntraActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; code?: string; data?: unknown };

type EntraRoutePayload<T> = {
  success?: boolean;
  data?: T;
  error?: string;
  code?: string;
};

async function clearStaleCredentialsForConnectionType(
  tenant: string,
  targetConnectionType: EntraConnectionType
): Promise<void> {
  if (targetConnectionType === 'direct') {
    const cippSecretStore = await import('@enterprise/lib/integrations/entra/providers/cipp/cippSecretStore');
    await cippSecretStore.clearEntraCippCredentials(tenant);
    return;
  }

  const tokenStore = await import('@enterprise/lib/integrations/entra/auth/tokenStore');
  await tokenStore.clearEntraDirectTokenSet(tenant);
}

function normalizeCippBaseUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) {
    return null;
  }

  const candidate = raw.startsWith('http://') || raw.startsWith('https://')
    ? raw
    : `https://${raw}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * What the connect/test actions accept. The legacy shape is what the current
 * dialog sends and stays valid with no `authType`. API-client input uses the
 * CIPP UI's own labels (`apiUrl`, `tenantId`) or the stored names; both work.
 */
export type EntraCippCredentialInput =
  | { authType?: 'legacy_api_token' | 'legacy_api_key'; baseUrl: string; apiToken?: string; apiKey?: string }
  | {
      authType: 'api_client';
      baseUrl?: string;
      apiUrl?: string;
      clientId: string;
      clientSecret: string;
      directoryId?: string;
      tenantId?: string;
    };

type NormalizedCippInput =
  | { authType: 'legacy_api_token'; baseUrl: string; apiToken: string }
  | { authType: 'api_client'; baseUrl: string; clientId: string; clientSecret: string; directoryId: string };

/**
 * `baseUrl` is stored WITHOUT the trailing `/api` — request paths append
 * `/api/...`, as they always have for legacy connections. API-client users
 * paste the "API URL" from CIPP, which may or may not end in /api, so a
 * trailing /api is stripped rather than rejected (otherwise we'd call
 * `/api/api/listtenants`).
 */
function stripApiSuffix(baseUrl: string): string {
  return baseUrl.replace(/\/api$/i, '');
}

function normalizeCippInput(
  input: EntraCippCredentialInput
): { ok: true; value: NormalizedCippInput } | { ok: false; error: string } {
  const rawUrl = String(
    (input as { baseUrl?: string }).baseUrl
      ?? (input as { apiUrl?: string }).apiUrl
      ?? ''
  );
  const normalizedBaseUrl = normalizeCippBaseUrl(rawUrl);
  if (!normalizedBaseUrl) {
    return { ok: false, error: 'CIPP base URL must be a valid http(s) URL.' };
  }

  if (input.authType === 'api_client') {
    const clientId = String(input.clientId || '').trim();
    const clientSecret = String(input.clientSecret || '').trim();
    const directoryId = String(input.directoryId ?? input.tenantId ?? '').trim();
    if (!clientId) return { ok: false, error: 'CIPP Application (client) ID is required.' };
    if (!clientSecret) return { ok: false, error: 'CIPP client secret is required.' };
    if (!directoryId) return { ok: false, error: 'CIPP Tenant (directory) ID is required.' };
    return {
      ok: true,
      value: {
        authType: 'api_client',
        baseUrl: stripApiSuffix(normalizedBaseUrl),
        clientId,
        clientSecret,
        directoryId,
      },
    };
  }

  const apiToken = String(input.apiToken ?? input.apiKey ?? '').trim();
  if (!apiToken) {
    return { ok: false, error: 'CIPP API token is required.' };
  }
  return { ok: true, value: { authType: 'legacy_api_token', baseUrl: normalizedBaseUrl, apiToken } };
}

function eeUnavailableResult<T>(): EntraActionResult<T> {
  return {
    success: false,
    error: 'Microsoft Entra integration is only available in Enterprise Edition.',
  };
}

function isClientPortalUser(user: unknown): boolean {
  return (user as { user_type?: string } | undefined)?.user_type === 'client';
}

function entraRouteStatusError(status: number): string {
  if (status === 401 || status === 403) {
    return 'Permission denied: Cannot manage Microsoft Entra integration.';
  }

  if (status === 404) {
    return 'Microsoft Entra resource not found.';
  }

  if (status >= 400 && status < 500) {
    return 'Microsoft Entra request was invalid.';
  }

  return 'Microsoft Entra request failed. Please try again.';
}

async function callEeRoute<T>(params: {
  importFn: any;
  method: 'GET' | 'POST';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
}): Promise<EntraActionResult<T>> {
  if (!isEnterpriseEdition) {
    return eeUnavailableResult<T>();
  }

  try {
    const eeRouteModule =
      typeof params.importFn === 'function' ? await params.importFn() : params.importFn;

    if (!eeRouteModule) {
      return eeUnavailableResult<T>();
    }

    const routeHandler = eeRouteModule[params.method] as RouteHandler | undefined;

    if (!routeHandler) {
      return eeUnavailableResult<T>();
    }

    const url = new URL(`https://localhost/internal/entra/ee-route`);
    if (params.query) {
      for (const [key, value] of Object.entries(params.query)) {
        if (value === undefined || value === null) {
          continue;
        }
        url.searchParams.set(key, String(value));
      }
    }

    const request = new Request(url.toString(), {
      method: params.method,
      headers: { 'content-type': 'application/json' },
      body: params.body === undefined ? undefined : JSON.stringify(params.body),
    });

    const response = await routeHandler(request);
    const payload = (await response.json().catch(() => null)) as EntraRoutePayload<T> | null;

    if (payload?.success === true) {
      return {
        success: true,
        data: (payload.data ?? null) as T,
      };
    }

    const fallbackError =
      payload?.error || entraRouteStatusError(response.status);

    return {
      success: false,
      error: fallbackError,
      ...(typeof payload?.code === 'string' && payload.code ? { code: payload.code } : {}),
      ...(payload?.data !== undefined ? { data: payload.data } : {}),
    };
  } catch (error: unknown) {
    return {
      success: false,
      error: 'Microsoft Entra request failed. Please try again.',
    };
  }
}

export type EntraConnectionType = 'direct' | 'cipp';
export type EntraSyncScope = 'initial' | 'all-tenants' | 'single-client';
export type EntraDirectConnectState = {
  tenant: string;
  userId: string;
  nonce: string;
  timestamp: number;
  redirectUri: string;
  provider: 'microsoft';
  integration: 'entra';
  connectionType: 'direct';
};

export type EntraMappingPartitionCriteria = {
  version: 1;
  groupIds: string[];
  emailDomains: string[];
  upnSuffixes: string[];
  departments: string[];
  companyNames: string[];
};

export type EntraMappingPartitionCriteriaInput = {
  version: 1;
  groupIds?: readonly string[];
  emailDomains?: readonly string[];
  upnSuffixes?: readonly string[];
  departments?: readonly string[];
  companyNames?: readonly string[];
};

export type EntraConfirmMappingInput = {
  mappingId?: string | null;
  managedTenantId: string;
  clientId?: string | null;
  mappingState?: 'mapped' | 'create_new' | 'skip_for_now' | 'needs_review';
  confidenceScore?: number | null;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  expectedRevision?: number | null;
  revision?: number | null;
  clientPortalEntraProvisioningMode?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
};

export type EntraConfirmedMappingSummary = {
  mappingId: string;
  managedTenantId: string;
  clientId: string | null;
  mappingState: string;
  revision: number;
};

export type EntraConfirmMappingsResponse = {
  confirmedMappings: number;
  mappings?: EntraConfirmedMappingSummary[];
  initialSync?: {
    started: boolean;
    workflowId: string | null;
    runId: string | null;
    error: string | null;
  };
};

export type EntraConfirmedMappingFilter = {
  managedTenantId?: string;
  mappingId?: string;
  clientId?: string;
};

export type EntraUnmapLinkReconciliation =
  | 'deactivate_links_and_contacts'
  | 'retain_contacts_release_links';

export type EntraRemapLinkReconciliation =
  | 'transfer_to_target'
  | 'deactivate_links_and_contacts'
  | 'retain_contacts_release_links';

export type EntraMappingAffectedLink = {
  linkId: string;
  contactNameId: string;
  clientId: string;
  entraTenantId: string;
  entraObjectId: string;
  fullName: string | null;
  email: string | null;
  linkStatus: string;
};

export type EntraInspectMappingAffectedLinksResponse = {
  mappingId: string;
  managedTenantId: string;
  entraTenantId: string;
  clientId: string;
  revision: number;
  deactivateExcludedContacts: boolean | null;
  partitionCriteria: EntraMappingPartitionCriteria | null;
  siblingCount: number;
  affectedLinkCount: number;
  affectedLinks: EntraMappingAffectedLink[];
};

export type EntraMappingAmbiguousTransferCandidate = {
  contactNameId: string;
  clientId: string | null;
  email: string | null;
  fullName: string | null;
  isInactive: boolean;
};

export type EntraMappingAmbiguousTransferItem = {
  linkId: string;
  contactNameId: string;
  entraTenantId: string;
  entraObjectId: string;
  fullName: string | null;
  email: string | null;
  candidates: EntraMappingAmbiguousTransferCandidate[];
};

export type EntraUnmapMappingInput = {
  managedTenantId?: string;
  mappingId?: string;
  expectedRevision?: number | null;
  linkReconciliation?: EntraUnmapLinkReconciliation | null;
};

export type EntraRemapMappingInput = {
  managedTenantId?: string;
  mappingId?: string;
  targetClientId: string;
  expectedRevision?: number | null;
  linkReconciliation?: EntraRemapLinkReconciliation | null;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  clientPortalEntraProvisioningMode?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
};

export type EntraProposedPreflightMappingInput = {
  mappingId?: string | null;
  clientId: string;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  clientPortalEntraProvisioningMode?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
};

export type EntraClientPortalRoleOption = {
  roleName: string;
  description: string | null;
};

export type EntraStatusResponse = {
  status: string;
  connectionType: EntraConnectionType | null;
  lastDiscoveryAt: string | null;
  mappedTenantCount: number;
  pendingCreateTenantCount?: number;
  nextSyncIntervalMinutes: number | null;
  /** True once one real sync has completed — the switch from setup to console. */
  hasCompletedFirstSync?: boolean;
  availableConnectionTypes: EntraConnectionType[];
  lastValidatedAt: string | null;
  lastValidationError: Record<string, unknown> | null;
  connectionDetails?: {
    cippBaseUrl: string | null;
    /** Non-secret CIPP identity fields. The client secret and API key are never exposed. */
    cippAuthType?: 'api_client' | 'legacy_api_token' | null;
    cippClientId?: string | null;
    cippDirectoryId?: string | null;
    directTenantId: string | null;
    directCredentialSource: 'profile' | null;
    directProfileId: string | null;
    directProfileName: string | null;
    directProfileMissing: boolean;
  } | null;
  capabilities?: {
    sharedDirectoryWrites: boolean;
  };
  fieldSyncConfig?: EntraFieldSyncConfig;
};

export type EntraMappingPreviewResponse = {
  autoMatched: unknown[];
  fuzzyCandidates: unknown[];
  unmatched: unknown[];
};

export type EntraMappingGroupOption = {
  id: string;
  displayName: string | null;
  kind?: 'security' | 'microsoft365' | 'security_microsoft365';
  securityEnabled?: boolean;
};

export type EntraDirectValidationResponse = {
  valid: boolean;
  checkedAt: string;
  managedTenantSampleCount: number;
};

export type EntraCippValidationResponse = {
  valid: boolean;
  checkedAt: string;
  tenantCountSample: number;
  endpoint: string;
};

export type EntraSyncScheduleSettings = {
  syncEnabled: boolean;
  syncIntervalMinutes: number;
  updatedAt: string | null;
  /** False when Temporal was unreachable: the setting saved, the schedule lags. */
  scheduleApplied?: boolean;
  scheduleError?: string | null;
};

export type EntraConfirmedMapping = {
  mappingId?: string;
  managedTenantId: string;
  entraTenantId: string;
  clientId: string;
  clientName: string | null;
  displayName: string | null;
  primaryDomain: string | null;
  mappingState?: 'mapped' | 'needs_review' | 'skipped' | 'skip_for_now' | 'unmapped';
  revision?: number;
  partitionCriteria?: EntraMappingPartitionCriteria | null;
  deactivateExcludedContacts?: boolean | null;
  clientPortalEntraProvisioningMode?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
  /** Raw count from the latest tenant discovery. */
  sourceUserCount: number;
  /** Latest successful sync count, falling back to discovery before one exists. */
  userCount: number;
  userCountSource: 'sync' | 'discovery';
  userCountObservedAt: string | null;
  lastSyncedAt: string | null;
  lastRunStatus: string | null;
};

export type EntraPreflightBucketId =
  | 'create'
  | 'link'
  | 'needs_decision'
  | 'conflict'
  | 'dismissed'
  | 'no_change'
  | 'mark_inactive';

export type EntraPreflightIdentity = {
  bucket: EntraPreflightBucketId;
  reason?:
    | 'excluded_by_filter'
    | 'disabled_upstream'
    | 'deleted_upstream'
    | 'ownership_conflict'
    | 'transferred_out';
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
  coManagedSeatConsequences?: Array<'withdraw_invitation' | 'revoke_seat'>;
};

export type EntraPreflightGroupRef = {
  id: string;
  displayName: string | null;
};

export type EntraPreflightMatchedCriteria = {
  legacyUnrestricted: boolean;
  groups: EntraPreflightGroupRef[];
  mailDomains: string[];
  upnSuffixes: string[];
  departments: string[];
  companyNames: string[];
};

export type EntraPreflightPortalConsequence = {
  sourceAccessRevoked: boolean;
  sourcePendingInvitationsRevoked: number;
  sourcePortalMode?: 'disabled' | 'built_in' | 'workflow_managed';
  destinationPolicyMode?: 'disabled' | 'built_in' | 'workflow_managed';
  destinationOutcome?: 'enable' | 'deny' | 'workflow_managed' | 'disabled' | 'unknown';
  destinationEntitlementGroupName?: string | null;
  destinationDefaultRoleName?: string | null;
};

export type EntraPreflightIdentitySample = {
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
};

export type EntraPreflightJoinSample = EntraPreflightIdentitySample & {
  action: 'create' | 'link' | 'return';
};

export type EntraPreflightTransferSample = EntraPreflightIdentitySample & {
  direction: 'incoming' | 'outgoing';
  fromClientId: string;
  fromClientName: string | null;
  toClientId: string;
  toClientName: string | null;
  sourceOutcome: 'deactivate' | 'retain';
  destinationOutcome: 'create' | 'link' | 'ambiguous' | 'blocked';
  blockedMessage?: string | null;
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: Array<'withdraw_invitation' | 'revoke_seat'>;
  legacyCoManagedSeatReviewCount?: number;
};

export type EntraPreflightExclusionSample = EntraPreflightIdentitySample & {
  outcome: 'deactivate' | 'retain';
  exclusionReason: string;
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: Array<'withdraw_invitation' | 'revoke_seat'>;
  legacyCoManagedSeatReviewCount?: number;
};

export type EntraPreflightDepartureSample = EntraPreflightIdentitySample & {
  departureReason: 'disabled' | 'deleted';
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: Array<'withdraw_invitation' | 'revoke_seat'>;
  legacyCoManagedSeatReviewCount?: number;
};

export type EntraPreflightCompetingOwner = {
  clientId: string;
  clientName: string | null;
  mappingId: string;
  matchedCriteria: EntraPreflightMatchedCriteria;
};

export type EntraPreflightAmbiguousSample = EntraPreflightIdentitySample & {
  kind: 'multiple_email_matches' | 'ownership_conflict' | 'email_owned_by_other_client';
  priorOwnerClientId?: string | null;
  priorOwnerClientName?: string | null;
  competingOwners?: EntraPreflightCompetingOwner[];
};

export type EntraPreflightUnassignedSample = EntraPreflightIdentitySample & {
  unassignedReason: 'excluded' | 'no_matching_rule';
  exclusionReason: string;
};

export type EntraPreflightDeferredSample = EntraPreflightIdentitySample & {
  reason: string;
  reasons: string[];
  missingFacts: string[];
  affectedClientNames: string[];
};

export type EntraPreflightCategory<T> = {
  count: number;
  samples: T[];
};

export type EntraPreflightClientGroup = {
  clientId: string;
  clientName: string | null;
  mappingId: string;
  directoryDisplayName: string | null;
  primaryDomain: string | null;
  deactivateExcludedContacts: boolean;
  totalIdentities: number;
  joins: EntraPreflightCategory<EntraPreflightJoinSample> & {
    createdCount: number;
    linkedCount: number;
    returnedCount: number;
  };
  updates: EntraPreflightCategory<EntraPreflightIdentitySample>;
  transfers: EntraPreflightCategory<EntraPreflightTransferSample> & {
    incomingCount: number;
    outgoingCount: number;
  };
  exclusions: EntraPreflightCategory<EntraPreflightExclusionSample> & {
    deactivatedCount: number;
    retainedCount: number;
  };
  departures: EntraPreflightCategory<EntraPreflightDepartureSample> & {
    disabledCount: number;
    deletedCount: number;
  };
  unchanged: EntraPreflightCategory<EntraPreflightIdentitySample>;
  /** Email held at another client, review item already dismissed: skipped, not waiting for a decision. */
  dismissed?: EntraPreflightCategory<EntraPreflightIdentitySample>;
  ambiguous: EntraPreflightCategory<EntraPreflightAmbiguousSample> & {
    localMatchCount: number;
    ownershipConflictCount: number;
    emailConflictCount: number;
  };
};

export type EntraPreflightCoManagedSeatConsequenceItem = {
  action: 'withdraw_invitation' | 'revoke_seat';
  assignmentId: string;
  arrangementId: string;
  clientId: string;
  clientName?: string | null;
  contactNameId: string;
  currentState: 'invited' | 'active';
  transitionKind: 'transfer' | 'departure' | 'exclusion';
  reason: 'transferred_out' | 'disabled_upstream' | 'deleted_upstream' | 'excluded_by_filter';
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
};

export type EntraPreflightCoManagedSeatConsequenceSummary = {
  withdrawInvitationCount: number;
  revokeSeatCount: number;
  total: number;
  items: EntraPreflightCoManagedSeatConsequenceItem[];
};

export type EntraPreflightLegacyCoManagedSeatReviewItem = {
  action: 'manual_review_legacy_seat';
  assignmentId: string;
  arrangementId: string;
  clientId: string;
  clientName?: string | null;
  currentState: 'invited' | 'active';
  triggerKind: 'departure' | 'transfer' | 'exclusion' | 'overlap' | 'join' | 'return';
  matchedEmail: string;
  matchedSignal: 'user_email' | 'invitation_email' | 'user_and_invitation_email';
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
};

export type EntraPreflightLegacyCoManagedSeatReviewSummary = {
  count: number;
  items: EntraPreflightLegacyCoManagedSeatReviewItem[];
};

export type EntraPreflightDirectoryPreview = {
  managedTenantId: string;
  directoryDisplayName: string | null;
  primaryDomain: string | null;
  isSharedDirectory: boolean;
  selectedClientId: string;
  totalDirectoryIdentities?: number;
  snapshotComplete: boolean;
  snapshotIncompleteReasons: string[];
  clients: EntraPreflightClientGroup[];
  transfers: EntraPreflightCategory<EntraPreflightTransferSample>;
  unassigned: EntraPreflightCategory<EntraPreflightUnassignedSample> & {
    byReason: Record<string, number>;
  };
  ownershipConflicts: EntraPreflightCategory<EntraPreflightAmbiguousSample>;
  deferred: EntraPreflightCategory<EntraPreflightDeferredSample>;
  coManagedSeatConsequences: EntraPreflightCoManagedSeatConsequenceSummary;
  legacyCoManagedSeatReviews: EntraPreflightLegacyCoManagedSeatReviewSummary;
};

export type EntraPreflightResponse = {
  runId: string;
  managedTenantId: string;
  clientId: string;
  checkedAt: string;
  totalIdentities: number;
  excludedByReason: Record<string, number>;
  unknownFieldCounts: { userType: number; assignedLicenseCount: number };
  warnings: string[];
  excludedContactsOutOfScope?: number;
  counters: {
    created: number;
    linked: number;
    updated: number;
    ambiguous: number;
    conflict: number;
    inactivated: number;
  };
  buckets: Array<{
    bucket: EntraPreflightBucketId;
    count: number;
    samples: EntraPreflightIdentity[];
  }>;
  coManagedSeatConsequences?: EntraPreflightCoManagedSeatConsequenceSummary;
  legacyCoManagedSeatReviews?: EntraPreflightLegacyCoManagedSeatReviewSummary;
  directoryPreview?: EntraPreflightDirectoryPreview;
};

export type EntraSyncHistoryRun = {
  runId: string;
  status: string;
  runType: string;
  startedAt: string;
  completedAt: string | null;
  totalTenants: number;
  processedTenants: number;
  succeededTenants: number;
  failedTenants: number;
  /** A preflight: it classified identities and wrote nothing. */
  isDryRun?: boolean;
  scopeManagedTenantId?: string | null;
  scopeClientId?: string | null;
};

export type EntraSyncHistoryResponse = {
  runs: EntraSyncHistoryRun[];
};

/** One user's failure (or field notice) within a client's sync. Display fields only. */
// LEVERAGE: pattern entra-user-issue-shape — same issue DTO declared in server sync/types.ts, temporal types/entra-sync.ts and integrations entraActions.ts; no shared package spans the workflow sandbox, server and UI
export type EntraSyncRunUserIssue = {
  severity: 'failure' | 'notice';
  stage: 'match' | 'link' | 'create';
  entraObjectId: string;
  userPrincipalName: string | null;
  displayName: string | null;
  contactNameId?: string | null;
  field?: 'phone_numbers';
  message: string;
};

/** What one run did to one client. */
export type EntraSyncRunTenantResult = {
  managedTenantId: string | null;
  clientId: string | null;
  status: string;
  created: number;
  linked: number;
  updated: number;
  ambiguous: number;
  inactivated: number;
  failed?: number;
  userIssues?: EntraSyncRunUserIssue[];
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
};

export type EntraSyncRunDetail = {
  run: {
    runId: string;
    status: string;
    runType: string;
    startedAt: string;
    completedAt: string | null;
    totalTenants: number;
    processedTenants: number;
    succeededTenants: number;
    failedTenants: number;
    summary: Record<string, unknown>;
  } | null;
  tenantResults: EntraSyncRunTenantResult[];
};

export type EntraReconciliationQueueCompetingOwner = {
  mappingId: string;
  clientId: string;
  clientName: string | null;
  matchedCriteria: EntraPreflightMatchedCriteria;
};

export type EntraReconciliationQueuePriorOwner = {
  linkId: string;
  clientId: string;
  clientName: string | null;
  contactNameId: string;
  isActive: boolean;
};

export type EntraReconciliationQueueItem = {
  queueItemId: string;
  managedTenantId: string | null;
  clientId: string | null;
  clientName?: string | null;
  directoryDisplayName?: string | null;
  directoryPrimaryDomain?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName: string | null;
  displayName: string | null;
  email: string | null;
  candidateContacts: Array<Record<string, unknown>>;
  payload?: Record<string, unknown>;
  reason?: string;
  /**
   * For `email_owned_by_other_client`: the contact (and client) that already holds the address.
   * `visible: false` when the signed-in user may not read that contact or its client; the server
   * then sends nothing that names either.
   */
  owner?:
    | {
        visible: true;
        contactNameId: string;
        fullName: string;
        clientId: string | null;
        clientName: string | null;
        kind: 'primary' | 'additional';
        isInactive: boolean;
      }
    | { visible: false }
    | null;
  competingOwners?: EntraReconciliationQueueCompetingOwner[];
  priorOwner?: EntraReconciliationQueuePriorOwner | null;
  groupDisplayNames?: Record<string, string>;
  status: string;
  createdAt: string;
};

export type EntraIncompleteReconciliationItem = {
  effectId: string;
  transitionId: string | null;
  transitionKind: 'join' | 'same_owner' | 'transfer' | 'exclusion' | 'departure' | 'return' | 'overlap';
  linkId: string | null;
  linkStatus: string | null;
  linkIsActive: boolean | null;
  managedTenantId: string | null;
  directoryDisplayName?: string | null;
  directoryPrimaryDomain?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  personDisplayName?: string | null;
  personEmail?: string | null;
  phase: 'block' | 'enable';
  effectType: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  lastErrorCode: string | null;
  sourceClientId: string | null;
  sourceClientName: string | null;
  destinationClientId: string | null;
  destinationClientName: string | null;
  sourceContactNameId: string | null;
  destinationContactNameId: string | null;
  snapshotId: string | null;
  snapshotRevision: string | null;
  syncRunId: string | null;
  payload: Record<string, unknown>;
  blockedByIncompleteBlockPhase: boolean;
  exhausted: boolean;
  manualReviewRequired: boolean;
  nextAttemptAt: string | null;
  lastAttemptedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type EntraReconciliationQueueResponse = {
  items: EntraReconciliationQueueItem[];
  incompleteReconciliations?: EntraIncompleteReconciliationItem[];
};

export type EntraQueueResolutionResponse = {
  queueItemId: string;
  contactNameId: string;
};

export type EntraFieldSyncConfig = {
  displayName: boolean;
  email: boolean;
  phone: boolean;
  role: boolean;
  upn: boolean;
  /**
   * Mark a contact inactive when its Microsoft account is disabled. This has
   * always happened; it was simply unconditional and unnamed in the UI, which
   * made it the one destructive-feeling behaviour nobody had agreed to. It
   * defaults on to preserve today's behaviour, and can now be turned off.
   */
  markInactiveWhenDisabled: boolean;
};

const DEFAULT_ENTRA_FIELD_SYNC_CONFIG: EntraFieldSyncConfig = {
  displayName: false,
  email: false,
  phone: false,
  role: false,
  upn: false,
  markInactiveWhenDisabled: true,
};

const ENTRA_FIELD_SYNC_ALIASES: Record<keyof EntraFieldSyncConfig, string[]> = {
  displayName: ['displayName', 'display_name', 'fullName', 'full_name'],
  email: ['email', 'mail'],
  phone: ['phone', 'phoneNumber', 'phone_number', 'mobilePhone', 'mobile_phone'],
  role: ['role', 'jobTitle', 'job_title'],
  upn: ['upn', 'userPrincipalName', 'user_principal_name'],
  markInactiveWhenDisabled: ['markInactiveWhenDisabled', 'mark_inactive_when_disabled'],
};

function isTruthyFlagValue(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function normalizeEntraFieldSyncConfig(input: unknown): EntraFieldSyncConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ...DEFAULT_ENTRA_FIELD_SYNC_CONFIG };
  }

  const source = input as Record<string, unknown>;
  const normalized = { ...DEFAULT_ENTRA_FIELD_SYNC_CONFIG };
  (Object.keys(ENTRA_FIELD_SYNC_ALIASES) as Array<keyof EntraFieldSyncConfig>).forEach((key) => {
    const aliases = ENTRA_FIELD_SYNC_ALIASES[key];
    const present = aliases.find((alias) => source[alias] !== undefined);
    if (present === undefined) {
      // Absent means "keep the default", which matters for the inactivation
      // rule: settings rows written before it existed must keep behaving as
      // they did, not silently switch it off.
      return;
    }
    normalized[key] = aliases.some((alias) => isTruthyFlagValue(source[alias]));
  });
  return normalized;
}

async function getTenantFieldSyncConfig(tenant: string): Promise<EntraFieldSyncConfig> {
  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenant).table('entra_sync_settings')
    .first(['field_sync_config']);
  return normalizeEntraFieldSyncConfig(row?.field_sync_config);
}

export const initiateEntraDirectOAuth = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const resolverModule = await import('@enterprise/lib/integrations/entra/auth/microsoftCredentialResolver');
  const credentials = await resolverModule.resolveMicrosoftCredentialsForTenant(tenant);
  if (!credentials) {
    return { success: false, error: 'Select the Microsoft app registration to use for Entra, then reconnect.' } as const;
  }

  // Initiating OAuth is not connecting. The operator has not consented yet, the
  // probe has not run, and either can still fail or be cancelled — at which
  // point they are back on the Entra screen with whatever connection they had.
  // Retiring the CIPP credentials here would have already broken it. The stale
  // credentials are cleared by the callback, after the swap to Direct commits.
  const secretProvider = await getSecretProviderInstance();
  const redirectUri = await resolveEntraCallbackUrl(secretProvider);
  // Signed, expiring, single-use state bound to tenant, initiating user, client
  // id and redirect URI. The callback derives the redirect URI server-side.
  const signedState = await issueEntraDirectOAuthState({
    tenant,
    userId: String((user as { user_id?: string } | undefined)?.user_id || ''),
    clientId: credentials.clientId,
    redirectUri,
  });
  const statePayload: EntraDirectConnectState = {
    tenant,
    userId: String((user as { user_id?: string } | undefined)?.user_id || ''),
    nonce: generateNonce(),
    timestamp: Date.now(),
    redirectUri,
    provider: 'microsoft',
    integration: 'entra',
    connectionType: 'direct',
  };

  const { ENTRA_DIRECT_DELEGATED_SCOPES } = await import(
    '@enterprise/lib/integrations/entra/auth/directScopes'
  );

  const authUrl = generateMicrosoftAuthUrl(
    credentials.clientId,
    redirectUri,
    statePayload as any,
    [...ENTRA_DIRECT_DELEGATED_SCOPES],
    'common',
    signedState
  );

  return {
    success: true,
    data: {
      authUrl,
      state: signedState,
    },
  } as const;
});

export const getEntraIntegrationStatus = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  const routeResult = await callEeRoute<EntraStatusResponse>({
    importFn: routes.route,
    method: 'GET',
  });

  if (!routeResult.success) {
    return routeResult;
  }

  const fieldSyncConfig = await getTenantFieldSyncConfig(tenant);
  return {
    success: true,
    data: {
      ...routeResult.data,
      fieldSyncConfig,
    },
  } as const;
});

export const updateEntraFieldSyncConfig = withAuth(async (
  user,
  { tenant },
  input: EntraFieldSyncConfig
) => {
  if (!isEnterpriseEdition) {
    return eeUnavailableResult<EntraFieldSyncConfig>();
  }

  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const normalizedConfig = normalizeEntraFieldSyncConfig(input);
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const now = new Date().toISOString();

  await db.table('entra_sync_settings')
    .insert({
      tenant,
      field_sync_config: knex.raw('?::jsonb', [JSON.stringify(normalizedConfig)]),
      updated_at: now,
    })
    .onConflict('tenant')
    .merge({
      field_sync_config: knex.raw('?::jsonb', [JSON.stringify(normalizedConfig)]),
      updated_at: now,
    });

  return {
    success: true,
    data: normalizedConfig,
  } as const;
});

export type EntraUserFilterActionConfig = { version: 1; memberUsersOnly: boolean; licensedUsersOnly: boolean; includeGroupIds: string[]; excludeGroupIds: string[]; exclusionPatterns: string[]; deactivateExcludedContacts: boolean; importSharedMailboxes: boolean };
type EntraManagedTenantUserFilterData = { defaults: EntraUserFilterActionConfig; override: Partial<EntraUserFilterActionConfig> | null; effective: EntraUserFilterActionConfig };

export const getEntraUserFilterDefaults = withAuth(async (user, { tenant }) => {
  if (!isEnterpriseEdition) return eeUnavailableResult<EntraUserFilterActionConfig>();
  if (isClientPortalUser(user) || !(await hasPermission(user as any, 'system_settings', 'read'))) return { success: false, error: 'Forbidden' } as const;
  const result = await callEeRoute<{ config: EntraUserFilterActionConfig }>({ importFn: routes.userFilterDefaultsRoute, method: 'GET' });
  return result.success ? { success: true, data: (result.data as { config: EntraUserFilterActionConfig }).config } as const : result;
});

export const updateEntraUserFilterDefaults = withAuth(async (user, { tenant }, config: EntraUserFilterActionConfig) => {
  if (!isEnterpriseEdition) return eeUnavailableResult<EntraUserFilterActionConfig>();
  if (isClientPortalUser(user) || !(await hasPermission(user as any, 'system_settings', 'update'))) return { success: false, error: 'Forbidden' } as const;
  const result = await callEeRoute<{ config: EntraUserFilterActionConfig }>({ importFn: routes.userFilterDefaultsRoute, method: 'POST', body: { config } });
  return result.success ? { success: true, data: result.data.config } as const : result;
});

export const getEntraManagedTenantUserFilter = withAuth(async (user, { tenant }, input: { managedTenantId: string }) => {
  if (!isEnterpriseEdition) return eeUnavailableResult<EntraManagedTenantUserFilterData>();
  if (isClientPortalUser(user) || !(await hasPermission(user as any, 'system_settings', 'read'))) return { success: false, error: 'Forbidden' } as const;
  return callEeRoute<EntraManagedTenantUserFilterData>({ importFn: routes.managedUserFilterRoute, method: 'GET', query: { managedTenantId: input.managedTenantId } });
});

export const updateEntraManagedTenantUserFilter = withAuth(async (user, { tenant }, input: { managedTenantId: string; override: Partial<EntraUserFilterActionConfig> | null }) => {
  if (!isEnterpriseEdition) return eeUnavailableResult<EntraManagedTenantUserFilterData>();
  if (isClientPortalUser(user) || !(await hasPermission(user as any, 'system_settings', 'update'))) return { success: false, error: 'Forbidden' } as const;
  return callEeRoute<EntraManagedTenantUserFilterData>({ importFn: routes.managedUserFilterRoute, method: 'POST', body: input });
});

export const connectEntraIntegration = withAuth(async (
  user,
  { tenant },
  input: { connectionType: EntraConnectionType }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  await clearStaleCredentialsForConnectionType(tenant, input.connectionType);

  return callEeRoute<{ status: string; connectionType: EntraConnectionType }>({
    importFn: routes.connectRoute,
    method: 'POST',
    body: input,
  });
});

/**
 * Test a candidate CIPP credential without saving it. This is the same probe
 * connectEntraCipp runs before persisting, exposed on its own so the connect
 * dialog can offer Test separately from Save: an operator can find out the
 * host or key is wrong without committing anything, and Save stays disabled
 * until a test has passed.
 */
export const testEntraCippCredentials = withAuth(async (
  user,
  _ctx,
  input: EntraCippCredentialInput
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const normalized = normalizeCippInput(input);
  if (normalized.ok === false) {
    return { success: false, error: normalized.error } as const;
  }
  const candidate = normalized.value;
  const normalizedBaseUrl = candidate.baseUrl;

  const { isFailedCippProbe, probeCippCredentials } = await import(
    '@enterprise/lib/integrations/entra/providers/cipp/cippProbe'
  );

  const probe = await probeCippCredentials(candidate);

  if (isFailedCippProbe(probe)) {
    return {
      success: false,
      error: probe.error || 'Unable to validate the CIPP connection.',
      // The classification (no secret) lets the dialog title the failure.
      code: probe.code,
      // For an unreachable host: DNS, refused, timeout, TLS or network.
      cause: probe.cause,
    } as const;
  }

  return {
    success: true,
    data: {
      valid: true as const,
      checkedAt: probe.checkedAt,
      tenantCountSample: probe.tenantCountSample,
      baseUrl: normalizedBaseUrl,
    },
  } as const;
});

export const connectEntraCipp = withAuth(async (
  user,
  { tenant },
  input: EntraCippCredentialInput
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const normalized = normalizeCippInput(input);
  if (normalized.ok === false) {
    return { success: false, error: normalized.error } as const;
  }
  const candidate = normalized.value;
  const normalizedBaseUrl = candidate.baseUrl;

  // Validate before persisting anything, and validate without side effects: the
  // probe takes the candidate credential as an argument, so nothing is written
  // to the secret store or to the connection row until CIPP has accepted it. A
  // failed connect must leave no trace — neither a staged credential, nor a row
  // claiming status 'connected', nor a validation_failed stamp on whatever
  // connection the tenant already had working.
  const { isFailedCippProbe, probeCippCredentials } = await import(
    '@enterprise/lib/integrations/entra/providers/cipp/cippProbe'
  );

  const probe = await probeCippCredentials(candidate);

  if (isFailedCippProbe(probe)) {
    return {
      success: false,
      error: probe.error || 'Unable to validate the CIPP connection.',
      // The classification (no secret) lets the dialog title the failure.
      code: probe.code,
      // For an unreachable host: DNS, refused, timeout, TLS or network.
      cause: probe.cause,
    } as const;
  }

  const cippSecretStore = await import('@enterprise/lib/integrations/entra/providers/cipp/cippSecretStore');

  // The new row's token_secret_ref has to resolve to something, so the
  // credential is written before the swap — but there is one slot per tenant,
  // so writing it overwrites whatever CIPP connection the tenant already had.
  // Hold the predecessor: if the swap fails, it goes back, and the tenant is
  // left on the connection it came in with rather than on a row pointing at a
  // credential we replaced.
  const previousCredentials = await cippSecretStore
    .getEntraCippCredentials(tenant)
    .catch(() => null);

  await cippSecretStore.saveEntraCippCredentials(tenant, candidate);

  const { knex } = await createTenantKnex();
  const userId = String((user as { user_id?: string } | undefined)?.user_id || '');

  // Retiring the old connection and recording the new one is one swap, not two
  // writes: a failure between them would leave the tenant disconnected from a
  // connection that still works.
  try {
    await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const now = trx.fn.now();

      await db.table('entra_partner_connections')
        .where({ is_active: true })
        .update({
          is_active: false,
          status: 'disconnected',
          disconnected_at: now,
          updated_at: now,
          updated_by: userId || null,
        });

      await db.table('entra_partner_connections').insert({
        tenant,
        connection_type: 'cipp',
        status: 'connected',
        is_active: true,
        cipp_base_url: normalizedBaseUrl,
        token_secret_ref: 'entra_cipp',
        connected_at: now,
        disconnected_at: null,
        last_validated_at: now,
        last_validation_error: trx.raw(`'{}'::jsonb`),
        created_by: userId || null,
        updated_by: userId || null,
        created_at: now,
        updated_at: now,
      });
    });
  } catch (error: unknown) {
    console.error('[Entra] Failed to record the CIPP connection; rolling the credential back', error);

    if (previousCredentials) {
      await cippSecretStore.saveEntraCippCredentials(tenant, previousCredentials).catch(() => undefined);
    } else {
      await cippSecretStore.clearEntraCippCredentials(tenant).catch(() => undefined);
    }

    return {
      success: false,
      error: 'Unable to record the CIPP connection. Your previous connection was left in place.',
    } as const;
  }

  // Only now is the Direct token set stale. Until the swap committed, it was
  // still backing the tenant's active connection, and a failed connect had to
  // leave it working.
  await clearStaleCredentialsForConnectionType(tenant, 'cipp');

  return {
    success: true,
    data: {
      status: 'connected',
      connectionType: 'cipp' as const,
      baseUrl: normalizedBaseUrl,
    },
  } as const;
});

export const validateEntraDirectConnection = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to validate Entra integration' } as const;
  }

  return callEeRoute<EntraDirectValidationResponse>({
    importFn: routes.validateDirectRoute,
    method: 'POST',
  });
});

export const validateEntraCippConnection = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to validate Entra integration' } as const;
  }

  return callEeRoute<EntraCippValidationResponse>({
    importFn: routes.validateCippRoute,
    method: 'POST',
  });
});

export const disconnectEntraIntegration = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  return callEeRoute<{ status: string }>({
    importFn: routes.disconnectRoute,
    method: 'POST',
  });
});

export const getEntraSyncRunHistory = withAuth(async (user, { tenant }, limit: number = 10) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 10;
  return callEeRoute<EntraSyncHistoryResponse>({
    importFn: routes.syncRunsRoute,
    method: 'GET',
    query: { limit: safeLimit },
  }).then((result) => {
    if (!result.success) {
      return result;
    }

    const payload = result.data || { runs: [] };
    const runs = Array.isArray((payload as any).runs) ? (payload as any).runs : [];
    return {
      success: true,
      data: {
        runs: runs.slice(0, safeLimit),
      },
    } as const;
  });
});

/**
 * One run in detail: what it did to each client.
 *
 * The history list carries tenant counts only, which is enough to say a run
 * failed and not enough to say what it changed. The overview needs the second
 * thing — "1,842 linked, 18 created, 4 made inactive" is the answer to "did
 * last night's sync do anything alarming?".
 */
export const getEntraSyncRunDetail = withAuth(async (user, _ctx, runId: string) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  const safeRunId = String(runId || '').trim();
  if (!safeRunId) {
    return { success: false, error: 'A run id is required.' } as const;
  }

  return callEeRoute<EntraSyncRunDetail>({
    importFn: routes.syncRunsRoute,
    method: 'GET',
    query: { runId: safeRunId },
  });
});

export type EntraSyncWorkerEvidence = 'available' | 'none' | 'unknown';

/**
 * Whether anything is polling the queue a sync lands on.
 *
 * startEntraSync only proves Temporal accepted the workflow. When no worker
 * polls tenant-workflows (a worker that died inside a still-"healthy" pod,
 * issue #3408) the run sits queued and no entra_sync_runs row ever appears, so
 * a page following it would otherwise see "not found" for half an hour.
 * Read-only: it describes the task queue and nothing else. `unknown` means
 * the question could not be answered, not that the worker is missing.
 */
export const getEntraSyncWorkerAvailability = withAuth(async (user) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  try {
    const { probeTemporalReadiness } = await import(
      '@enterprise/lib/integrations/entra/diagnostics/temporalReadiness'
    );
    const readiness = await probeTemporalReadiness();
    const workerEvidence: EntraSyncWorkerEvidence = readiness.reachable
      ? readiness.workerEvidence
      : 'unknown';
    return {
      success: true,
      data: { workerEvidence, taskQueue: readiness.taskQueue || null },
    } as const;
  } catch {
    return {
      success: true,
      data: { workerEvidence: 'unknown' as EntraSyncWorkerEvidence, taskQueue: null },
    } as const;
  }
});

export const getEntraReconciliationQueue = withAuth(async (user, { tenant }, limit: number = 50) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }


  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
  return callEeRoute<EntraReconciliationQueueResponse>({
    importFn: routes.reconciliationQueueRoute,
    method: 'GET',
    query: { limit: safeLimit },
  });
});

export const resolveEntraQueueToExisting = withAuth(async (
  user,
  { tenant },
  input: { queueItemId: string; contactNameId: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to resolve queue items' } as const;
  }


  return callEeRoute<EntraQueueResolutionResponse>({
    importFn: routes.resolveExistingRoute,
    method: 'POST',
    body: input,
  });
});

export const resolveEntraQueueToNew = withAuth(async (
  user,
  { tenant },
  input: { queueItemId: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to resolve queue items' } as const;
  }


  return callEeRoute<EntraQueueResolutionResponse>({
    importFn: routes.resolveNewRoute,
    method: 'POST',
    body: input,
  });
});

/**
 * Dismiss an ambiguous match. The queue could only ever grow before, which is
 * why nobody opened it; a dismissal is recorded with actor, time and reason
 * rather than deleting the row.
 */
export const dismissEntraQueueItem = withAuth(async (
  user,
  _ctx,
  input: { queueItemId: string; reason?: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to resolve queue items' } as const;
  }

  return callEeRoute<{ queueItemId: string; status: string }>({
    importFn: routes.dismissQueueItemRoute,
    method: 'POST',
    body: input,
  });
});

export const discoverEntraManagedTenants = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  return callEeRoute<{ discoveredTenantCount: number; discoveredTenants: unknown[] }>({
    importFn: routes.discoveryRoute,
    method: 'POST',
  });
});

export const getEntraMappingPreview = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  return callEeRoute<EntraMappingPreviewResponse>({
    importFn: routes.mappingsPreviewRoute,
    method: 'GET',
  });
});

export const listEntraMappingGroups = withAuth(async (
  user,
  { tenant },
  input: {
    managedTenantId: string;
    scope?: 'entitlement' | 'partition';
    includeMicrosoft365?: boolean;
  }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  const managedTenantId = String(input.managedTenantId || '').trim();
  if (!managedTenantId) {
    return { success: false, error: 'managedTenantId is required.' } as const;
  }

  return callEeRoute<{ groups: EntraMappingGroupOption[] }>({
    importFn: routes.mappingsGroupsRoute,
    method: 'GET',
    query: {
      managedTenantId,
      scope: input.scope,
      includeMicrosoft365: input.includeMicrosoft365,
    },
  });
});

export const confirmEntraMappings = withAuth(async (
  user,
  { tenant },
  input: {
    mappings: Array<EntraConfirmMappingInput | Record<string, unknown>>;
    startInitialSync?: boolean;
  }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const requestsClientCreation = input.mappings.some((mapping) => {
    const raw = mapping as Record<string, unknown>;
    const state = raw.mappingState ?? raw.mapping_state;
    return state === 'create_new';
  });
  if (requestsClientCreation) {
    const canCreateClient = await hasPermission(user as any, 'client', 'create');
    if (!canCreateClient) {
      return { success: false, error: 'Forbidden: insufficient permissions to create clients' } as const;
    }
  }

  const confirmResult = await callEeRoute<EntraConfirmMappingsResponse>({
    importFn: routes.mappingsConfirmRoute,
    method: 'POST',
    body: { mappings: input.mappings },
  });

  if ('error' in confirmResult) {
    return confirmResult;
  }

  if (!input.startInitialSync || (confirmResult.data?.confirmedMappings || 0) === 0) {
    return confirmResult;
  }

  const workflowClient = await import('@enterprise/lib/integrations/entra/entraWorkflowClient');
  const workflowStart = await workflowClient.startEntraInitialSyncWorkflow({
    tenantId: tenant,
    actor: { userId: (user as { user_id?: string } | undefined)?.user_id },
    startImmediately: true,
  });

  return {
    success: true,
    data: {
      ...confirmResult.data,
      initialSync: {
        started: workflowStart.available,
        workflowId: workflowStart.workflowId || null,
        runId: workflowStart.runId || null,
        error: workflowStart.error || null,
      },
    },
  } as const;
});

export const skipEntraTenantMapping = withAuth(async (
  user,
  { tenant },
  input: { managedTenantId: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const managedTenantId = String(input.managedTenantId || '').trim();
  if (!managedTenantId) {
    return { success: false, error: 'managedTenantId is required.' } as const;
  }

  const { knex } = await createTenantKnex();
  const now = knex.fn.now();
  const userId = String((user as { user_id?: string } | undefined)?.user_id || '') || null;

  await knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);

    await db.table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: managedTenantId,
        is_active: true,
      })
      .update({
        is_active: false,
        updated_at: now,
      });

    await db.table('entra_client_tenant_mappings').insert({
      tenant,
      managed_tenant_id: managedTenantId,
      client_id: null,
      mapping_state: 'skip_for_now',
      confidence_score: null,
      is_active: true,
      decided_by: userId,
      decided_at: now,
      created_at: now,
      updated_at: now,
    });
  });

  return {
    success: true,
    data: {
      managedTenantId,
      mappingState: 'skip_for_now',
    },
  } as const;
});

export const importEntraTenantAsClient = withAuth(async (
  user,
  { tenant },
  input: { managedTenantId: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const { knex } = await createTenantKnex();

  const managedTenant = await tenantDb(knex, tenant).table('entra_managed_tenants')
    .where({ managed_tenant_id: input.managedTenantId })
    .first(['display_name', 'primary_domain']);

  if (!managedTenant) {
    return { success: false, error: 'Managed tenant not found' } as const;
  }

  const newClientResult = await createIntegrationClient(
    {
      client_name: managedTenant.display_name || 'Imported Entra Tenant',
      url: managedTenant.primary_domain || undefined,
    } as any
  );

  if ('error' in newClientResult && newClientResult.error) {
    return { success: false, error: newClientResult.error } as const;
  }

  if (!newClientResult.success || !newClientResult.data) {
    return { success: false, error: 'Failed to create client.' } as const;
  }

  const newClientId = newClientResult.data.client_id;
  if (!newClientId) {
    return { success: false, error: 'Failed to extract created client ID' } as const;
  }

  // Chain into the existing remap functionality to map the new Client ID over to the Tenant mapping
  const remapResult = await remapEntraTenant({
    managedTenantId: input.managedTenantId,
    targetClientId: newClientId,
  });

  if ('error' in remapResult && remapResult.error) {
    return { success: false, error: `Client created but mapping failed: ${remapResult.error}` } as const;
  }

  return { success: true, data: { clientId: newClientId, managedTenantId: input.managedTenantId } } as const;
});

export const inspectEntraMappingAffectedLinks = withAuth(async (
  user,
  _ctx,
  input: { mappingId: string; managedTenantId?: string }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  const mappingId = String(input.mappingId || '').trim();
  if (!mappingId) {
    return { success: false, error: 'mappingId is required.' } as const;
  }

  return callEeRoute<EntraInspectMappingAffectedLinksResponse>({
    importFn: routes.mappingsUnmapRoute,
    method: 'POST',
    body: {
      mappingId,
      managedTenantId: input.managedTenantId?.trim() || undefined,
      inspectOnly: true,
    },
  });
});

export const listEntraClientPortalRoles = withAuth(async (user, { tenant }) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  if (!isEnterpriseEdition) {
    return eeUnavailableResult<{ roles: EntraClientPortalRoleOption[] }>();
  }

  const { knex } = await createTenantKnex();
  const rows = (await tenantDb(knex, tenant)
    .table('roles')
    .where({ client: true })
    .orderBy('role_name', 'asc')
    .select(['role_name', 'description'])) as Array<{
    role_name?: string | null;
    description?: string | null;
  }>;

  return {
    success: true,
    data: {
      roles: rows
        .map((row) => ({
          roleName: String(row.role_name || '').trim(),
          description: row.description ? String(row.description) : null,
        }))
        .filter((row) => row.roleName.length > 0),
    },
  } as const;
});

export const unmapEntraTenant = withAuth(async (
  user,
  { tenant },
  input: EntraUnmapMappingInput
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  return callEeRoute<{
    mappingId?: string;
    managedTenantId: string;
    status: string;
    remainingActiveMappingCount?: number;
  }>({
    importFn: routes.mappingsUnmapRoute,
    method: 'POST',
    body: input,
  });
});

export const remapEntraTenant = withAuth(async (
  user,
  { tenant },
  input: EntraRemapMappingInput
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  return callEeRoute<{
    retiredMappingId?: string;
    mappingId?: string;
    managedTenantId: string;
    targetClientId: string;
    status: string;
  }>({
    importFn: routes.mappingsRemapRoute,
    method: 'POST',
    body: input,
  });
});

/**
 * The confirmed tenant-to-client mappings, named. Read-gated: it exposes client
 * names and directory sizes, not credentials.
 */
/**
 * Whether the current user may start an Entra sync.
 *
 * The per-client "Sync Entra Now" control rendered for anyone who could see the
 * client, while the server requires system_settings:update — so a technician
 * pressed a visible button and got a Forbidden toast. The UI asks first now.
 */
export const canManageEntraIntegration = withAuth(async (user, _ctx) => {
  if (isClientPortalUser(user)) {
    return false;
  }

  return hasPermission(user as any, 'system_settings', 'update');
});

export const getEntraSyncSchedule = withAuth(async (user, _ctx) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  return callEeRoute<EntraSyncScheduleSettings>({
    importFn: routes.scheduleRoute,
    method: 'GET',
  });
});

/**
 * Turn automatic sync on or off and set its cadence. The settings row has
 * existed since phase 1 and nothing ever wrote it, which is why the schedule
 * was unsettable and Pause did not exist.
 */
export const saveEntraSyncSchedule = withAuth(async (
  user,
  _ctx,
  input: { syncEnabled: boolean; syncIntervalMinutes: number }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  return callEeRoute<EntraSyncScheduleSettings>({
    importFn: routes.scheduleRoute,
    method: 'POST',
    body: input,
  });
});

export const getEntraConfirmedMappings = withAuth(async (
  user,
  _ctx,
  filter?: EntraConfirmedMappingFilter
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canRead = await hasPermission(user as any, 'system_settings', 'read');
  if (!canRead) {
    return { success: false, error: 'Forbidden: insufficient permissions to view Entra integration' } as const;
  }

  const query =
    filter && (filter.managedTenantId || filter.mappingId || filter.clientId)
      ? {
          managedTenantId: filter.managedTenantId?.trim() || undefined,
          mappingId: filter.mappingId?.trim() || undefined,
          clientId: filter.clientId?.trim() || undefined,
        }
      : undefined;

  return callEeRoute<{ mappings: EntraConfirmedMapping[] }>({
    importFn: routes.mappingsRoute,
    method: 'GET',
    ...(query ? { query } : {}),
  });
});

/**
 * Preview what a sync would do to one mapped client, without doing any of it.
 *
 * The preview runs the real reconciliation with writes disabled, so its counts
 * are the counts the following sync will report on unchanged data. It is an
 * update-gated action because it reads the customer directory and records an
 * audit row, even though it changes no contact.
 */
export const runEntraPreflight = withAuth(async (
  user,
  _ctx,
  input: {
    managedTenantId?: string;
    clientId?: string;
    sampleLimit?: number;
    /** Preview these rules instead of the stored ones. */
    fieldSyncConfig?: EntraFieldSyncConfig;
    /** Preview pending user-import filter rules without saving them. */
    userFilterConfig?: EntraUserFilterActionConfig;
    /** Preview unsaved/proposed sibling mappings for a managed directory. */
    proposedMappings?: EntraProposedPreflightMappingInput[];
  }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  if (!input.managedTenantId && !input.clientId) {
    return { success: false, error: 'A preflight needs a mapped tenant or client to preview.' } as const;
  }

  return callEeRoute<EntraPreflightResponse>({
    importFn: routes.syncPreflightRoute,
    method: 'POST',
    body: {
      managedTenantId: input.managedTenantId,
      clientId: input.clientId,
      sampleLimit: input.sampleLimit,
      fieldSyncConfig: input.fieldSyncConfig,
      userFilterConfig: input.userFilterConfig,
      ...(input.proposedMappings ? { proposedMappings: input.proposedMappings } : {}),
    },
  });
});

export const startEntraSync = withAuth(async (
  user,
  { tenant },
  input: {
    scope: EntraSyncScope;
    clientId?: string;
    managedTenantId?: string;
    mappingId?: string;
  }
) => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' } as const;
  }

  const canUpdate = await hasPermission(user as any, 'system_settings', 'update');
  if (!canUpdate) {
    return { success: false, error: 'Forbidden: insufficient permissions to configure Entra integration' } as const;
  }

  if (!isEnterpriseEdition) {
    return {
      success: false,
      error: 'Microsoft Entra integration is only available in Enterprise Edition.',
    } as const;
  }

  if (input.scope === 'all-tenants') {
    const workflowClient = await import('@enterprise/lib/integrations/entra/entraWorkflowClient');
    const workflowStart = await workflowClient.startEntraAllTenantsSyncWorkflow({
      tenantId: tenant,
      actor: { userId: (user as { user_id?: string } | undefined)?.user_id },
      trigger: 'manual',
    });

    return {
      success: true,
      data: {
        accepted: workflowStart.available,
        scope: input.scope,
        runId: workflowStart.runId || null,
        workflowId: workflowStart.workflowId || null,
        error: workflowStart.error || null,
      },
    } as const;
  }

  if (input.scope === 'initial') {
    const workflowClient = await import('@enterprise/lib/integrations/entra/entraWorkflowClient');
    const workflowStart = await workflowClient.startEntraInitialSyncWorkflow({
      tenantId: tenant,
      actor: { userId: (user as { user_id?: string } | undefined)?.user_id },
      startImmediately: true,
    });

    return {
      success: true,
      data: {
        accepted: workflowStart.available,
        scope: input.scope,
        runId: workflowStart.runId || null,
        workflowId: workflowStart.workflowId || null,
        error: workflowStart.error || null,
      },
    } as const;
  }

  if (input.scope === 'single-client') {
    const clientId = String(input.clientId || '').trim();
    if (!clientId) {
      return { success: false, error: 'clientId is required for single-client sync.' } as const;
    }

    const mappingIdFilter = String(input.mappingId || '').trim();
    const managedTenantIdFilter = String(input.managedTenantId || '').trim();

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);
    const mappingQuery = db.table('entra_client_tenant_mappings as m');
    db.tenantJoin(mappingQuery, 'entra_managed_tenants as t', 'm.managed_tenant_id', 't.managed_tenant_id');

    const whereClause: Record<string, unknown> = {
      'm.client_id': clientId,
      'm.is_active': true,
      'm.mapping_state': 'mapped',
    };
    if (mappingIdFilter) {
      whereClause['m.mapping_id'] = mappingIdFilter;
    }
    if (managedTenantIdFilter) {
      whereClause['m.managed_tenant_id'] = managedTenantIdFilter;
    }

    const mapping = await mappingQuery
      .where(whereClause)
      .first(['m.managed_tenant_id']);

    if (!mapping?.managed_tenant_id) {
      return { success: false, error: 'No active Entra mapping exists for this client.' } as const;
    }

    const workflowClient = await import('@enterprise/lib/integrations/entra/entraWorkflowClient');
    const workflowStart = await workflowClient.startEntraTenantSyncWorkflow({
      tenantId: tenant,
      managedTenantId: String(mapping.managed_tenant_id),
      clientId,
      actor: { userId: (user as { user_id?: string } | undefined)?.user_id },
    });

    return {
      success: true,
      data: {
        accepted: workflowStart.available,
        scope: input.scope,
        runId: workflowStart.runId || null,
        workflowId: workflowStart.workflowId || null,
        error: workflowStart.error || null,
      },
    } as const;
  }

  return callEeRoute<{ accepted: boolean; scope: EntraSyncScope; runId: string | null }>({
    importFn: routes.syncRoute,
    method: 'POST',
    body: input,
  });
});
