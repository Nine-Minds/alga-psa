import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import {
  MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
  resolveEffectiveMicrosoftProviderAccountId,
} from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import { hashPassword } from '@alga-psa/core/encryption';
import {
  assertClientPortalContactAvailable,
  lockClientPortalMutations,
  resolveInitialPortalRoleId,
  setUserRoles,
  syncContactClientAdminFlagsForUserLinkChange,
  tenantDb,
  withTransaction,
} from '@alga-psa/db';
import {
  OAuthAccountLinkConflictError,
  upsertOAuthAccountLink,
} from '@ee/lib/auth/oauthAccountLinks';
import { normalizeEntraId } from '../ownership/criteria';
import type {
  EntraPortalConflictType,
  queueEntraPortalConflictWithDb as QueueEntraPortalConflictWithDbFn,
} from '../reconciliationQueueService';
import {
  normalizeEntitlementMembershipMode,
  normalizeWorkspaceProvisioningMode,
  resolveEffectiveDefaultRoleName,
  resolveMappingClientPortalPolicy,
  type ResolvedMappingClientPortalPolicy,
} from './clientPortalEntitlementResolution';
import {
  clearBillingProfileRestrictionsInTrx,
  evaluateClientPortalProvisioningEligibility,
  isReleasedTransferredOutPortalUser,
  revokeClientPortalUserSessionsInTrx,
  type ClientPortalProvisioningResult,
} from './clientPortalProvisioning';
export { revokeClientPortalUserSessionsInTrx };
import type { EntraSyncUser } from './types';
import {
  publishWorkflowManagedPortalProvisioningEvent,
  type WorkflowManagedPortalEventType,
} from './workflowManagedProvisioning';
import type {
  EntraPersistedTransitionEffect,
  EntraPlannedTransitionEffect,
  EntraTransitionEffectExecuteContext,
  EntraTransitionEffectHandler,
  EntraTransitionEffectPhase,
  EntraTransitionEffectPlanContext,
} from './transitionEffectsLedger';

/**
 * Effect type identifier for reconciling client-portal sessions, roles,
 * billing-profile restrictions, and destination entitlement on Entra lifecycle
 * transitions (Slice S10 — F034, T013).
 */
export const ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE =
  'client_portal_access_reconciliation' as const;

export interface EntraPortalTransitionUserSnapshot {
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly userPrincipalName: string | null;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly givenName: string | null;
  readonly surname: string | null;
  readonly accountEnabled: boolean;
  readonly mailboxKind: 'shared' | null;
  readonly clientPortalEntitlement?: {
    readonly groupId: string | null;
    readonly membershipMode: 'direct' | 'transitive';
    readonly isMember: boolean | null;
  };
}

export interface VerifiedSourcePortalUser {
  readonly userId: string;
  readonly email: string | null;
  readonly contactId: string | null;
  readonly isInactive: boolean;
  readonly metadata: Record<string, unknown>;
}

export interface EntraClientPortalBlockResult {
  readonly matchedUserIds: string[];
  readonly sessionsRevoked: number;
  readonly ottsCleared: number;
  readonly passwordResetTokensInvalidated: number;
  readonly invitationsRevoked: number;
  readonly billingProfilesCleared: number;
  readonly workflowEventPublished: WorkflowManagedPortalEventType | null;
  readonly workflowEventPublishError?: string;
}

export interface ResolveMappingPortalPolicyScope {
  readonly requireActive?: boolean;
  readonly expectedClientId?: string | null;
  readonly expectedManagedTenantId?: string | null;
}

export interface EntraClientPortalEnableResult {
  readonly outcome: 'enabled' | 'denied' | 'workflow_published' | 'skipped_conflict';
  readonly userId?: string;
  readonly reboundExistingUser?: boolean;
  readonly billingProfilesCleared?: number;
  readonly reason?: string;
  readonly conflictReason?: ClientPortalProvisioningResult['reason'];
  readonly workflowEventPublished?: WorkflowManagedPortalEventType | null;
}

export interface EntraClientPortalTransitionEffectDeps {
  readonly revokeAllSessionsForUser?: (
    tenantId: string,
    userId: string,
    trx: Knex.Transaction
  ) => Promise<number>;
  readonly findSourcePortalUsers?: typeof findVerifiedSourcePortalUsersForContact;
  readonly hasSourcePortalCleanupWork?: typeof hasPendingSourcePortalCleanupInTrx;
  readonly resolveMappingPortalPolicy?: typeof resolveMappingPortalPolicyInTrx;
  readonly publishWorkflowManagedPortalEvent?: typeof publishWorkflowManagedPortalProvisioningEvent;
  readonly queuePortalConflict?: typeof QueueEntraPortalConflictWithDbFn;
}

type EntraPortalMetadata = {
  managed?: boolean;
  clientId?: string | null;
  mappingId?: string | null;
  managedTenantId?: string | null;
  entraTenantId?: string | null;
  entraObjectId?: string | null;
  entitlementSource?: {
    type?: string;
    groupId?: string | null;
    membershipMode?: string | null;
  };
  lifecycle?: {
    state?: string;
    owner?: string;
    reason?: string;
    updatedAt?: string;
  } | null;
  [key: string]: unknown;
};

function normalizeOptionalId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parsePortalMetadata(raw: unknown): EntraPortalMetadata {
  return parseObject(raw) as EntraPortalMetadata;
}

async function createUnusablePasswordHash(): Promise<string> {
  return hashPassword(`entra-sso:${randomBytes(32).toString('hex')}`);
}

export function buildPortalTransitionUserSnapshot(
  user: Pick<
    EntraSyncUser,
    | 'entraTenantId'
    | 'entraObjectId'
    | 'userPrincipalName'
    | 'email'
    | 'displayName'
    | 'givenName'
    | 'surname'
    | 'accountEnabled'
    | 'mailboxKind'
    | 'clientPortalEntitlement'
  >
): EntraPortalTransitionUserSnapshot {
  return {
    entraTenantId: user.entraTenantId,
    entraObjectId: user.entraObjectId,
    userPrincipalName: user.userPrincipalName ?? null,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    givenName: user.givenName ?? null,
    surname: user.surname ?? null,
    accountEnabled: Boolean(user.accountEnabled),
    mailboxKind: user.mailboxKind === 'shared' ? 'shared' : null,
    ...(user.clientPortalEntitlement
      ? {
          clientPortalEntitlement: {
            groupId: user.clientPortalEntitlement.groupId ?? null,
            membershipMode: normalizeEntitlementMembershipMode(
              user.clientPortalEntitlement.membershipMode
            ),
            isMember:
              typeof user.clientPortalEntitlement.isMember === 'boolean'
                ? user.clientPortalEntitlement.isMember
                : null,
          },
        }
      : {}),
  };
}

function parseUserSnapshot(
  raw: unknown,
  fallback: { entraTenantId: string; entraObjectId: string }
): EntraPortalTransitionUserSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const entraTenantId =
    normalizeOptionalId(obj.entraTenantId) ?? normalizeOptionalId(fallback.entraTenantId);
  const entraObjectId =
    normalizeOptionalId(obj.entraObjectId) ?? normalizeOptionalId(fallback.entraObjectId);
  if (!entraTenantId || !entraObjectId) {
    return null;
  }

  const rawEnt =
    obj.clientPortalEntitlement &&
    typeof obj.clientPortalEntitlement === 'object' &&
    !Array.isArray(obj.clientPortalEntitlement)
      ? (obj.clientPortalEntitlement as Record<string, unknown>)
      : null;

  return {
    entraTenantId,
    entraObjectId,
    userPrincipalName: normalizeOptionalId(obj.userPrincipalName),
    email: normalizeOptionalId(obj.email),
    displayName: normalizeOptionalId(obj.displayName),
    givenName: normalizeOptionalId(obj.givenName),
    surname: normalizeOptionalId(obj.surname),
    accountEnabled: obj.accountEnabled === undefined ? true : Boolean(obj.accountEnabled),
    mailboxKind: obj.mailboxKind === 'shared' ? 'shared' : null,
    ...(rawEnt
      ? {
          clientPortalEntitlement: {
            groupId: normalizeOptionalId(rawEnt.groupId),
            membershipMode: normalizeEntitlementMembershipMode(rawEnt.membershipMode),
            isMember: typeof rawEnt.isMember === 'boolean' ? rawEnt.isMember : null,
          },
        }
      : {}),
  };
}

function parseResolvedPortalPolicy(raw: unknown): ResolvedMappingClientPortalPolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.provisioningMode;
  if (mode !== 'disabled' && mode !== 'built_in' && mode !== 'workflow_managed') {
    return null;
  }
  const override = obj.provisioningModeOverride;
  return {
    provisioningMode: mode,
    provisioningModeOverride:
      override === 'disabled' ||
      override === 'built_in' ||
      override === 'workflow_managed' ||
      override === 'inherit'
        ? override
        : mode,
    entitlementGroupId: normalizeOptionalId(obj.entitlementGroupId),
    entitlementMembershipMode: normalizeEntitlementMembershipMode(obj.entitlementMembershipMode),
    defaultRoleName: resolveEffectiveDefaultRoleName(obj.defaultRoleName, null),
    defaultRoleNameOverride: normalizeOptionalId(obj.defaultRoleNameOverride),
    workflowTarget: normalizeOptionalId(obj.workflowTarget),
    workflowConfig:
      obj.workflowConfig &&
      typeof obj.workflowConfig === 'object' &&
      !Array.isArray(obj.workflowConfig)
        ? { ...(obj.workflowConfig as Record<string, unknown>) }
        : null,
  };
}

function toEntraSyncUser(
  snapshot: EntraPortalTransitionUserSnapshot,
  entitlementOverride?: {
    groupId: string | null;
    membershipMode: 'direct' | 'transitive';
    isMember: boolean | null;
  }
): EntraSyncUser {
  return {
    entraTenantId: snapshot.entraTenantId,
    entraObjectId: snapshot.entraObjectId,
    userPrincipalName: snapshot.userPrincipalName,
    email: snapshot.email,
    displayName: snapshot.displayName,
    givenName: snapshot.givenName,
    surname: snapshot.surname,
    accountEnabled: snapshot.accountEnabled,
    mailboxKind: snapshot.mailboxKind,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    ...(entitlementOverride
      ? { clientPortalEntitlement: entitlementOverride }
      : snapshot.clientPortalEntitlement
        ? { clientPortalEntitlement: { ...snapshot.clientPortalEntitlement } }
        : {}),
    raw: {},
  };
}

/**
 * Determines whether a planned Entra lifecycle transition requires source
 * client-portal invalidation (phase `'block'`).
 *
 * Triggering matrix:
 *   - `transfer`: ALWAYS (even when `sourceDeactivated === false`)
 *   - `departure`: ONLY when `sourceDeactivated === true`
 *   - `exclusion`: ONLY when `sourceDeactivated === true` (never retained exclusions)
 *   - Never on `join`, `same_owner`, `return`, or missing `(sourceClientId, sourceContactNameId)`.
 */
export function doesEntraTransitionRequirePortalBlock(
  context: Pick<
    EntraTransitionEffectPlanContext,
    'transitionKind' | 'sourceClientId' | 'sourceContactNameId' | 'sourceDeactivated'
  >
): boolean {
  const sourceClientId = normalizeOptionalId(context.sourceClientId);
  const sourceContactNameId = normalizeOptionalId(context.sourceContactNameId);
  if (!sourceClientId || !sourceContactNameId) {
    return false;
  }

  switch (context.transitionKind) {
    case 'transfer':
      return true;
    case 'departure':
    case 'exclusion':
      return context.sourceDeactivated === true;
    case 'join':
    case 'same_owner':
    case 'return':
    default:
      return false;
  }
}

/**
 * Determines whether a planned Entra transfer carries destination portal
 * evaluation facts that require phase `'enable'` work.
 *
 * Only plans `'enable'` on `transfer` with concrete destination
 * `(destinationClientId, destinationContactNameId, destinationMappingId)` and
 * resolved destination portal policy + evaluated user facts indicating actual
 * destination portal provisioning or workflow event work (preventing spurious
 * ledger rows on non-portal or disabled-destination contacts).
 */
export function doesEntraTransitionRequirePortalEnable(
  context: Pick<
    EntraTransitionEffectPlanContext,
    | 'transitionKind'
    | 'entraTenantId'
    | 'entraObjectId'
    | 'destinationClientId'
    | 'destinationContactNameId'
    | 'destinationMappingId'
    | 'metadata'
  >,
  resolvedDestinationPolicy?: ResolvedMappingClientPortalPolicy | null
): boolean {
  if (context.transitionKind !== 'transfer') {
    return false;
  }
  const destClientId = normalizeOptionalId(context.destinationClientId);
  const destContactId = normalizeOptionalId(context.destinationContactNameId);
  const destMappingId = normalizeOptionalId(context.destinationMappingId);
  if (!destClientId || !destContactId || !destMappingId) {
    return false;
  }

  const destPolicy =
    resolvedDestinationPolicy ??
    parseResolvedPortalPolicy(context.metadata?.destinationPortalPolicy);
  if (!destPolicy || destPolicy.provisioningMode === 'disabled') {
    return false;
  }

  const userSnapshot = parseUserSnapshot(context.metadata?.user, {
    entraTenantId: context.entraTenantId,
    entraObjectId: context.entraObjectId,
  });
  if (!userSnapshot || userSnapshot.mailboxKind === 'shared') {
    return false;
  }

  const hasIdentity = Boolean(userSnapshot.email || userSnapshot.userPrincipalName);
  if (!hasIdentity) {
    return false;
  }

  if (destPolicy.provisioningMode === 'workflow_managed') {
    return Boolean(destPolicy.entitlementGroupId);
  }

  // `built_in`: only plan an enable row when destination entitlement is evaluated and eligible.
  if (!destPolicy.entitlementGroupId) {
    return false;
  }
  const entitlement = userSnapshot.clientPortalEntitlement;
  if (!entitlement) {
    return false;
  }
  const normalizedPolicyGroup = normalizeEntraId(destPolicy.entitlementGroupId);
  const normalizedUserGroup = normalizeEntraId(entitlement.groupId);
  const groupMatches =
    normalizedPolicyGroup !== null &&
    normalizedUserGroup === normalizedPolicyGroup &&
    entitlement.membershipMode === destPolicy.entitlementMembershipMode;
  const syncUser = toEntraSyncUser(userSnapshot, {
    groupId: destPolicy.entitlementGroupId,
    membershipMode: destPolicy.entitlementMembershipMode,
    isMember: groupMatches ? entitlement.isMember : null,
  });
  const eligibility = evaluateClientPortalProvisioningEligibility(syncUser, {
    provisioningMode: 'built_in',
    groupId: destPolicy.entitlementGroupId,
    membershipMode: destPolicy.entitlementMembershipMode,
  });
  return eligibility.eligible;
}

/**
 * Builds a deterministic dedupe key scoped to transition and phase so retries
 * deduplicate via `ON CONFLICT (tenant, dedupe_key) DO NOTHING`.
 */
export function buildEntraClientPortalEffectDedupeKey(
  context: Pick<
    EntraTransitionEffectPlanContext,
    | 'transitionId'
    | 'transitionKind'
    | 'entraTenantId'
    | 'entraObjectId'
    | 'sourceClientId'
    | 'sourceContactNameId'
    | 'destinationClientId'
    | 'destinationContactNameId'
    | 'syncRunId'
    | 'metadata'
  >,
  phase: EntraTransitionEffectPhase
): string {
  const entraTenant =
    normalizeEntraId(context.entraTenantId) ?? context.entraTenantId.trim().toLowerCase();
  const entraObject =
    normalizeEntraId(context.entraObjectId) ?? context.entraObjectId.trim().toLowerCase();
  const sourceClient = normalizeOptionalId(context.sourceClientId) ?? '';
  const sourceContact = normalizeOptionalId(context.sourceContactNameId) ?? '';
  const syncRunId = normalizeOptionalId(context.syncRunId) ?? '';

  if (phase === 'block' && context.metadata?.legacySyncRunReplay === true && syncRunId) {
    return [
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      'block',
      'legacy_sync_run',
      syncRunId,
      context.transitionKind,
      entraTenant,
      entraObject,
      sourceClient,
      sourceContact,
    ].join(':');
  }

  const transitionId = normalizeOptionalId(context.transitionId);
  if (transitionId) {
    return `${ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE}:${phase}:transition:${transitionId}`;
  }

  if (phase === 'enable') {
    const destClient = normalizeOptionalId(context.destinationClientId) ?? '';
    const destContact = normalizeOptionalId(context.destinationContactNameId) ?? '';
    return [
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      'enable',
      context.transitionKind,
      entraTenant,
      entraObject,
      sourceClient,
      sourceContact,
      destClient,
      destContact,
    ].join(':');
  }

  return [
    ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
    'block',
    context.transitionKind,
    entraTenant,
    entraObject,
    sourceClient,
    sourceContact,
  ].join(':');
}

/**
 * Strictly read-only (`ACCESS SHARE` only) lookup of verified source client
 * portal user(s) scoped to `(tenantId, sourceClientId, sourceContactNameId)`
 * and/or verified Entra provenance for `sourceClientId`.
 *
 * - Strictly `user_type = 'client'`; never touches internal technicians or service users.
 * - Never matches by email alone.
 * - Never matches a user whose metadata or contact belongs to another client or Entra identity.
 */
export async function findVerifiedSourcePortalUsersForContact(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    sourceClientId: string;
    sourceContactNameId: string;
    entraTenantId: string;
    entraObjectId: string;
    includeReleasedTransferUsers?: boolean;
  }
): Promise<VerifiedSourcePortalUser[]> {
  const sourceClientId = normalizeOptionalId(params.sourceClientId);
  const sourceContactNameId = normalizeOptionalId(params.sourceContactNameId);
  const normalizedEntraTenantId = normalizeEntraId(params.entraTenantId);
  const normalizedEntraObjectId = normalizeEntraId(params.entraObjectId);

  if (!sourceClientId || !sourceContactNameId) {
    return [];
  }

  const db = tenantDb(conn, params.tenantId);

  const byContactQuery = db
    .table('users as u')
    .where({
      'u.user_type': 'client',
      'u.contact_id': sourceContactNameId,
      'c.client_id': sourceClientId,
    })
    .select({
      user_id: 'u.user_id',
      email: 'u.email',
      contact_id: 'u.contact_id',
      is_inactive: 'u.is_inactive',
      client_portal_entra_metadata: 'u.client_portal_entra_metadata',
    });
  db.tenantJoin(byContactQuery, 'contacts as c', 'c.contact_name_id', 'u.contact_id', {
    rootTenantColumn: 'u.tenant',
  });

  const byContactRows = (await byContactQuery) as Array<Record<string, unknown>>;

  let byProvenanceRows: Array<Record<string, unknown>> = [];
  if (normalizedEntraTenantId && normalizedEntraObjectId) {
    const includeReleased = Boolean(params.includeReleasedTransferUsers);
    const provQuery = db
      .table('users as u')
      .where({ 'u.user_type': 'client' })
      .andWhereRaw("u.client_portal_entra_metadata->>'managed' = 'true'")
      .andWhereRaw("lower(u.client_portal_entra_metadata->>'entraTenantId') = ?", [
        normalizedEntraTenantId,
      ])
      .andWhereRaw("lower(u.client_portal_entra_metadata->>'entraObjectId') = ?", [
        normalizedEntraObjectId,
      ])
      .andWhereRaw(
        `(
          (
            COALESCE(u.client_portal_entra_metadata->>'clientId', '') = ?
            AND (
              u.contact_id IS NULL
              OR u.contact_id::text = ?
              OR EXISTS (
                SELECT 1 FROM contacts c
                WHERE c.tenant = u.tenant
                  AND c.contact_name_id = u.contact_id
                  AND c.client_id::text = ?
              )
            )
          )
          OR (
            COALESCE(u.client_portal_entra_metadata->>'clientId', '') = ''
            AND u.contact_id::text = ?
          )
          ${
            includeReleased
              ? `OR (
            u.is_inactive = true
            AND u.contact_id IS NULL
            AND COALESCE(u.client_portal_entra_metadata->>'clientId', '') = ''
            AND u.client_portal_entra_metadata->'lifecycle'->>'state' = 'deactivated'
            AND u.client_portal_entra_metadata->'lifecycle'->>'owner' = 'entra_sync'
            AND u.client_portal_entra_metadata->'lifecycle'->>'reason' = 'transferred_out'
          )`
              : ''
          }
        )`,
        [sourceClientId, sourceContactNameId, sourceClientId, sourceContactNameId]
      )
      .select({
        user_id: 'u.user_id',
        email: 'u.email',
        contact_id: 'u.contact_id',
        is_inactive: 'u.is_inactive',
        client_portal_entra_metadata: 'u.client_portal_entra_metadata',
      });

    byProvenanceRows = (await provQuery) as Array<Record<string, unknown>>;
  }

  const byUserId = new Map<string, VerifiedSourcePortalUser>();
  for (const row of [
    ...(Array.isArray(byContactRows) ? byContactRows : []),
    ...(Array.isArray(byProvenanceRows) ? byProvenanceRows : []),
  ]) {
    const userId = normalizeOptionalId(row?.user_id);
    if (!userId || byUserId.has(userId)) {
      continue;
    }

    const metadata = parsePortalMetadata(row.client_portal_entra_metadata);
    const metaClientId = normalizeOptionalId(metadata.clientId);
    if (metaClientId && metaClientId !== sourceClientId) {
      continue;
    }
    const metaEntraObjectId = normalizeEntraId(
      typeof metadata.entraObjectId === 'string' ? metadata.entraObjectId : null
    );
    if (metaEntraObjectId && normalizedEntraObjectId && metaEntraObjectId !== normalizedEntraObjectId) {
      continue;
    }
    const metaEntraTenantId = normalizeEntraId(
      typeof metadata.entraTenantId === 'string' ? metadata.entraTenantId : null
    );
    if (metaEntraTenantId && normalizedEntraTenantId && metaEntraTenantId !== normalizedEntraTenantId) {
      continue;
    }

    byUserId.set(userId, {
      userId,
      email: normalizeOptionalId(row.email),
      contactId: normalizeOptionalId(row.contact_id),
      isInactive: Boolean(row.is_inactive),
      metadata,
    });
  }

  return Array.from(byUserId.values()).sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  );
}

/**
 * Filters verified source portal users according to the source mapping's portal
 * provisioning mode and transition kind:
 *
 * - On `transfer` (A -> B): ALWAYS includes all verified source Client A portal
 *   users (both Entra-managed and manually invited) because the identity has
 *   changed client owners and must lose stale Client A access (PRD §6, §7).
 * - On `departure` / `exclusion` when `sourcePortalPolicy?.provisioningMode === 'disabled'`:
 *   excludes manually invited users (`metadata.managed !== true`) so disabling
 *   Entra portal provisioning protects manually managed accounts that nothing
 *   in Entra sync will restore on return, while still revoking any previously
 *   Entra-managed (`metadata.managed === true`) accounts.
 */
export function filterSourcePortalUsersForTransitionPolicy(
  users: readonly VerifiedSourcePortalUser[],
  params: {
    transitionKind: 'transfer' | 'departure' | 'exclusion';
    sourcePortalPolicy?: ResolvedMappingClientPortalPolicy | null;
  }
): VerifiedSourcePortalUser[] {
  if (
    params.transitionKind !== 'transfer' &&
    params.sourcePortalPolicy?.provisioningMode === 'disabled'
  ) {
    return users.filter((user) => user.metadata.managed === true);
  }
  return [...users];
}

/**
 * Strictly read-only (`ACCESS SHARE` only) precheck for `planInTrx` to decide
 * whether any matched verified source portal user (or pending source contact
 * invitation) still has active access, live sessions, unconsumed OTTs,
 * unexpired password-reset tokens, unexpired unused portal invitations,
 * assigned roles, or (on `transfer` only) stale source contact/client
 * attachment or source billing-profile rows.
 */
export async function hasPendingSourcePortalCleanupInTrx(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    sourceClientId: string;
    sourceContactNameId?: string | null;
    users: readonly VerifiedSourcePortalUser[];
    transitionKind?: 'transfer' | 'departure' | 'exclusion';
  }
): Promise<boolean> {
  const isTransfer = (params.transitionKind ?? 'transfer') === 'transfer';
  const db = tenantDb(conn, params.tenantId);
  const nowExpr: Knex.Raw | string =
    typeof conn.fn?.now === 'function'
      ? conn.fn.now()
      : new Date().toISOString();

  if (params.users.some((u) => !u.isInactive)) {
    return true;
  }
  if (
    isTransfer &&
    params.users.some(
      (u) =>
        u.contactId !== null ||
        normalizeOptionalId(u.metadata.clientId) === params.sourceClientId
    )
  ) {
    return true;
  }

  const sourceContactNameId = normalizeOptionalId(params.sourceContactNameId);
  if (sourceContactNameId) {
    const openInvitation = await db
      .table('portal_invitations')
      .where({ contact_id: sourceContactNameId })
      .whereNull('used_at')
      .where('expires_at', '>', nowExpr)
      .first(['invitation_id']);
    if (openInvitation?.invitation_id) {
      return true;
    }
  }

  if (params.users.length === 0) {
    return false;
  }

  const userIds = params.users.map((u) => u.userId);

  const liveSession = await db
    .table('sessions')
    .whereIn('user_id', userIds)
    .whereNull('revoked_at')
    .first(['session_id']);
  if (liveSession?.session_id) {
    return true;
  }

  const unconsumedOtt = await db
    .table('portal_domain_session_otts')
    .whereIn('user_id', userIds)
    .whereNull('consumed_at')
    .first(['id']);
  if (unconsumedOtt?.id) {
    return true;
  }

  const openResetToken = await db
    .table('password_reset_tokens')
    .whereIn('user_id', userIds)
    .whereNull('used_at')
    .where('expires_at', '>', nowExpr)
    .first(['token_id']);
  if (openResetToken?.token_id) {
    return true;
  }

  const existingRole = await db
    .table('user_roles')
    .whereIn('user_id', userIds)
    .first(['role_id']);
  if (existingRole?.role_id) {
    return true;
  }

  if (!isTransfer) {
    // Same-client departures and exclusions intentionally preserve
    // `client_portal_user_billing_profiles` rows so returning users keep their
    // profile restrictions instead of widening to unrestricted access.
    return false;
  }

  const profileQuery = db
    .table('client_portal_user_billing_profiles as access')
    .whereIn('access.user_id', userIds)
    .where({ 'p.client_id': params.sourceClientId })
    .first(['access.billing_profile_id']);
  db.tenantJoin(
    profileQuery,
    'client_billing_profiles as p',
    'p.billing_profile_id',
    'access.billing_profile_id',
    { rootTenantColumn: 'access.tenant' }
  );
  const existingProfile = await profileQuery;
  return Boolean(existingProfile?.billing_profile_id);
}

/**
 * Strictly read-only (`ACCESS SHARE` only) lookup of a mapping's effective
 * client-portal policy from `entra_client_tenant_mappings` and `tenant_settings`.
 *
 * When `scope` is provided, verifies that the live mapping row is active
 * (`is_active = true`) and still targets the expected `client_id` and
 * `managed_tenant_id`, returning `null` if the mapping was deactivated or retargeted.
 */
export async function resolveMappingPortalPolicyInTrx(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  mappingId: string | null | undefined,
  scope?: ResolveMappingPortalPolicyScope
): Promise<ResolvedMappingClientPortalPolicy | null> {
  const normalizedMappingId = normalizeOptionalId(mappingId);
  if (!normalizedMappingId) {
    return null;
  }

  const expectedClientId = normalizeOptionalId(scope?.expectedClientId);
  const expectedManagedTenantId = normalizeOptionalId(scope?.expectedManagedTenantId);

  const db = tenantDb(conn, tenantId);
  const whereClause: Record<string, unknown> = {
    mapping_id: normalizedMappingId,
    ...(scope?.requireActive ? { is_active: true } : {}),
    ...(expectedClientId ? { client_id: expectedClientId } : {}),
    ...(expectedManagedTenantId ? { managed_tenant_id: expectedManagedTenantId } : {}),
  };

  const [mappingRow, tenantSettingsRow] = await Promise.all([
    db
      .table('entra_client_tenant_mappings')
      .where(whereClause)
      .first([
        'is_active',
        'client_id',
        'managed_tenant_id',
        'client_portal_entra_provisioning_mode',
        'client_portal_entitlement_group_id',
        'client_portal_entitlement_membership_mode',
        'client_portal_default_role_name',
        'client_portal_workflow_target',
        'client_portal_workflow_config',
      ]),
    Promise.resolve(db.table('tenant_settings').first(['settings'])).catch(() => undefined),
  ]);

  if (!mappingRow) {
    return null;
  }

  if (scope?.requireActive && mappingRow.is_active === false) {
    return null;
  }
  if (
    expectedClientId &&
    mappingRow.client_id !== undefined &&
    normalizeOptionalId(mappingRow.client_id) !== expectedClientId
  ) {
    return null;
  }
  if (
    expectedManagedTenantId &&
    mappingRow.managed_tenant_id !== undefined &&
    normalizeOptionalId(mappingRow.managed_tenant_id) !== expectedManagedTenantId
  ) {
    return null;
  }

  const settingsObj = parseObject((tenantSettingsRow as { settings?: unknown } | undefined)?.settings);
  const ssoObj = parseObject(settingsObj.sso);

  return resolveMappingClientPortalPolicy(
    {
      provisioningModeOverride: mappingRow.client_portal_entra_provisioning_mode,
      entitlementGroupId: mappingRow.client_portal_entitlement_group_id,
      entitlementMembershipMode: mappingRow.client_portal_entitlement_membership_mode,
      defaultRoleNameOverride: mappingRow.client_portal_default_role_name,
      workflowTarget: mappingRow.client_portal_workflow_target,
      workflowConfig: mappingRow.client_portal_workflow_config,
    },
    {
      defaultProvisioningMode: normalizeWorkspaceProvisioningMode(
        ssoObj.clientPortalEntraProvisioningMode
      ),
      defaultRoleName: resolveEffectiveDefaultRoleName(null, ssoObj.clientPortalDefaultRoleName),
    }
  );
}

function describePortalConflict(
  reason: NonNullable<ClientPortalProvisioningResult['reason']>
): string {
  switch (reason) {
    case 'email_conflict':
      return 'Client portal transfer provisioning skipped due to email conflict with another account; routed to review.';
    case 'oauth_link_conflict':
      return 'Client portal transfer provisioning skipped due to conflicting Microsoft OAuth account link; routed to review.';
    case 'contact_conflict':
      return 'Client portal transfer provisioning skipped because multiple client portal users map to this contact; routed to review.';
    case 'role_conflict':
      return 'Client portal transfer provisioning skipped because the configured destination default portal role could not be resolved; routed to review.';
  }
}

/**
 * Phase `'block'` executor: revokes active portal sessions & unconsumed OTTs,
 * deactivates verified source client portal user(s), clears stale source-client
 * portal roles (keeping `contacts.is_client_admin` synced via `setUserRoles`)
 * and source-client billing-profile restrictions, and publishes source
 * workflow-managed removal events when applicable.
 *
 * Strictly idempotent under concurrent redelivery and crash-after-side-effect
 * retries. Must be invoked outside any outer DB transaction.
 */
export async function executeSourceClientPortalBlockWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    managedTenantId: string | null;
    entraTenantId: string;
    entraObjectId: string;
    transitionKind: 'transfer' | 'departure' | 'exclusion';
    sourceClientId: string;
    sourceContactNameId: string;
    sourceMappingId: string | null;
    reason: string;
    syncRunId: string | null;
    sourcePortalPolicy?: ResolvedMappingClientPortalPolicy | null;
    user?: EntraPortalTransitionUserSnapshot | null;
  },
  deps?: EntraClientPortalTransitionEffectDeps
): Promise<EntraClientPortalBlockResult> {
  const sourceClientId = normalizeOptionalId(params.sourceClientId);
  const sourceContactNameId = normalizeOptionalId(params.sourceContactNameId);
  if (!sourceClientId || !sourceContactNameId) {
    throw new Error(
      'Client portal block reconciliation requires non-empty sourceClientId and sourceContactNameId.'
    );
  }

  const findSourceUsers =
    deps?.findSourcePortalUsers ?? findVerifiedSourcePortalUsersForContact;
  const resolvePolicy = deps?.resolveMappingPortalPolicy ?? resolveMappingPortalPolicyInTrx;

  let matchedUserIds: string[] = [];
  let totalSessionsRevoked = 0;
  let totalOttsCleared = 0;
  let totalPasswordResetTokensInvalidated = 0;
  let totalInvitationsRevoked = 0;
  let totalBillingProfilesCleared = 0;
  let resolvedSourcePolicy: ResolvedMappingClientPortalPolicy | null =
    params.sourcePortalPolicy ?? null;

  await withTransaction(knex, async (trx) => {
    await lockClientPortalMutations(trx, params.tenantId);

    const db = tenantDb(trx, params.tenantId);
    const nowIso = new Date().toISOString();

    // 0. Revoke all unused portal_invitations for sourceContactNameId even if zero
    //    `users` rows exist (e.g. a pending invite before acceptance on transfer with
    //    deactivateExcludedContacts = false, or on departure/exclusion). Uses a
    //    Citus-safe SELECT-then-UPDATE pattern with parameterized JSONB.
    const openInvitations = (await db
      .table('portal_invitations')
      .where({ contact_id: sourceContactNameId })
      .whereNull('used_at')
      .select(['invitation_id', 'metadata'])) as Array<{
      invitation_id?: unknown;
      metadata?: unknown;
    }>;
    for (const invRow of Array.isArray(openInvitations) ? openInvitations : []) {
      const invitationId = normalizeOptionalId(invRow?.invitation_id);
      if (!invitationId) {
        continue;
      }
      const mergedInvMetadata = {
        ...parseObject(invRow.metadata),
        revoked: true,
        revoked_at: nowIso,
        revoked_reason: 'entra_transition_block',
        transition_kind: params.transitionKind,
      };
      const updatedInv = await db
        .table('portal_invitations')
        .where({ invitation_id: invitationId, contact_id: sourceContactNameId })
        .whereNull('used_at')
        .update({
          used_at: trx.fn.now(),
          metadata: trx.raw('?::jsonb', [JSON.stringify(mergedInvMetadata)]),
        });
      totalInvitationsRevoked += typeof updatedInv === 'number' ? updatedInv : 1;
    }

    const rawMatchedUsers = await findSourceUsers(trx, {
      tenantId: params.tenantId,
      sourceClientId,
      sourceContactNameId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });

    if (rawMatchedUsers.length === 0) {
      return;
    }

    // Mirror planInTrx's disabled-mode guard for manually invited users on
    // departure/exclusion so direct or replayed executions enforce the same boundary.
    if (
      params.transitionKind !== 'transfer' &&
      !resolvedSourcePolicy &&
      params.sourceMappingId &&
      rawMatchedUsers.some((u) => u.metadata.managed !== true)
    ) {
      resolvedSourcePolicy = await resolvePolicy(trx, params.tenantId, params.sourceMappingId);
    }

    const matchedUsers = filterSourcePortalUsersForTransitionPolicy(rawMatchedUsers, {
      transitionKind: params.transitionKind,
      sourcePortalPolicy: resolvedSourcePolicy,
    });

    if (matchedUsers.length === 0) {
      return;
    }

    for (const portalUser of matchedUsers) {
      matchedUserIds.push(portalUser.userId);
      const isTransfer = params.transitionKind === 'transfer';

      // 1. Revoke all durable sessions via owning UserSession service + clear pending OTTs
      //    + invalidate any unused password-reset tokens.
      const sessionRevocation = await revokeClientPortalUserSessionsInTrx(
        trx,
        params.tenantId,
        portalUser.userId,
        deps
      );
      totalSessionsRevoked += sessionRevocation.sessionsRevoked;
      totalOttsCleared += sessionRevocation.ottsCleared;
      totalPasswordResetTokensInvalidated += sessionRevocation.passwordResetTokensInvalidated;

      // 2. On transfer, clear stale source-client billing-profile restrictions so zero
      //    source-client profile rows survive. On same-client departure/exclusion, preserve
      //    same-client billing-profile restrictions because 0 rows means unrestricted access
      //    if the user later returns to the same client.
      if (isTransfer) {
        totalBillingProfilesCleared += await clearBillingProfileRestrictionsInTrx(trx, {
          tenantId: params.tenantId,
          userId: portalUser.userId,
          mode: 'for_client',
          clientId: sourceClientId,
        });
      }

      // 3. Clear stale source-client portal roles via @alga-psa/db BEFORE detaching
      //    users.contact_id so contacts.is_client_admin is synced to false on sourceContactNameId.
      await setUserRoles(trx, params.tenantId, portalUser.userId, []);

      // 4. Deactivate the portal user and record lifecycle state in metadata.
      //    On transfer, also detach users.contact_id and release active source-client
      //    ownership in metadata so an unentitled move followed by later destination
      //    entitlement (or immediate enable) can cleanly re-bind without email_conflict.
      const nextMetadata: EntraPortalMetadata = isTransfer
        ? {
            ...portalUser.metadata,
            managed: true,
            clientId: null,
            mappingId: null,
            managedTenantId:
              params.managedTenantId ??
              normalizeOptionalId(portalUser.metadata.managedTenantId),
            entraTenantId: params.entraTenantId,
            entraObjectId: params.entraObjectId,
            transferredOutFromClientId: sourceClientId,
            transferredOutFromContactId: sourceContactNameId,
            lifecycle: {
              state: 'deactivated',
              owner: 'entra_sync',
              reason: 'transferred_out',
              updatedAt: nowIso,
            },
          }
        : {
            ...portalUser.metadata,
            ...(portalUser.metadata.managed === true && !portalUser.metadata.clientId
              ? { clientId: sourceClientId }
              : {}),
            lifecycle: {
              state: 'deactivated',
              owner: 'entra_sync',
              reason: params.reason,
              updatedAt: nowIso,
            },
          };

      await db
        .table('users')
        .where({
          user_id: portalUser.userId,
          user_type: 'client',
        })
        .update({
          is_inactive: true,
          ...(isTransfer ? { contact_id: null } : {}),
          client_portal_entra_metadata: trx.raw('?::jsonb', [JSON.stringify(nextMetadata)]),
          updated_at: trx.fn.now(),
        });

      if (isTransfer) {
        await syncContactClientAdminFlagsForUserLinkChange(
          trx,
          params.tenantId,
          portalUser.userId,
          portalUser.contactId
        );
      }
    }
  });

  // 5. Publish source workflow-managed removal event outside the DB transaction if applicable.
  //    Post-commit publish isolation: all DB revocation work above has already committed, so a
  //    workflow-event publish failure (including known defect alga-2026-0002675) is caught and
  //    logged rather than throwing and falsely failing/re-running the committed block effect.
  let workflowEventPublished: WorkflowManagedPortalEventType | null = null;
  let workflowEventPublishError: string | undefined;
  const sourcePolicy =
    resolvedSourcePolicy ??
    (params.sourceMappingId
      ? await resolvePolicy(knex, params.tenantId, params.sourceMappingId)
      : null);

  if (
    sourcePolicy?.provisioningMode === 'workflow_managed' &&
    sourcePolicy.entitlementGroupId &&
    params.user &&
    params.user.mailboxKind !== 'shared' &&
    Boolean(params.user.email || params.user.userPrincipalName)
  ) {
    const removalUser = toEntraSyncUser(
      {
        ...params.user,
        accountEnabled:
          params.transitionKind === 'departure' ? false : params.user.accountEnabled,
      },
      {
        groupId: sourcePolicy.entitlementGroupId,
        membershipMode: sourcePolicy.entitlementMembershipMode,
        isMember: false,
      }
    );
    const removalContext = {
      tenantId: params.tenantId,
      clientId: sourceClientId,
      managedTenantId: params.managedTenantId,
      mappingId: params.sourceMappingId,
      contactNameId: sourceContactNameId,
      defaultRoleName: sourcePolicy.defaultRoleName,
      syncRunId: params.syncRunId ?? undefined,
      workflowTarget: sourcePolicy.workflowTarget,
      workflowConfig: sourcePolicy.workflowConfig,
    };
    try {
      workflowEventPublished = deps?.publishWorkflowManagedPortalEvent
        ? await deps.publishWorkflowManagedPortalEvent(removalContext, removalUser)
        : await publishWorkflowManagedPortalProvisioningEvent(removalContext, removalUser);
    } catch (error) {
      workflowEventPublishError = error instanceof Error ? error.message : String(error);
      logger.warn(
        'Entra client portal block workflow removal event publish failed after DB revocation committed',
        {
          tenantId: params.tenantId,
          managedTenantId: params.managedTenantId,
          sourceClientId,
          sourceContactNameId,
          sourceMappingId: params.sourceMappingId,
          entraTenantId: params.entraTenantId,
          entraObjectId: params.entraObjectId,
          transitionKind: params.transitionKind,
          matchedUserIds,
          error: workflowEventPublishError,
        }
      );
    }
  }

  return {
    matchedUserIds,
    sessionsRevoked: totalSessionsRevoked,
    ottsCleared: totalOttsCleared,
    passwordResetTokensInvalidated: totalPasswordResetTokensInvalidated,
    invitationsRevoked: totalInvitationsRevoked,
    billingProfilesCleared: totalBillingProfilesCleared,
    workflowEventPublished,
    ...(workflowEventPublishError ? { workflowEventPublishError } : {}),
  };
}

/**
 * Phase `'enable'` executor (transfers only, strictly after all `'block'`
 * effects complete): independently evaluates the destination mapping's portal
 * policy, preserves sign-in continuity for verified transferred portal accounts
 * (including same-email moves) without carrying over old roles or source
 * billing-profile restrictions, publishes destination workflow events for
 * `workflow_managed` mappings, and routes identity/email/OAuth/role conflicts to
 * `entra_contact_reconciliation_queue` without merging by email or touching
 * internal users.
 *
 * Strictly idempotent under concurrent redelivery and crash-after-side-effect
 * retries. Must be invoked outside any outer DB transaction.
 */
export async function executeDestinationClientPortalEnableWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    managedTenantId: string | null;
    entraTenantId: string;
    entraObjectId: string;
    sourceClientId: string | null;
    sourceContactNameId: string | null;
    destinationClientId: string;
    destinationContactNameId: string;
    destinationMappingId: string;
    syncRunId: string | null;
    destinationPortalPolicy?: ResolvedMappingClientPortalPolicy | null;
    user: EntraPortalTransitionUserSnapshot | null;
  },
  deps?: EntraClientPortalTransitionEffectDeps
): Promise<EntraClientPortalEnableResult> {
  const destinationClientId = normalizeOptionalId(params.destinationClientId);
  const destinationContactNameId = normalizeOptionalId(params.destinationContactNameId);
  const destinationMappingId = normalizeOptionalId(params.destinationMappingId);
  if (!destinationClientId || !destinationContactNameId || !destinationMappingId) {
    throw new Error(
      'Client portal enable reconciliation requires destinationClientId, destinationContactNameId, and destinationMappingId.'
    );
  }

  if (!params.user) {
    return { outcome: 'denied', reason: 'missing_identity' };
  }

  if (params.user.mailboxKind === 'shared') {
    return { outcome: 'denied', reason: 'shared_mailbox' };
  }

  const normalizedEmail = normalizeEmail(params.user.email || params.user.userPrincipalName);
  if (!normalizedEmail) {
    return { outcome: 'denied', reason: 'missing_identity' };
  }

  const resolvePolicy = deps?.resolveMappingPortalPolicy ?? resolveMappingPortalPolicyInTrx;
  const normalizedSourceClientId = normalizeOptionalId(params.sourceClientId);
  const normalizedSourceContactId = normalizeOptionalId(params.sourceContactNameId);
  const normalizedExpectedObjectId = normalizeEntraId(params.entraObjectId);
  const normalizedExpectedTenantId = normalizeEntraId(params.entraTenantId);
  const findSourceUsers =
    deps?.findSourcePortalUsers ?? findVerifiedSourcePortalUsersForContact;

  type EnableTxOutcome =
    | { kind: 'result'; result: EntraClientPortalEnableResult; livePolicy: ResolvedMappingClientPortalPolicy | null }
    | {
        kind: 'workflow_managed';
        livePolicy: ResolvedMappingClientPortalPolicy;
        destinationSyncUser: EntraSyncUser;
      };

  let txOutcome: EnableTxOutcome;
  try {
    txOutcome = await withTransaction(knex, async (trx): Promise<EnableTxOutcome> => {
      await lockClientPortalMutations(trx, params.tenantId);

      // Re-read the live active destination mapping and live tenant settings inside
      // the enable transaction under lockClientPortalMutations. Never trust a cached
      // payload policy to authorize enabling.
      const destinationPolicy = await resolvePolicy(trx, params.tenantId, destinationMappingId, {
        requireActive: true,
        expectedClientId: destinationClientId,
        expectedManagedTenantId: params.managedTenantId,
      });

      if (!destinationPolicy) {
        return {
          kind: 'result',
          result: { outcome: 'denied', reason: 'inactive_mapping' },
          livePolicy: null,
        };
      }

      if (destinationPolicy.provisioningMode === 'disabled') {
        return {
          kind: 'result',
          result: { outcome: 'denied', reason: 'mode_disabled' },
          livePolicy: destinationPolicy,
        };
      }

      const normalizedPolicyGroup = normalizeEntraId(destinationPolicy.entitlementGroupId);
      const normalizedUserGroup = normalizeEntraId(
        params.user!.clientPortalEntitlement?.groupId ?? null
      );
      const entitlementMatchesPolicy =
        normalizedPolicyGroup !== null &&
        normalizedUserGroup === normalizedPolicyGroup &&
        normalizeEntitlementMembershipMode(params.user!.clientPortalEntitlement?.membershipMode) ===
          destinationPolicy.entitlementMembershipMode;

      const destinationSyncUser = toEntraSyncUser(params.user!, {
        groupId: destinationPolicy.entitlementGroupId,
        membershipMode: destinationPolicy.entitlementMembershipMode,
        isMember: entitlementMatchesPolicy
          ? (params.user!.clientPortalEntitlement?.isMember ?? null)
          : null,
      });

      if (destinationPolicy.provisioningMode === 'workflow_managed') {
        if (!destinationPolicy.entitlementGroupId) {
          return {
            kind: 'result',
            result: { outcome: 'denied', reason: 'missing_group' },
            livePolicy: destinationPolicy,
          };
        }
        return {
          kind: 'workflow_managed',
          livePolicy: destinationPolicy,
          destinationSyncUser,
        };
      }

      // `built_in` destination policy evaluation against live policy.
      const eligibility = evaluateClientPortalProvisioningEligibility(destinationSyncUser, {
        provisioningMode: 'built_in',
        groupId: destinationPolicy.entitlementGroupId,
        membershipMode: destinationPolicy.entitlementMembershipMode,
      });
      if (!eligibility.eligible) {
        return {
          kind: 'result',
          result: { outcome: 'denied', reason: eligibility.reason },
          livePolicy: destinationPolicy,
        };
      }

      const db = tenantDb(trx, params.tenantId);

      // 1. Check any portal account already linked to the destination contact.
      const existingForDestContact = (await db
        .table('users')
        .where({
          user_type: 'client',
          contact_id: destinationContactNameId,
        })
        .orderBy('updated_at', 'desc')
        .select([
          'user_id',
          'email',
          'contact_id',
          'is_inactive',
          'client_portal_entra_metadata',
        ])) as Array<Record<string, unknown>>;

      if (existingForDestContact.length > 1) {
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'contact_conflict' },
          livePolicy: destinationPolicy,
        };
      }

      const destContactUser = existingForDestContact[0] ?? null;

      // 2. Check existing Microsoft OAuth account owner(s) across ALL user types.
      const oauthOwnerQuery = db
        .table('user_auth_accounts as ua')
        .where({ 'ua.provider': 'microsoft' })
        .select({
          user_id: 'ua.user_id',
          provider_account_id: 'ua.provider_account_id',
          user_type: 'u.user_type',
          email: 'u.email',
          contact_id: 'u.contact_id',
          is_inactive: 'u.is_inactive',
          client_portal_entra_metadata: 'u.client_portal_entra_metadata',
        });
      db.tenantJoin(oauthOwnerQuery, 'users as u', 'u.user_id', 'ua.user_id', {
        rootTenantColumn: 'ua.tenant',
      });
      if (normalizedExpectedObjectId) {
        oauthOwnerQuery.andWhereRaw(
          MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL.replace(
            /\bprovider_account_id\b/g,
            'ua.provider_account_id'
          ),
          [normalizedExpectedObjectId]
        );
      } else {
        oauthOwnerQuery.where({ 'ua.provider_account_id': params.entraObjectId });
      }
      const oauthOwnerRows = (await oauthOwnerQuery) as Array<Record<string, unknown>>;

      if (oauthOwnerRows.length > 1) {
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
          livePolicy: destinationPolicy,
        };
      }
      const oauthOwner = oauthOwnerRows[0] ?? null;
      if (oauthOwner && String(oauthOwner.user_type ?? '') !== 'client') {
        // Never touch an internal technician or service account holding this Microsoft link.
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
          livePolicy: destinationPolicy,
        };
      }

      // 3. Check verified source portal user(s) when transferring from a source contact
      //    (including accounts cleanly released by phase 'block' in this or a prior transfer).
      const verifiedSourceUsers =
        normalizedSourceClientId && normalizedSourceContactId
          ? await findSourceUsers(trx, {
              tenantId: params.tenantId,
              sourceClientId: normalizedSourceClientId,
              sourceContactNameId: normalizedSourceContactId,
              entraTenantId: params.entraTenantId,
              entraObjectId: params.entraObjectId,
              includeReleasedTransferUsers: true,
            })
          : [];
      if (verifiedSourceUsers.length > 1) {
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'contact_conflict' },
          livePolicy: destinationPolicy,
        };
      }
      const verifiedSourceUser = verifiedSourceUsers[0] ?? null;

      // 4. Resolve a single verified target client portal user (never by email alone).
      let targetUserId: string | null = null;
      let targetPreviousContactId: string | null = null;
      let targetExistingMetadata: EntraPortalMetadata = {};
      let reboundExistingUser = false;

      if (destContactUser?.user_id) {
        const destUserId = String(destContactUser.user_id);
        const destMeta = parsePortalMetadata(destContactUser.client_portal_entra_metadata);
        const destMetaObjId = normalizeEntraId(
          typeof destMeta.entraObjectId === 'string' ? destMeta.entraObjectId : null
        );
        const destMetaTenantId = normalizeEntraId(
          typeof destMeta.entraTenantId === 'string' ? destMeta.entraTenantId : null
        );
        const destMetaClientId = normalizeOptionalId(destMeta.clientId);

        if (
          (destMetaObjId && normalizedExpectedObjectId && destMetaObjId !== normalizedExpectedObjectId) ||
          (destMetaTenantId &&
            normalizedExpectedTenantId &&
            destMetaTenantId !== normalizedExpectedTenantId)
        ) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }
        if (destMetaClientId && destMetaClientId !== destinationClientId) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'email_conflict' },
            livePolicy: destinationPolicy,
          };
        }
        if (oauthOwner?.user_id && String(oauthOwner.user_id) !== destUserId) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }

        targetUserId = destUserId;
        targetPreviousContactId = normalizeOptionalId(destContactUser.contact_id);
        targetExistingMetadata = destMeta;
        reboundExistingUser = true;
      } else if (oauthOwner?.user_id) {
        const oauthUserId = String(oauthOwner.user_id);
        const oauthContactId = normalizeOptionalId(oauthOwner.contact_id);
        const oauthMeta = parsePortalMetadata(oauthOwner.client_portal_entra_metadata);
        const oauthMetaClientId = normalizeOptionalId(oauthMeta.clientId);
        const oauthMetaTenantId = normalizeEntraId(
          typeof oauthMeta.entraTenantId === 'string' ? oauthMeta.entraTenantId : null
        );

        if (
          oauthMetaTenantId &&
          normalizedExpectedTenantId &&
          oauthMetaTenantId !== normalizedExpectedTenantId
        ) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }

        // The OAuth-linked client portal account must belong to the transferring source
        // contact/client, be a verified released transferred-out account for this Entra
        // identity, already be bound to the destination on replay, or be unattached
        // with verified source/destination Entra provenance. Never hijack an unrelated client.
        const isReleasedTransferredOut = isReleasedTransferredOutPortalUser(oauthOwner, {
          entraTenantId: params.entraTenantId,
          entraObjectId: params.entraObjectId,
        });
        const belongsToTransferSourceOrDest =
          (normalizedSourceContactId !== null && oauthContactId === normalizedSourceContactId) ||
          oauthContactId === destinationContactNameId ||
          isReleasedTransferredOut ||
          (oauthContactId === null &&
            oauthMeta.managed === true &&
            (oauthMetaClientId === normalizedSourceClientId ||
              oauthMetaClientId === destinationClientId));

        if (!belongsToTransferSourceOrDest) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }
        if (
          oauthMetaClientId &&
          oauthMetaClientId !== normalizedSourceClientId &&
          oauthMetaClientId !== destinationClientId
        ) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }
        if (verifiedSourceUser && verifiedSourceUser.userId !== oauthUserId) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }

        targetUserId = oauthUserId;
        targetPreviousContactId = oauthContactId;
        targetExistingMetadata = oauthMeta;
        reboundExistingUser = true;
      } else if (verifiedSourceUser) {
        targetUserId = verifiedSourceUser.userId;
        targetPreviousContactId = verifiedSourceUser.contactId;
        targetExistingMetadata = verifiedSourceUser.metadata;
        reboundExistingUser = true;
      }

      // 5. Guard forward OAuth link direction on targetUserId (cannot overwrite a different Microsoft oid).
      if (targetUserId) {
        const existingUserMicrosoftLink = await db
          .table('user_auth_accounts')
          .where({
            user_id: targetUserId,
            provider: 'microsoft',
          })
          .first(['provider_account_id']);
        const storedOid = normalizeEntraId(
          resolveEffectiveMicrosoftProviderAccountId(
            existingUserMicrosoftLink?.provider_account_id,
            targetUserId
          ) ?? null
        );
        if (storedOid && normalizedExpectedObjectId && storedOid !== normalizedExpectedObjectId) {
          return {
            kind: 'result',
            result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
            livePolicy: destinationPolicy,
          };
        }
      }

      // 6. Guard email uniqueness across ALL users (internal technicians, service users, and other portal users).
      const emailOwnerQuery = db
        .table('users')
        .whereRaw('lower(email) = ?', [normalizedEmail]);
      if (targetUserId) {
        emailOwnerQuery.whereNot('user_id', targetUserId);
      }
      const existingEmailOwner = await emailOwnerQuery.first(['user_id']);
      if (existingEmailOwner?.user_id) {
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'email_conflict' },
          livePolicy: destinationPolicy,
        };
      }

      // 7. Resolve destination mapping's live default portal role BEFORE mutating user/roles.
      const defaultRoleName = (destinationPolicy.defaultRoleName || 'User').trim() || 'User';
      const initialRoleId = await resolveInitialPortalRoleId(
        trx,
        params.tenantId,
        null,
        defaultRoleName
      );
      if (!initialRoleId) {
        return {
          kind: 'result',
          result: { outcome: 'skipped_conflict', conflictReason: 'role_conflict' },
          livePolicy: destinationPolicy,
        };
      }

      const nowIso = new Date().toISOString();
      const {
        transferredOutFromClientId: _transferredOutFromClientId,
        transferredOutFromContactId: _transferredOutFromContactId,
        ...cleanTargetExistingMetadata
      } = targetExistingMetadata;
      const baseEntraMetadata: EntraPortalMetadata = {
        ...cleanTargetExistingMetadata,
        managed: true,
        clientId: destinationClientId,
        mappingId: destinationMappingId,
        managedTenantId: params.managedTenantId,
        entraTenantId: params.entraTenantId,
        entraObjectId: params.entraObjectId,
        entitlementSource: {
          type: 'group',
          groupId: destinationPolicy.entitlementGroupId,
          membershipMode: destinationPolicy.entitlementMembershipMode,
        },
        updatedBy: 'entra_sync',
      };

      let billingProfilesCleared = 0;

      if (targetUserId) {
        // Reserve destination contact ownership before re-binding.
        await assertClientPortalContactAvailable(
          trx,
          params.tenantId,
          'client',
          destinationContactNameId,
          targetUserId
        );

        // Defense in depth: if re-binding from a different contact, ensure zero stale sessions/OTTs/reset tokens survive.
        if (targetPreviousContactId !== destinationContactNameId) {
          await revokeClientPortalUserSessionsInTrx(trx, params.tenantId, targetUserId, deps);
        }

        // Step A: Re-bind contact link & metadata (keeping inactive until roles, profiles & OAuth metadata complete).
        await db
          .table('users')
          .where({ user_id: targetUserId, user_type: 'client' })
          .update({
            contact_id: destinationContactNameId,
            email: normalizedEmail,
            username: normalizedEmail,
            client_portal_entra_metadata: trx.raw('?::jsonb', [
              JSON.stringify({
                ...baseEntraMetadata,
                lifecycle: targetExistingMetadata.lifecycle ?? {
                  state: 'deactivated',
                  owner: 'entra_sync',
                  reason: 'transfer_pending_enable',
                  updatedAt: nowIso,
                },
              }),
            ]),
            updated_at: trx.fn.now(),
          });

        // Step B: Clear any non-destination billing-profile restrictions (zero Client A rows survive;
        // valid Client B restrictions are preserved, and 0 rows means unrestricted within Client B).
        billingProfilesCleared = await clearBillingProfileRestrictionsInTrx(trx, {
          tenantId: params.tenantId,
          userId: targetUserId,
          mode: 'not_for_client',
          clientId: destinationClientId,
        });

        // Step C: Replace user_roles with ONLY the destination mapping's resolved default role
        // via @alga-psa/db and sync contacts.is_client_admin on both contacts.
        await setUserRoles(trx, params.tenantId, targetUserId, [initialRoleId]);
        await syncContactClientAdminFlagsForUserLinkChange(
          trx,
          params.tenantId,
          targetUserId,
          targetPreviousContactId
        );
      } else {
        // No verified transferred account existed: create a brand-new portal account for Client B.
        await assertClientPortalContactAvailable(
          trx,
          params.tenantId,
          'client',
          destinationContactNameId
        );
        const hashedPassword = await createUnusablePasswordHash();
        const inserted = await db
          .table('users')
          .insert({
            tenant: params.tenantId,
            user_id: trx.raw('gen_random_uuid()'),
            username: normalizedEmail,
            email: normalizedEmail,
            hashed_password: hashedPassword,
            first_name:
              params.user?.givenName?.trim() || params.user?.displayName?.trim() || null,
            last_name: params.user?.surname?.trim() || null,
            user_type: 'client',
            contact_id: destinationContactNameId,
            is_inactive: true,
            two_factor_enabled: false,
            is_google_user: false,
            client_portal_entra_metadata: trx.raw('?::jsonb', [
              JSON.stringify({
                ...baseEntraMetadata,
                lifecycle: {
                  state: 'active',
                  owner: 'entra_sync',
                  reason: 'transfer_entitled',
                  updatedAt: nowIso,
                },
              }),
            ]),
            created_at: trx.fn.now(),
            updated_at: trx.fn.now(),
          })
          .returning(['user_id']);

        targetUserId = String(inserted[0].user_id);
        await setUserRoles(trx, params.tenantId, targetUserId, [initialRoleId]);
      }

      // Step D: Stamp destination ownership provenance onto user_auth_accounts (provider = 'microsoft').
      await upsertOAuthAccountLink(
        {
          tenant: params.tenantId,
          userId: targetUserId,
          provider: 'microsoft',
          providerAccountId: params.entraObjectId,
          providerEmail: normalizedEmail,
          metadata: {
            source: 'entra_sync',
            clientId: destinationClientId,
            mappingId: destinationMappingId,
            entraTenantId: params.entraTenantId,
            managedTenantId: params.managedTenantId,
            entitlementGroupId: destinationPolicy.entitlementGroupId,
            entitlementMembershipMode: destinationPolicy.entitlementMembershipMode,
          },
          lastUsedAt: new Date(),
        },
        trx
      );

      // Step E: Activate account atomically ONLY AFTER contact link, billing profiles, roles,
      // and OAuth link metadata are updated.
      await db
        .table('users')
        .where({ user_id: targetUserId, user_type: 'client' })
        .update({
          is_inactive: false,
          client_portal_entra_metadata: trx.raw('?::jsonb', [
            JSON.stringify({
              ...baseEntraMetadata,
              lifecycle: {
                state: 'active',
                owner: 'entra_sync',
                reason: 'transfer_entitled',
                updatedAt: nowIso,
              },
            }),
          ]),
          updated_at: trx.fn.now(),
        });

      return {
        kind: 'result',
        result: {
          outcome: 'enabled',
          userId: targetUserId,
          reboundExistingUser,
          billingProfilesCleared,
        },
        livePolicy: destinationPolicy,
      };
    });
  } catch (error) {
    if (error instanceof OAuthAccountLinkConflictError) {
      txOutcome = {
        kind: 'result',
        result: { outcome: 'skipped_conflict', conflictReason: 'oauth_link_conflict' },
        livePolicy: null,
      };
    } else {
      throw error;
    }
  }

  if (txOutcome.kind === 'workflow_managed') {
    const livePolicy = txOutcome.livePolicy;
    const destinationContext = {
      tenantId: params.tenantId,
      clientId: destinationClientId,
      managedTenantId: params.managedTenantId,
      mappingId: destinationMappingId,
      contactNameId: destinationContactNameId,
      defaultRoleName: livePolicy.defaultRoleName,
      syncRunId: params.syncRunId ?? undefined,
      workflowTarget: livePolicy.workflowTarget,
      workflowConfig: livePolicy.workflowConfig,
    };
    const eventType = deps?.publishWorkflowManagedPortalEvent
      ? await deps.publishWorkflowManagedPortalEvent(
          destinationContext,
          txOutcome.destinationSyncUser
        )
      : await publishWorkflowManagedPortalProvisioningEvent(
          destinationContext,
          txOutcome.destinationSyncUser
        );
    return {
      outcome: 'workflow_published',
      workflowEventPublished: eventType,
    };
  }

  const txResult = txOutcome.result;
  if (txResult.outcome === 'skipped_conflict') {
    const conflictReason: EntraPortalConflictType = txResult.conflictReason ?? 'email_conflict';
    const message = describePortalConflict(txResult.conflictReason ?? 'email_conflict');
    const queueConflict =
      deps?.queuePortalConflict ??
      (await import('../reconciliationQueueService')).queueEntraPortalConflictWithDb;
    await queueConflict(knex, {
      tenantId: params.tenantId,
      managedTenantId: params.managedTenantId,
      clientId: destinationClientId,
      mappingId: destinationMappingId,
      contactNameId: destinationContactNameId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
      userPrincipalName: params.user.userPrincipalName,
      displayName: params.user.displayName,
      email: params.user.email ?? normalizedEmail,
      conflictType: conflictReason,
      source: 'entra_sync',
      message,
      evidence: {
        reason: conflictReason,
        stage: 'transfer_enable',
        sourceClientId: normalizedSourceClientId,
        sourceContactNameId: normalizedSourceContactId,
        destinationClientId,
        destinationContactNameId,
        groupId: txOutcome.livePolicy?.entitlementGroupId ?? null,
        membershipMode: txOutcome.livePolicy?.entitlementMembershipMode ?? null,
        defaultRoleName: txOutcome.livePolicy?.defaultRoleName ?? null,
      },
    });
  }

  return txResult;
}

function buildPlannedBlockEffect(
  context: EntraTransitionEffectPlanContext,
  options?: {
    matchedUserIds?: readonly string[];
    sourcePortalPolicy?: ResolvedMappingClientPortalPolicy | null;
    user?: EntraPortalTransitionUserSnapshot | null;
  }
): EntraPlannedTransitionEffect {
  const sourceClientId = context.sourceClientId!.trim();
  const sourceContactNameId = context.sourceContactNameId!.trim();
  return {
    effectType: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
    phase: 'block',
    dedupeKey: buildEntraClientPortalEffectDedupeKey(context, 'block'),
    payload: {
      transitionKind: context.transitionKind,
      sourceClientId,
      sourceContactNameId,
      ...(context.sourceMappingId ? { sourceMappingId: context.sourceMappingId } : {}),
      sourceDeactivated: Boolean(context.sourceDeactivated),
      ...(context.reason ? { reason: context.reason } : {}),
      ...(options?.matchedUserIds && options.matchedUserIds.length > 0
        ? { plannedUserIds: [...options.matchedUserIds] }
        : {}),
      ...(options?.sourcePortalPolicy
        ? { sourcePortalPolicy: options.sourcePortalPolicy }
        : {}),
      ...(options?.user ? { user: options.user } : {}),
    },
  };
}

function buildPlannedEnableEffect(
  context: EntraTransitionEffectPlanContext,
  options: {
    destinationPortalPolicy: ResolvedMappingClientPortalPolicy;
    user: EntraPortalTransitionUserSnapshot;
  }
): EntraPlannedTransitionEffect {
  return {
    effectType: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
    phase: 'enable',
    dedupeKey: buildEntraClientPortalEffectDedupeKey(context, 'enable'),
    payload: {
      transitionKind: 'transfer',
      ...(context.sourceClientId ? { sourceClientId: context.sourceClientId.trim() } : {}),
      ...(context.sourceContactNameId
        ? { sourceContactNameId: context.sourceContactNameId.trim() }
        : {}),
      destinationClientId: context.destinationClientId!.trim(),
      destinationContactNameId: context.destinationContactNameId!.trim(),
      destinationMappingId: context.destinationMappingId!.trim(),
      destinationPortalPolicy: options.destinationPortalPolicy,
      user: options.user,
    },
  };
}

/**
 * Creates the Entra transition effect handler for client-portal access block
 * and destination enable reconciliation (Slice S10 — F034, T013).
 * Supports dependency injection for unit testing.
 */
export function createEntraClientPortalTransitionEffectHandler(
  deps?: EntraClientPortalTransitionEffectDeps
): EntraTransitionEffectHandler {
  const findSourceUsers =
    deps?.findSourcePortalUsers ?? findVerifiedSourcePortalUsersForContact;
  const hasCleanupWork =
    deps?.hasSourcePortalCleanupWork ?? hasPendingSourcePortalCleanupInTrx;
  const resolvePolicy = deps?.resolveMappingPortalPolicy ?? resolveMappingPortalPolicyInTrx;

  return {
    effectType: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,

    plan(context: EntraTransitionEffectPlanContext): readonly EntraPlannedTransitionEffect[] {
      const effects: EntraPlannedTransitionEffect[] = [];
      const userSnapshot = parseUserSnapshot(context.metadata?.user, {
        entraTenantId: context.entraTenantId,
        entraObjectId: context.entraObjectId,
      });
      const sourcePortalPolicy = parseResolvedPortalPolicy(
        context.metadata?.sourcePortalPolicy
      );
      const destinationPortalPolicy = parseResolvedPortalPolicy(
        context.metadata?.destinationPortalPolicy
      );

      if (doesEntraTransitionRequirePortalBlock(context)) {
        effects.push(
          buildPlannedBlockEffect(context, {
            sourcePortalPolicy,
            user: userSnapshot,
          })
        );
      }

      if (
        destinationPortalPolicy &&
        userSnapshot &&
        doesEntraTransitionRequirePortalEnable(context, destinationPortalPolicy)
      ) {
        effects.push(
          buildPlannedEnableEffect(context, {
            destinationPortalPolicy,
            user: userSnapshot,
          })
        );
      }

      return effects;
    },

    async planInTrx(
      trx: Knex.Transaction,
      context: EntraTransitionEffectPlanContext
    ): Promise<readonly EntraPlannedTransitionEffect[]> {
      const effects: EntraPlannedTransitionEffect[] = [];
      const userSnapshot = parseUserSnapshot(context.metadata?.user, {
        entraTenantId: context.entraTenantId,
        entraObjectId: context.entraObjectId,
      });

      // Phase 1 ('block'): strictly read-only precheck (ACCESS SHARE only).
      // Only emit a block row when verified source portal state (eligible users
      // or unexpired unused portal_invitations) requires cleanup OR when the
      // source mapping is workflow_managed with an entitlement group.
      if (doesEntraTransitionRequirePortalBlock(context)) {
        const sourceClientId = context.sourceClientId!.trim();
        const sourceContactNameId = context.sourceContactNameId!.trim();
        const transitionKind = context.transitionKind as 'transfer' | 'departure' | 'exclusion';

        const rawMatchedSourceUsers = await findSourceUsers(trx, {
          tenantId: context.tenantId,
          sourceClientId,
          sourceContactNameId,
          entraTenantId: context.entraTenantId,
          entraObjectId: context.entraObjectId,
        });

        let sourcePortalPolicy = parseResolvedPortalPolicy(
          context.metadata?.sourcePortalPolicy
        );
        if (
          !sourcePortalPolicy &&
          context.sourceMappingId &&
          transitionKind !== 'transfer' &&
          rawMatchedSourceUsers.some((u) => u.metadata.managed !== true)
        ) {
          sourcePortalPolicy = await resolvePolicy(
            trx,
            context.tenantId,
            context.sourceMappingId
          );
        }

        const matchedSourceUsers = filterSourcePortalUsersForTransitionPolicy(
          rawMatchedSourceUsers,
          {
            transitionKind,
            sourcePortalPolicy,
          }
        );

        const needsUserCleanup = await hasCleanupWork(trx, {
          tenantId: context.tenantId,
          sourceClientId,
          sourceContactNameId,
          users: matchedSourceUsers,
          transitionKind,
        });

        if (!sourcePortalPolicy && !needsUserCleanup && context.sourceMappingId && userSnapshot) {
          sourcePortalPolicy = await resolvePolicy(
            trx,
            context.tenantId,
            context.sourceMappingId
          );
        }

        const needsWorkflowRemoval =
          sourcePortalPolicy?.provisioningMode === 'workflow_managed' &&
          Boolean(sourcePortalPolicy.entitlementGroupId) &&
          Boolean(userSnapshot) &&
          userSnapshot!.mailboxKind !== 'shared' &&
          Boolean(userSnapshot!.email || userSnapshot!.userPrincipalName);

        if (needsUserCleanup || needsWorkflowRemoval) {
          effects.push(
            buildPlannedBlockEffect(context, {
              matchedUserIds: matchedSourceUsers.map((u) => u.userId),
              sourcePortalPolicy,
              user: userSnapshot,
            })
          );
        }
      }

      // Phase 2 ('enable'): transfers only, strictly when destination portal
      // evaluation facts indicate destination provisioning or workflow work.
      if (context.transitionKind === 'transfer' && userSnapshot) {
        const explicitDestPolicy = parseResolvedPortalPolicy(
          context.metadata?.destinationPortalPolicy
        );
        const destPolicy =
          explicitDestPolicy ??
          (userSnapshot.clientPortalEntitlement && context.destinationMappingId
            ? await resolvePolicy(trx, context.tenantId, context.destinationMappingId)
            : null);

        if (destPolicy && doesEntraTransitionRequirePortalEnable(context, destPolicy)) {
          effects.push(
            buildPlannedEnableEffect(context, {
              destinationPortalPolicy: destPolicy,
              user: userSnapshot,
            })
          );
        }
      }

      return effects;
    },

    async execute(
      effect: EntraPersistedTransitionEffect,
      context: EntraTransitionEffectExecuteContext
    ): Promise<void> {
      const payload = effect.payload ?? {};

      if (effect.phase === 'block') {
        // Defensive guard: never block on non-authority-ending transition kinds or retained exclusions.
        if (
          effect.transitionKind !== 'transfer' &&
          effect.transitionKind !== 'departure' &&
          effect.transitionKind !== 'exclusion'
        ) {
          return;
        }
        if (effect.transitionKind !== 'transfer' && payload.sourceDeactivated === false) {
          return;
        }

        const sourceClientId =
          normalizeOptionalId(effect.sourceClientId) ??
          normalizeOptionalId(payload.sourceClientId);
        const sourceContactNameId =
          normalizeOptionalId(effect.sourceContactNameId) ??
          normalizeOptionalId(payload.sourceContactNameId);
        if (!sourceClientId || !sourceContactNameId) {
          throw new Error(
            `Entra client portal block effect "${effect.effectId}" is missing required sourceClientId or sourceContactNameId.`
          );
        }

        const sourceMappingId =
          normalizeOptionalId(effect.sourceMappingId) ??
          normalizeOptionalId(payload.sourceMappingId);
        const reason =
          normalizeOptionalId(payload.reason) ??
          (effect.transitionKind === 'transfer'
            ? 'transferred_out'
            : effect.transitionKind === 'departure'
              ? 'departed_upstream'
              : 'excluded_by_filter');

        await executeSourceClientPortalBlockWithDb(
          context.knex,
          {
            tenantId: context.tenantId,
            managedTenantId: effect.managedTenantId,
            entraTenantId: effect.entraTenantId,
            entraObjectId: effect.entraObjectId,
            transitionKind: effect.transitionKind,
            sourceClientId,
            sourceContactNameId,
            sourceMappingId,
            reason,
            syncRunId: effect.syncRunId,
            sourcePortalPolicy: parseResolvedPortalPolicy(payload.sourcePortalPolicy),
            user: parseUserSnapshot(payload.user, {
              entraTenantId: effect.entraTenantId,
              entraObjectId: effect.entraObjectId,
            }),
          },
          deps
        );
        return;
      }

      // Phase === 'enable': strictly transfers only.
      if (effect.transitionKind !== 'transfer') {
        return;
      }

      const destinationClientId =
        normalizeOptionalId(effect.destinationClientId) ??
        normalizeOptionalId(payload.destinationClientId);
      const destinationContactNameId =
        normalizeOptionalId(effect.destinationContactNameId) ??
        normalizeOptionalId(payload.destinationContactNameId);
      const destinationMappingId =
        normalizeOptionalId(effect.destinationMappingId) ??
        normalizeOptionalId(payload.destinationMappingId);

      if (!destinationClientId || !destinationContactNameId || !destinationMappingId) {
        throw new Error(
          `Entra client portal enable effect "${effect.effectId}" is missing required destinationClientId, destinationContactNameId, or destinationMappingId.`
        );
      }

      await executeDestinationClientPortalEnableWithDb(
        context.knex,
        {
          tenantId: context.tenantId,
          managedTenantId: effect.managedTenantId,
          entraTenantId: effect.entraTenantId,
          entraObjectId: effect.entraObjectId,
          sourceClientId:
            normalizeOptionalId(effect.sourceClientId) ??
            normalizeOptionalId(payload.sourceClientId),
          sourceContactNameId:
            normalizeOptionalId(effect.sourceContactNameId) ??
            normalizeOptionalId(payload.sourceContactNameId),
          destinationClientId,
          destinationContactNameId,
          destinationMappingId,
          syncRunId: effect.syncRunId,
          user: parseUserSnapshot(payload.user, {
            entraTenantId: effect.entraTenantId,
            entraObjectId: effect.entraObjectId,
          }),
        },
        deps
      );
    },
  };
}

export const entraClientPortalTransitionEffectHandler: EntraTransitionEffectHandler =
  createEntraClientPortalTransitionEffectHandler();
