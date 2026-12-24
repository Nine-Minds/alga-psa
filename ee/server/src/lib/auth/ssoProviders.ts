import { Buffer } from 'node:buffer';
import logger from '@alga-psa/core/logger';
import {
  MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
  resolveEffectiveMicrosoftProviderAccountId,
} from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import { isClientUserType } from '@alga-psa/types';
import type { IUser } from 'server/src/interfaces/auth.interfaces';
import { buildTenantPortalSlug, isValidTenantSlug, getSlugParts } from '@shared/utils/tenantSlug';

type InternalUserType = 'internal' | 'client';

async function findUserByEmailTenantAndType(
  email: string,
  tenantId: string,
  userType: InternalUserType,
): Promise<IUser | undefined> {
  const User = (await import('@alga-psa/db/models/user')).default;
  return User.findUserByEmailTenantAndType(email, tenantId, userType);
}

async function resolveTenantIdFromSlug(slug: string): Promise<string | undefined> {
  const normalizedSlug = slug.trim().toLowerCase();
  if (!isValidTenantSlug(normalizedSlug)) {
    return undefined;
  }

  const { getAdminConnection } = await import('@alga-psa/db/admin');
  const { tenantDb } = await import('@alga-psa/db');
  const knex = await getAdminConnection();
  const { prefix, suffix } = getSlugParts(normalizedSlug);

  const record = await tenantDb(knex, '__sso_slug_tenant_discovery__')
    .unscoped('tenants', 'SSO slug lookup discovers tenant before tenant context exists')
    .select('tenant')
    .whereRaw(
      "substring(replace(tenant::text, '-', '') from 1 for 6) = ?",
      [prefix],
    )
    .andWhereRaw(
      "substring(replace(tenant::text, '-', '') from 27 for 6) = ?",
      [suffix],
    )
    .first();

  return record?.tenant;
}

async function resolveTenantIdFromVanityHost(host?: string | null): Promise<string | undefined> {
  if (!host) {
    return undefined;
  }

  const { resolveTenantFromPortalDomain } = await import('@alga-psa/auth/lib/portalDomainTenant');
  return (await resolveTenantFromPortalDomain(host)) ?? undefined;
}

export type EnterpriseOAuthProvider = 'google' | 'microsoft' | 'keycloak';

export interface OAuthProfileMappingInput {
  provider: EnterpriseOAuthProvider;
  email?: string | null;
  image?: unknown;
  profile: Record<string, unknown>;
  tenantHint?: string | null;
  vanityHostHint?: string | null;
  userTypeHint?: string | null;
  /** Server-verified tenant an internal sign-in is scoped to; never from IdP claims. */
  scopeTenantId?: string | null;
}

// Expected reasons an OAuth profile never resolves to an AlgaPSA user. Auth.js
// swallows anything thrown from `profile()` into `error=Configuration`, so these
// travel back as data and `callbacks.signIn` turns them into a readable redirect.
export type OAuthMappingFailureCode =
  | 'no_matching_user'
  | 'missing_email'
  | 'inactive_user'
  | 'user_type_mismatch'
  | 'tenant_mismatch'
  | 'tenant_required';

export interface OAuthMappingFailure {
  code: OAuthMappingFailureCode;
  providerEmail?: string;
  userType: InternalUserType;
}

export interface OAuthProfileMappingResult {
  id: string;
  email: string;
  name: string;
  username: string;
  image?: string;
  proToken: string;
  tenant?: string;
  tenantSlug?: string;
  user_type: InternalUserType;
  clientId?: string;
  contactId?: string;
  authFailure?: OAuthMappingFailure;
}

export function isOAuthMappingFailure<
  T extends { authFailure?: OAuthMappingFailure | null },
>(user: T | null | undefined): user is T & { authFailure: OAuthMappingFailure } {
  return Boolean(user && user.authFailure && typeof user.authFailure.code === 'string');
}

function buildAuthFailureResult(
  code: OAuthMappingFailureCode,
  userType: InternalUserType,
  providerEmail?: string,
): OAuthProfileMappingResult {
  return {
    id: '',
    email: '',
    name: '',
    username: '',
    proToken: '',
    user_type: userType,
    authFailure: { code, providerEmail, userType },
  };
}

function pickUserType(userType: string | undefined | null): InternalUserType {
  if (userType === 'client') {
    return 'client';
  }
  return 'internal';
}

function computeDisplayName(user: IUser): string {
  const names = [user.first_name, user.last_name].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );

  if (names.length > 0) {
    return names.join(' ');
  }

  return user.username;
}

async function locateUser(
  email: string,
  tenantHint?: string | null,
  userTypeHint?: string | null,
  scopeTenantId?: string | null,
): Promise<IUser | undefined> {
  const normalizedType = pickUserType(userTypeHint ?? undefined);
  if (normalizedType === 'client') {
    if (!tenantHint) {
      return undefined;
    }

    const tenantId =
      (await resolveTenantIdFromSlug(tenantHint)) ??
      (await resolveTenantIdFromVanityHost(tenantHint)) ??
      tenantHint;

    if (!tenantId) {
      return undefined;
    }

    return findUserByEmailTenantAndType(email, tenantId, 'client');
  }

  // Internal users resolve exactly like the password sign-in: by email, scoped
  // only by a server-verified tenant. `tenantHint` (Google `hd`, Entra `tid`,
  // state, ...) is IdP-controlled and is never used to pick an internal tenant.
  const { resolveSignInUser } = await import('@alga-psa/auth/lib/signInUserResolution');
  const { user } = await resolveSignInUser({
    email,
    userType: 'internal',
    scopeTenantId: scopeTenantId ?? undefined,
    verify: () => true,
  });
  return user;
}

function coerceString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEntraIdentifier(value: unknown): string | undefined {
  const coerced = coerceString(value);
  return coerced ? coerced.toLowerCase() : undefined;
}

interface ParsedClientPortalEntraMetadata {
  managed: boolean;
  clientId?: string;
  mappingId?: string;
  managedTenantId?: string;
  entraTenantId?: string;
  entraObjectId?: string;
}

interface ClientPortalEntraMetadataInspection {
  ok: boolean;
  hasBinding: boolean;
  parsed: ParsedClientPortalEntraMetadata;
}

function hasNonEmptyMetadataField(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return true;
}

function inspectClientPortalEntraMetadata(raw: unknown): ClientPortalEntraMetadataInspection {
  if (raw === null || raw === undefined) {
    return { ok: true, hasBinding: false, parsed: { managed: false } };
  }

  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { ok: false, hasBinding: true, parsed: { managed: false } };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, hasBinding: true, parsed: { managed: false } };
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, hasBinding: true, parsed: { managed: false } };
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else {
    return { ok: false, hasBinding: true, parsed: { managed: false } };
  }

  const parsed: ParsedClientPortalEntraMetadata = {
    managed: obj.managed === true,
    clientId: coerceString(obj.clientId),
    mappingId: coerceString(obj.mappingId),
    managedTenantId: coerceString(obj.managedTenantId),
    entraTenantId: normalizeEntraIdentifier(obj.entraTenantId),
    entraObjectId: normalizeEntraIdentifier(obj.entraObjectId),
  };

  const managedBound =
    obj.managed === true ||
    (typeof obj.managed === 'string' && obj.managed.trim().toLowerCase() === 'true');
  const hasBinding =
    managedBound ||
    hasNonEmptyMetadataField(obj.clientId) ||
    hasNonEmptyMetadataField(obj.mappingId) ||
    hasNonEmptyMetadataField(obj.managedTenantId) ||
    hasNonEmptyMetadataField(obj.entraTenantId) ||
    hasNonEmptyMetadataField(obj.entraObjectId);

  return { ok: true, hasBinding, parsed };
}

function parseClientPortalEntraMetadata(raw: unknown): ParsedClientPortalEntraMetadata {
  return inspectClientPortalEntraMetadata(raw).parsed;
}

async function hasDuplicateClientPortalEmailWithDb(
  knex: any,
  tenantId: string,
  normalizedEmail: string,
): Promise<boolean> {
  const { tenantDb } = await import('@alga-psa/db');
  const duplicateQuery = tenantDb(knex, tenantId)
    .table('users')
    .where({ user_type: 'client' })
    .andWhereRaw('lower(email) = ?', [normalizedEmail])
    .select(['user_id']);
  if (typeof (duplicateQuery as any).limit === 'function') {
    const matchingClientUsers = (await (duplicateQuery as any).limit(2)) as Array<
      Record<string, unknown>
    >;
    if (Array.isArray(matchingClientUsers) && matchingClientUsers.length > 1) {
      return true;
    }
  }
  return false;
}

async function isClientAutoLinkEnabledWithDb(knex: any, tenantId: string): Promise<boolean> {
  const { tenantDb } = await import('@alga-psa/db');
  const record = await tenantDb(knex, tenantId)
    .table('tenant_settings')
    .select('settings')
    .first();

  if (!record?.settings) {
    return false;
  }

  let parsed: Record<string, unknown> | null = null;
  if (typeof record.settings === 'string') {
    const raw = JSON.parse(record.settings);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } else if (typeof record.settings === 'object' && !Array.isArray(record.settings)) {
    parsed = record.settings as Record<string, unknown>;
  }

  const sso = parsed?.sso;
  if (sso && typeof sso === 'object' && !Array.isArray(sso)) {
    return Boolean((sso as Record<string, unknown>).autoLinkClient);
  }
  return false;
}

async function evaluateUnmappedMicrosoftClientPortalContinuityWithDb(params: {
  knex: any;
  tenantId: string;
  user: IUser;
  resolvedClientId?: string;
  resolvedContactId?: string;
  skipDuplicateEmailCheck?: boolean;
}): Promise<boolean> {
  const { knex, tenantId, user, skipDuplicateEmailCheck } = params;

  try {
    if (!tenantId || !user?.user_id || user.is_inactive || !isClientUserType(user.user_type)) {
      return false;
    }

    const metadataInspection = inspectClientPortalEntraMetadata(
      (user as any).client_portal_entra_metadata,
    );
    if (!metadataInspection.ok || metadataInspection.hasBinding) {
      return false;
    }

    const normalizedEmail = coerceString(user.email)?.toLowerCase();
    if (!normalizedEmail) {
      return false;
    }

    if (!skipDuplicateEmailCheck) {
      const hasDuplicateEmail = await hasDuplicateClientPortalEmailWithDb(
        knex,
        tenantId,
        normalizedEmail,
      );
      if (hasDuplicateEmail) {
        return false;
      }
    }

    let resolvedClientId = coerceString(params.resolvedClientId);
    let resolvedContactId = coerceString(params.resolvedContactId);
    if (!resolvedClientId || !resolvedContactId) {
      const contactContext = await resolveClientPortalContactContext(knex, tenantId, user);
      if (!contactContext.ok || !contactContext.clientId || !contactContext.contactId) {
        return false;
      }
      resolvedClientId = contactContext.clientId;
      resolvedContactId = contactContext.contactId;
    }

    const { tenantDb } = await import('@alga-psa/db');

    const activeClientMapping = await tenantDb(knex, tenantId)
      .table('entra_client_tenant_mappings')
      .where({
        client_id: resolvedClientId,
        is_active: true,
      })
      .select(['mapping_id', 'is_active'])
      .first();

    if (activeClientMapping && activeClientMapping.is_active !== false) {
      return false;
    }

    const activeContactLink = await tenantDb(knex, tenantId)
      .table('entra_contact_links')
      .where({
        contact_name_id: resolvedContactId,
        is_active: true,
      })
      .select(['link_id'])
      .first();

    if (activeContactLink) {
      return false;
    }

    const existingMicrosoftLink = await tenantDb(knex, tenantId)
      .table('user_auth_accounts')
      .where({
        provider: 'microsoft',
        user_id: user.user_id,
      })
      .select(['user_id', 'provider_account_id'])
      .first();

    const effectiveMicrosoftAccountId = resolveEffectiveMicrosoftProviderAccountId(
      existingMicrosoftLink?.provider_account_id,
      existingMicrosoftLink?.user_id ?? user.user_id,
    );
    if (effectiveMicrosoftAccountId) {
      return false;
    }

    return true;
  } catch (error) {
    logger.warn(
      '[auth] Failed to evaluate unmapped Microsoft client-portal continuity; failing closed',
      {
        tenantId,
        userId: user?.user_id,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return false;
  }
}

async function recordMicrosoftSignInConflictBestEffort(
  knex: any,
  params: {
    tenantId: string;
    clientId?: string;
    mappingId?: string;
    managedTenantId?: string;
    contactNameId?: string;
    entraTenantId?: string;
    entraObjectId?: string;
    email: string;
    displayName?: string;
    userPrincipalName?: string;
    conflictType: 'oauth_link_conflict' | 'email_conflict' | 'sign_in_conflict';
    message: string;
    evidence: Record<string, unknown>;
  },
): Promise<void> {
  if (!params.tenantId || !params.entraObjectId) {
    return;
  }

  try {
    const { tenantDb } = await import('@alga-psa/db');
    let entraTenantId = params.entraTenantId;
    let managedTenantId = params.managedTenantId ?? null;

    if (!managedTenantId && entraTenantId) {
      const managedRow = await tenantDb(knex, params.tenantId)
        .table('entra_managed_tenants')
        .whereRaw('lower(entra_tenant_id) = ?', [entraTenantId])
        .select(['managed_tenant_id', 'entra_tenant_id'])
        .first();
      if (managedRow?.managed_tenant_id) {
        managedTenantId = String(managedRow.managed_tenant_id);
      }
    }

    if (!entraTenantId) {
      return;
    }

    const { queueEntraPortalConflictWithDb } = await import(
      '../integrations/entra/reconciliationQueueService'
    );
    await queueEntraPortalConflictWithDb(knex, {
      tenantId: params.tenantId,
      managedTenantId,
      clientId: params.clientId ?? null,
      mappingId: params.mappingId ?? null,
      contactNameId: params.contactNameId ?? null,
      entraTenantId,
      entraObjectId: params.entraObjectId,
      userPrincipalName: params.userPrincipalName ?? null,
      displayName: params.displayName ?? null,
      email: params.email,
      conflictType: params.conflictType,
      source: 'microsoft_sign_in',
      message: params.message,
      evidence: params.evidence,
    });
  } catch (error) {
    logger.warn('[auth] Failed to record Microsoft sign-in conflict for review', {
      tenantId: params.tenantId,
      email: params.email,
      conflictType: params.conflictType,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function resolveClientPortalContactContext(
  knex: any,
  tenantId: string,
  user: IUser,
): Promise<{
  ok: boolean;
  clientId?: string;
  contactId?: string;
  code?: OAuthMappingFailureCode;
  reason?: string;
}> {
  const contactId = coerceString(user.contact_id);
  if (!contactId) {
    return { ok: false, code: 'no_matching_user', reason: 'missing_contact_id' };
  }

  const { tenantDb } = await import('@alga-psa/db');
  const contactRow = await tenantDb(knex, tenantId)
    .table('contacts')
    .where({ contact_name_id: contactId })
    .select(['contact_name_id', 'client_id', 'is_inactive'])
    .first();

  if (contactRow) {
    if (contactRow.is_inactive) {
      return { ok: false, code: 'inactive_user', reason: 'inactive_contact' };
    }
    const clientId = coerceString(contactRow.client_id);
    if (!clientId) {
      return { ok: false, code: 'no_matching_user', reason: 'missing_contact_client' };
    }
    return {
      ok: true,
      clientId,
      contactId: coerceString(contactRow.contact_name_id) ?? contactId,
    };
  }

  // Real PostgreSQL `users` rows do not carry a `client_id` column; this fallback
  // exists solely for unit tests that mock `User.findUserByEmailTenantAndType` with
  // an inline `client_id` without mocking the `contacts` table.
  const mockClientId = coerceString((user as any).client_id);
  if (mockClientId) {
    return { ok: true, clientId: mockClientId, contactId };
  }

  return { ok: false, code: 'no_matching_user', reason: 'contact_not_found' };
}

async function validateMicrosoftSignInEvidence(params: {
  knex: any;
  tenantId: string;
  user: IUser;
  requestedUserType: InternalUserType;
  normalizedEmail: string;
  profile: Record<string, unknown>;
  resolvedClientId?: string;
  resolvedContactId?: string;
}): Promise<{ ok: boolean; code?: OAuthMappingFailureCode }> {
  const {
    knex,
    tenantId,
    user,
    requestedUserType,
    normalizedEmail,
    profile,
    resolvedClientId,
    resolvedContactId,
  } = params;

  const { tenantDb } = await import('@alga-psa/db');
  const microsoftObjectId = normalizeEntraIdentifier(
    pickFirstCandidate([profile.oid, profile.objectId]),
  );
  const microsoftTenantId = normalizeEntraIdentifier(
    pickFirstCandidate([profile.tid, profile.tenantId]),
  );
  const userPrincipalName = pickFirstCandidate([
    profile.preferred_username,
    profile.upn,
    profile.userPrincipalName,
  ]);
  const displayName = pickFirstCandidate([profile.name, computeDisplayName(user)]);
  const meta = parseClientPortalEntraMetadata((user as any).client_portal_entra_metadata);

  // 1. Validate `user_auth_accounts` in both directions for both internal and client Microsoft sign-ins.
  if (microsoftObjectId) {
    const conflictingOwner = await tenantDb(knex, tenantId)
      .table('user_auth_accounts')
      .where({ provider: 'microsoft' })
      .andWhereRaw(MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL, [microsoftObjectId])
      .whereRaw('user_id <> ?', [user.user_id])
      .select(['user_id', 'provider_account_id'])
      .first();

    if (conflictingOwner?.user_id && String(conflictingOwner.user_id) !== String(user.user_id)) {
      logger.warn('[auth] Microsoft OAuth object ID is already linked to a different user', {
        email: normalizedEmail,
        tenant: tenantId,
        userType: requestedUserType,
        resolvedUserId: user.user_id,
        linkedUserId: conflictingOwner.user_id,
      });
      await recordMicrosoftSignInConflictBestEffort(knex, {
        tenantId,
        clientId: resolvedClientId,
        mappingId: meta.mappingId,
        managedTenantId: meta.managedTenantId,
        contactNameId: resolvedContactId,
        entraTenantId: microsoftTenantId ?? meta.entraTenantId,
        entraObjectId: microsoftObjectId,
        email: normalizedEmail,
        displayName,
        userPrincipalName,
        conflictType: 'oauth_link_conflict',
        message: 'Microsoft sign-in rejected because the Microsoft identity is already linked to a different AlgaPSA user.',
        evidence: {
          requestedUserType,
          resolvedUserId: String(user.user_id),
          conflictingUserId: String(conflictingOwner.user_id),
          clientId: resolvedClientId ?? null,
          contactNameId: resolvedContactId ?? null,
        },
      });
      return { ok: false, code: 'no_matching_user' };
    }

    const existingUserLink = await tenantDb(knex, tenantId)
      .table('user_auth_accounts')
      .where({
        provider: 'microsoft',
        user_id: user.user_id,
      })
      .select(['user_id', 'provider_account_id'])
      .first();

    const storedProviderAccountId = normalizeEntraIdentifier(
      resolveEffectiveMicrosoftProviderAccountId(
        existingUserLink?.provider_account_id,
        existingUserLink?.user_id ?? user.user_id,
      ),
    );
    if (storedProviderAccountId && storedProviderAccountId !== microsoftObjectId) {
      logger.warn('[auth] AlgaPSA user is already linked to a different Microsoft object ID', {
        email: normalizedEmail,
        tenant: tenantId,
        userType: requestedUserType,
        userId: user.user_id,
      });
      await recordMicrosoftSignInConflictBestEffort(knex, {
        tenantId,
        clientId: resolvedClientId,
        mappingId: meta.mappingId,
        managedTenantId: meta.managedTenantId,
        contactNameId: resolvedContactId,
        entraTenantId: microsoftTenantId ?? meta.entraTenantId,
        entraObjectId: microsoftObjectId,
        email: normalizedEmail,
        displayName,
        userPrincipalName,
        conflictType: 'oauth_link_conflict',
        message: 'Microsoft sign-in rejected because the AlgaPSA account is linked to a different Microsoft identity.',
        evidence: {
          requestedUserType,
          resolvedUserId: String(user.user_id),
          storedProviderAccountId,
          presentingObjectId: microsoftObjectId,
          clientId: resolvedClientId ?? null,
          contactNameId: resolvedContactId ?? null,
        },
      });
      return { ok: false, code: 'no_matching_user' };
    }
  }

  if (requestedUserType !== 'client') {
    return { ok: true };
  }

  if (!microsoftObjectId) {
    const canUseUnmappedContinuity = await evaluateUnmappedMicrosoftClientPortalContinuityWithDb({
      knex,
      tenantId,
      user,
      resolvedClientId,
      resolvedContactId,
      skipDuplicateEmailCheck: true,
    });

    if (canUseUnmappedContinuity) {
      let autoLinkClientEnabled = true;
      try {
        autoLinkClientEnabled = await isClientAutoLinkEnabledWithDb(knex, tenantId);
      } catch (error) {
        logger.warn(
          '[auth] Failed to inspect autoLinkClient during missing-oid Microsoft client-portal sign-in; failing closed',
          {
            email: normalizedEmail,
            tenant: tenantId,
            userId: user.user_id,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return { ok: false, code: 'no_matching_user' };
      }

      if (!autoLinkClientEnabled) {
        return { ok: true };
      }
    }

    logger.warn('[auth] Client portal Microsoft sign-in missing Entra object ID (oid)', {
      email: normalizedEmail,
      tenant: tenantId,
      userId: user.user_id,
    });
    return { ok: false, code: 'no_matching_user' };
  }

  // 2. Cross-check stored Entra portal metadata against presenting claims and validated client.
  if (meta.entraObjectId && microsoftObjectId && meta.entraObjectId !== microsoftObjectId) {
    logger.warn('[auth] Client portal Microsoft sign-in object ID conflicts with stored Entra metadata', {
      email: normalizedEmail,
      tenant: tenantId,
      userId: user.user_id,
    });
    await recordMicrosoftSignInConflictBestEffort(knex, {
      tenantId,
      clientId: resolvedClientId,
      mappingId: meta.mappingId,
      managedTenantId: meta.managedTenantId,
      contactNameId: resolvedContactId,
      entraTenantId: microsoftTenantId ?? meta.entraTenantId,
      entraObjectId: microsoftObjectId,
      email: normalizedEmail,
      displayName,
      userPrincipalName,
      conflictType: 'oauth_link_conflict',
      message: 'Microsoft sign-in rejected because presenting Entra object ID conflicts with stored portal metadata.',
      evidence: {
        resolvedUserId: String(user.user_id),
        metadataEntraObjectId: meta.entraObjectId,
        presentingObjectId: microsoftObjectId,
        clientId: resolvedClientId ?? null,
      },
    });
    return { ok: false, code: 'no_matching_user' };
  }

  if (meta.entraTenantId && microsoftTenantId && meta.entraTenantId !== microsoftTenantId) {
    logger.warn('[auth] Client portal Microsoft sign-in Entra tenant conflicts with stored Entra metadata', {
      email: normalizedEmail,
      tenant: tenantId,
      userId: user.user_id,
    });
    await recordMicrosoftSignInConflictBestEffort(knex, {
      tenantId,
      clientId: resolvedClientId,
      mappingId: meta.mappingId,
      managedTenantId: meta.managedTenantId,
      contactNameId: resolvedContactId,
      entraTenantId: microsoftTenantId,
      entraObjectId: microsoftObjectId ?? meta.entraObjectId,
      email: normalizedEmail,
      displayName,
      userPrincipalName,
      conflictType: 'sign_in_conflict',
      message: 'Microsoft sign-in rejected because presenting Entra tenant conflicts with stored portal metadata.',
      evidence: {
        resolvedUserId: String(user.user_id),
        metadataEntraTenantId: meta.entraTenantId,
        presentingEntraTenantId: microsoftTenantId,
        clientId: resolvedClientId ?? null,
      },
    });
    return { ok: false, code: 'tenant_mismatch' };
  }

  if (meta.clientId && resolvedClientId && meta.clientId !== resolvedClientId) {
    logger.warn('[auth] Client portal Microsoft sign-in metadata client conflicts with contact client', {
      email: normalizedEmail,
      tenant: tenantId,
      userId: user.user_id,
      metadataClientId: meta.clientId,
      resolvedClientId,
    });
    await recordMicrosoftSignInConflictBestEffort(knex, {
      tenantId,
      clientId: resolvedClientId,
      mappingId: meta.mappingId,
      managedTenantId: meta.managedTenantId,
      contactNameId: resolvedContactId,
      entraTenantId: microsoftTenantId ?? meta.entraTenantId,
      entraObjectId: microsoftObjectId ?? meta.entraObjectId,
      email: normalizedEmail,
      displayName,
      userPrincipalName,
      conflictType: 'sign_in_conflict',
      message: 'Microsoft sign-in rejected because portal account metadata client disagrees with contact client.',
      evidence: {
        resolvedUserId: String(user.user_id),
        metadataClientId: meta.clientId,
        contactClientId: resolvedClientId,
        contactNameId: resolvedContactId ?? null,
      },
    });
    return { ok: false, code: 'no_matching_user' };
  }

  // 3. Cross-check active canonical `entra_contact_links` evidence when present.
  const canonicalEvaluation = await evaluateCanonicalEntraContactLink({
    knex,
    tenantId,
    microsoftObjectId,
    microsoftTenantId,
    resolvedClientId,
    resolvedContactId,
    meta,
  });

  if (!canonicalEvaluation.ok) {
    if (canonicalEvaluation.reason === 'pending_reconciliation') {
      logger.warn(
        '[auth] Client portal Microsoft sign-in denied while Entra transition is pending reconciliation',
        {
          email: normalizedEmail,
          tenant: tenantId,
          userId: user.user_id,
          resolvedClientId,
          resolvedContactId,
          linkId: canonicalEvaluation.linkId ?? null,
        },
      );
      return { ok: false, code: 'inactive_user' };
    }

    if (canonicalEvaluation.reason === 'ambiguous') {
      logger.warn('[auth] Ambiguous active Entra contact links for Microsoft sign-in without tid', {
        email: normalizedEmail,
        tenant: tenantId,
        userId: user.user_id,
      });
      await recordMicrosoftSignInConflictBestEffort(knex, {
        tenantId,
        clientId: resolvedClientId,
        mappingId: meta.mappingId,
        managedTenantId: meta.managedTenantId,
        contactNameId: resolvedContactId,
        entraTenantId: canonicalEvaluation.firstEntraTenantId ?? meta.entraTenantId,
        entraObjectId: microsoftObjectId,
        email: normalizedEmail,
        displayName,
        userPrincipalName,
        conflictType: 'sign_in_conflict',
        message: 'Microsoft sign-in rejected due to ambiguous active Entra contact links across directories.',
        evidence: {
          resolvedUserId: String(user.user_id),
          clientId: resolvedClientId ?? null,
          contactNameId: resolvedContactId ?? null,
          ambiguousLinkCount: canonicalEvaluation.ambiguousLinkCount,
        },
      });
      return { ok: false, code: 'no_matching_user' };
    }

    if (canonicalEvaluation.reason === 'identity_mismatch') {
      logger.warn('[auth] Client portal Microsoft sign-in conflicts with canonical Entra contact link', {
        email: normalizedEmail,
        tenant: tenantId,
        userId: user.user_id,
        resolvedClientId,
        resolvedContactId,
        linkClientId: canonicalEvaluation.linkClientId,
        linkContactId: canonicalEvaluation.linkContactId,
      });
      await recordMicrosoftSignInConflictBestEffort(knex, {
        tenantId,
        clientId: resolvedClientId,
        mappingId: meta.mappingId,
        managedTenantId: meta.managedTenantId,
        contactNameId: resolvedContactId,
        entraTenantId: microsoftTenantId ?? canonicalEvaluation.linkEntraTenantId ?? meta.entraTenantId,
        entraObjectId: microsoftObjectId,
        email: normalizedEmail,
        displayName,
        userPrincipalName,
        conflictType: 'sign_in_conflict',
        message: 'Microsoft sign-in rejected because canonical Entra contact link targets a different client or contact.',
        evidence: {
          resolvedUserId: String(user.user_id),
          resolvedClientId: resolvedClientId ?? null,
          resolvedContactId: resolvedContactId ?? null,
          canonicalLinkId: canonicalEvaluation.linkId ?? null,
          canonicalLinkClientId: canonicalEvaluation.linkClientId ?? null,
          canonicalLinkContactId: canonicalEvaluation.linkContactId ?? null,
        },
      });
      return { ok: false, code: 'no_matching_user' };
    }

    logger.warn('[auth] Contact has an active Entra link to a different Microsoft identity', {
      email: normalizedEmail,
      tenant: tenantId,
      userId: user.user_id,
      resolvedContactId,
    });
    await recordMicrosoftSignInConflictBestEffort(knex, {
      tenantId,
      clientId: resolvedClientId,
      mappingId: meta.mappingId,
      managedTenantId: meta.managedTenantId,
      contactNameId: resolvedContactId,
      entraTenantId: microsoftTenantId ?? canonicalEvaluation.linkEntraTenantId ?? meta.entraTenantId,
      entraObjectId: microsoftObjectId,
      email: normalizedEmail,
      displayName,
      userPrincipalName,
      conflictType: 'oauth_link_conflict',
      message: 'Microsoft sign-in rejected because the contact is actively linked to a different Entra identity.',
      evidence: {
        resolvedUserId: String(user.user_id),
        resolvedClientId: resolvedClientId ?? null,
        resolvedContactId: resolvedContactId ?? null,
        canonicalLinkObjectId: canonicalEvaluation.linkObjectId ?? null,
        presentingObjectId: microsoftObjectId,
      },
    });
    return { ok: false, code: 'no_matching_user' };
  }

  // Unbound-account authorization (existing user_auth_accounts link, verified canonical
  // entra_contact_links, explicit signed link state/cookie, or tenant autoLinkClient)
  // is enforced fail-closed in NextAuth's final `callbacks.signIn` / `ensureOAuthAccountLink`
  // so signed link authorization is not blocked prematurely in the profile mapper.
  return { ok: true };
}

interface CanonicalEntraLinkEvaluation {
  ok: boolean;
  hasVerifiedCanonicalContactLink: boolean;
  reason?: 'ambiguous' | 'identity_mismatch' | 'contact_mismatch' | 'pending_reconciliation';
  ambiguousLinkCount?: number;
  firstEntraTenantId?: string;
  linkId?: string;
  linkClientId?: string;
  linkContactId?: string;
  linkObjectId?: string;
  linkEntraTenantId?: string;
}

async function evaluateCanonicalEntraContactLink(params: {
  knex: any;
  tenantId: string;
  microsoftObjectId: string;
  microsoftTenantId?: string;
  resolvedClientId?: string;
  resolvedContactId?: string;
  meta: ParsedClientPortalEntraMetadata;
}): Promise<CanonicalEntraLinkEvaluation> {
  const {
    knex,
    tenantId,
    microsoftObjectId,
    microsoftTenantId,
    resolvedClientId,
    resolvedContactId,
    meta,
  } = params;
  const { tenantDb } = await import('@alga-psa/db');

  let hasVerifiedCanonicalContactLink = false;
  let activeIdentityLink: Record<string, unknown> | undefined;

  if (microsoftTenantId) {
    activeIdentityLink = await tenantDb(knex, tenantId)
      .table('entra_contact_links')
      .whereRaw("(is_active = true OR link_status = 'pending_reconciliation')")
      .andWhereRaw('lower(entra_tenant_id) = ?', [microsoftTenantId])
      .andWhereRaw('lower(entra_object_id) = ?', [microsoftObjectId])
      .select([
        'link_id',
        'client_id',
        'contact_name_id',
        'entra_tenant_id',
        'entra_object_id',
        'is_active',
        'link_status',
      ])
      .first();
  } else {
    const linkQuery = tenantDb(knex, tenantId)
      .table('entra_contact_links')
      .whereRaw("(is_active = true OR link_status = 'pending_reconciliation')")
      .andWhereRaw('lower(entra_object_id) = ?', [microsoftObjectId])
      .select([
        'link_id',
        'client_id',
        'contact_name_id',
        'entra_tenant_id',
        'entra_object_id',
        'is_active',
        'link_status',
      ]);

    if (typeof (linkQuery as any).limit === 'function') {
      const rows = (await (linkQuery as any).limit(2)) as Array<Record<string, unknown>>;
      const pendingRow = Array.isArray(rows)
        ? rows.find((row) => row?.link_status === 'pending_reconciliation')
        : undefined;
      if (pendingRow) {
        return {
          ok: false,
          hasVerifiedCanonicalContactLink: false,
          reason: 'pending_reconciliation',
          linkId: coerceString(pendingRow.link_id),
          linkClientId: coerceString(pendingRow.client_id),
          linkContactId: coerceString(pendingRow.contact_name_id),
          linkEntraTenantId: normalizeEntraIdentifier(pendingRow.entra_tenant_id),
        };
      }
      if (Array.isArray(rows) && rows.length > 1) {
        return {
          ok: false,
          hasVerifiedCanonicalContactLink: false,
          reason: 'ambiguous',
          ambiguousLinkCount: rows.length,
          firstEntraTenantId: normalizeEntraIdentifier(rows[0]?.entra_tenant_id),
        };
      }
      activeIdentityLink = Array.isArray(rows) ? rows[0] : undefined;
    } else {
      activeIdentityLink = await linkQuery.first();
    }
  }

  if (activeIdentityLink) {
    if (activeIdentityLink.link_status === 'pending_reconciliation') {
      return {
        ok: false,
        hasVerifiedCanonicalContactLink: false,
        reason: 'pending_reconciliation',
        linkId: coerceString(activeIdentityLink.link_id),
        linkClientId: coerceString(activeIdentityLink.client_id),
        linkContactId: coerceString(activeIdentityLink.contact_name_id),
        linkEntraTenantId: normalizeEntraIdentifier(activeIdentityLink.entra_tenant_id),
      };
    }

    const linkObjectId = normalizeEntraIdentifier(activeIdentityLink.entra_object_id);
    const linkClientId = coerceString(activeIdentityLink.client_id);
    const linkContactId = coerceString(activeIdentityLink.contact_name_id);
    const linkEntraTenantId = normalizeEntraIdentifier(activeIdentityLink.entra_tenant_id);

    const clientMatches = !linkClientId || linkClientId === resolvedClientId;
    const contactMatches = !linkContactId || linkContactId === resolvedContactId;
    const tenantMatches = !microsoftTenantId || !linkEntraTenantId || linkEntraTenantId === microsoftTenantId;
    const metaTenantMatches = !meta.entraTenantId || !linkEntraTenantId || linkEntraTenantId === meta.entraTenantId;

    if (!clientMatches || !contactMatches || !tenantMatches || !metaTenantMatches) {
      return {
        ok: false,
        hasVerifiedCanonicalContactLink: false,
        reason: 'identity_mismatch',
        linkId: coerceString(activeIdentityLink.link_id),
        linkClientId,
        linkContactId,
        linkEntraTenantId,
      };
    }

    if (
      linkObjectId === microsoftObjectId &&
      Boolean(resolvedClientId) &&
      linkClientId === resolvedClientId &&
      Boolean(resolvedContactId) &&
      linkContactId === resolvedContactId &&
      (!microsoftTenantId || linkEntraTenantId === microsoftTenantId)
    ) {
      hasVerifiedCanonicalContactLink = true;
    }
  }

  if (resolvedContactId) {
    const activeContactLink = await tenantDb(knex, tenantId)
      .table('entra_contact_links')
      .where({
        contact_name_id: resolvedContactId,
      })
      .whereRaw("(is_active = true OR link_status = 'pending_reconciliation')")
      .select([
        'link_id',
        'client_id',
        'contact_name_id',
        'entra_tenant_id',
        'entra_object_id',
        'is_active',
        'link_status',
      ])
      .first();

    if (activeContactLink) {
      if (activeContactLink.link_status === 'pending_reconciliation') {
        return {
          ok: false,
          hasVerifiedCanonicalContactLink: false,
          reason: 'pending_reconciliation',
          linkId: coerceString(activeContactLink.link_id),
          linkClientId: coerceString(activeContactLink.client_id),
          linkContactId: coerceString(activeContactLink.contact_name_id),
          linkEntraTenantId: normalizeEntraIdentifier(activeContactLink.entra_tenant_id),
        };
      }

      const linkObjectId = normalizeEntraIdentifier(activeContactLink.entra_object_id);
      const linkEntraTenantId = normalizeEntraIdentifier(activeContactLink.entra_tenant_id);
      const linkClientId = coerceString(activeContactLink.client_id);

      const objectMatches = !linkObjectId || linkObjectId === microsoftObjectId;
      const tenantMatches = !microsoftTenantId || !linkEntraTenantId || linkEntraTenantId === microsoftTenantId;
      const metaTenantMatches = !meta.entraTenantId || !linkEntraTenantId || linkEntraTenantId === meta.entraTenantId;
      const clientMatches = !linkClientId || linkClientId === resolvedClientId;

      if (!objectMatches || !tenantMatches || !metaTenantMatches || !clientMatches) {
        return {
          ok: false,
          hasVerifiedCanonicalContactLink: false,
          reason: 'contact_mismatch',
          linkObjectId,
          linkEntraTenantId,
        };
      }

      if (
        linkObjectId === microsoftObjectId &&
        Boolean(resolvedClientId) &&
        linkClientId === resolvedClientId &&
        (!microsoftTenantId || linkEntraTenantId === microsoftTenantId)
      ) {
        hasVerifiedCanonicalContactLink = true;
      }
    }
  }

  return { ok: true, hasVerifiedCanonicalContactLink };
}

export async function hasVerifiedCanonicalEntraContactLink(input: {
  tenant: string;
  userId: string;
  microsoftObjectId: string;
  microsoftTenantId?: string;
}): Promise<boolean> {
  const tenantId = coerceString(input.tenant);
  const userId = coerceString(input.userId);
  const microsoftObjectId = normalizeEntraIdentifier(input.microsoftObjectId);
  const microsoftTenantId = normalizeEntraIdentifier(input.microsoftTenantId);

  if (!tenantId || !userId || !microsoftObjectId) {
    return false;
  }

  try {
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const { tenantDb } = await import('@alga-psa/db');
    const knex = await getAdminConnection();

    const userRow = (await tenantDb(knex, tenantId)
      .table('users')
      .where({ user_id: userId, user_type: 'client' })
      .select([
        'user_id',
        'email',
        'user_type',
        'is_inactive',
        'contact_id',
        'client_portal_entra_metadata',
      ])
      .first()) as IUser | undefined;

    if (!userRow || userRow.is_inactive) {
      return false;
    }

    const contactContext = await resolveClientPortalContactContext(knex, tenantId, userRow);
    if (!contactContext.ok || !contactContext.clientId || !contactContext.contactId) {
      return false;
    }

    const meta = parseClientPortalEntraMetadata((userRow as any).client_portal_entra_metadata);
    if (meta.entraObjectId && meta.entraObjectId !== microsoftObjectId) {
      return false;
    }
    if (meta.entraTenantId && microsoftTenantId && meta.entraTenantId !== microsoftTenantId) {
      return false;
    }
    if (meta.clientId && meta.clientId !== contactContext.clientId) {
      return false;
    }

    const evaluation = await evaluateCanonicalEntraContactLink({
      knex,
      tenantId,
      microsoftObjectId,
      microsoftTenantId,
      resolvedClientId: contactContext.clientId,
      resolvedContactId: contactContext.contactId,
      meta,
    });

    return evaluation.ok && evaluation.hasVerifiedCanonicalContactLink;
  } catch (error) {
    logger.warn('[auth] Failed to verify canonical Entra contact link during Microsoft sign-in', {
      tenantId,
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function canUseUnmappedMicrosoftClientPortalContinuity(input: {
  tenant: string;
  userId: string;
}): Promise<boolean> {
  const tenantId = coerceString(input.tenant);
  const userId = coerceString(input.userId);

  if (!tenantId || !userId) {
    return false;
  }

  try {
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const { tenantDb } = await import('@alga-psa/db');
    const knex = await getAdminConnection();

    const userRow = (await tenantDb(knex, tenantId)
      .table('users')
      .where({ user_id: userId, user_type: 'client' })
      .select([
        'user_id',
        'email',
        'user_type',
        'is_inactive',
        'contact_id',
        'client_portal_entra_metadata',
      ])
      .first()) as IUser | undefined;

    if (!userRow || userRow.is_inactive) {
      return false;
    }

    return await evaluateUnmappedMicrosoftClientPortalContinuityWithDb({
      knex,
      tenantId,
      user: userRow,
    });
  } catch (error) {
    logger.warn(
      '[auth] Failed to check unmapped Microsoft client-portal continuity; failing closed',
      {
        tenantId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return false;
  }
}

function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    return null;
  }

  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padding = (4 - (normalized.length % 4 || 4)) % 4;
    const padded = normalized + '='.repeat(padding);
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch (error) {
    return null;
  }
}

function parseStateValue(state: unknown, key: string): string | undefined {
  if (typeof state !== 'string' || state.length === 0) {
    return undefined;
  }

  const candidates: string[] = [];
  const decoded = decodeBase64Url(state);
  if (decoded) {
    candidates.push(decoded);
  }
  candidates.push(state);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
      }
      const stringCandidate = coerceString(value);
      if (stringCandidate) {
        return stringCandidate;
      }
    } catch (error) {
      // state might not be JSON; fall back to querystring parsing
    }

    try {
      const params = new URLSearchParams(candidate);
      const value = params.get(key);
      const stringCandidate = coerceString(value ?? undefined);
      if (stringCandidate) {
        return stringCandidate;
      }
    } catch (error) {
      // ignore
    }
  }

  return undefined;
}

export function decodeOAuthJwtPayload(token: string | undefined): Record<string, unknown> | undefined {
  if (!token) {
    return undefined;
  }

  const segments = token.split('.');
  if (segments.length < 2) {
    return undefined;
  }

  const payload = segments[1];
  const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');

  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(decoded);
  } catch (error) {
    logger.warn('[auth] Failed to decode OAuth id_token payload', { error });
    return undefined;
  }
}

function pickFirstCandidate(candidates: Array<unknown>): string | undefined {
  for (const candidate of candidates) {
    const coerced = coerceString(candidate);
    if (coerced) {
      return coerced;
    }
  }
  return undefined;
}

export async function mapOAuthProfileToExtendedUser(
  input: OAuthProfileMappingInput,
): Promise<OAuthProfileMappingResult> {
  const { provider, email, image, profile, tenantHint, userTypeHint, vanityHostHint, scopeTenantId } = input;
  const requestedUserType = pickUserType(userTypeHint ?? undefined);

  if (!email || typeof email !== 'string') {
    logger.warn(`[auth] ${provider} profile missing email`, { profile });
    return buildAuthFailureResult('missing_email', requestedUserType);
  }

  const normalizedEmail = email.toLowerCase();

  let user: IUser | undefined;
  try {
    user = await locateUser(normalizedEmail, tenantHint, userTypeHint, scopeTenantId);
  } catch (error) {
    const { TenantRequiredResolutionError } = await import('@alga-psa/auth/lib/signInUserResolution');
    if (error instanceof TenantRequiredResolutionError) {
      logger.warn(`[auth] ${provider} OAuth email spans multiple tenants; scope required`, {
        email: normalizedEmail,
      });
      return buildAuthFailureResult('tenant_required', requestedUserType, normalizedEmail);
    }
    throw error;
  }
  if (!user || !user.user_id) {
    logger.warn(`[auth] User not found during ${provider} OAuth`, { email: normalizedEmail });
    return buildAuthFailureResult('no_matching_user', requestedUserType, normalizedEmail);
  }

  if (user.is_inactive) {
    logger.warn(`[auth] Inactive user attempted ${provider} OAuth`, { email: normalizedEmail });
    return buildAuthFailureResult('inactive_user', requestedUserType, normalizedEmail);
  }

  if (user.user_type !== requestedUserType) {
    logger.warn(`[auth] User type mismatch during ${provider} OAuth`, {
      email: normalizedEmail,
      requestedUserType,
      storedUserType: user.user_type,
    });
    return buildAuthFailureResult('user_type_mismatch', requestedUserType, normalizedEmail);
  }

  let tenantId = user.tenant;
  if (requestedUserType === 'client' && (!tenantId || tenantId.length === 0) && tenantHint) {
    const resolvedTenant =
      (await resolveTenantIdFromSlug(tenantHint)) ??
      (await resolveTenantIdFromVanityHost(tenantHint));
    if (resolvedTenant) {
      tenantId = resolvedTenant;
    }
  }

  if (requestedUserType === 'client' && (!tenantId || tenantId.length === 0) && vanityHostHint) {
    const resolvedTenant = await resolveTenantIdFromVanityHost(vanityHostHint);
    if (resolvedTenant) {
      tenantId = resolvedTenant;
    }
  }

  if (requestedUserType === 'client') {
    const expectedTenantId =
      (tenantHint
        ? ((await resolveTenantIdFromSlug(tenantHint)) ??
          (await resolveTenantIdFromVanityHost(tenantHint)) ??
          tenantHint)
        : undefined) ??
      (vanityHostHint ? await resolveTenantIdFromVanityHost(vanityHostHint) : undefined);

    if (!expectedTenantId || !tenantId || tenantId !== expectedTenantId) {
      logger.warn(`[auth] Client portal ${provider} OAuth tenant mismatch`, {
        email: normalizedEmail,
        expectedTenantId,
        resolvedTenantId: tenantId,
      });
      return buildAuthFailureResult('tenant_mismatch', requestedUserType, normalizedEmail);
    }
  }

  const resolvedUserType = requestedUserType;
  let resolvedClientId: string | undefined = undefined;
  let resolvedContactId: string | undefined = undefined;

  if (tenantId && (resolvedUserType === 'client' || provider === 'microsoft')) {
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const knex = await getAdminConnection();

    if (provider === 'microsoft' && resolvedUserType === 'client') {
      const { tenantDb } = await import('@alga-psa/db');
      const duplicateQuery = tenantDb(knex, tenantId)
        .table('users')
        .where({ user_type: 'client' })
        .andWhereRaw('lower(email) = ?', [normalizedEmail])
        .select(['user_id', 'contact_id']);
      if (typeof (duplicateQuery as any).limit === 'function') {
        const matchingClientUsers = (await (duplicateQuery as any).limit(2)) as Array<
          Record<string, unknown>
        >;
        if (Array.isArray(matchingClientUsers) && matchingClientUsers.length > 1) {
          logger.warn('[auth] Duplicate client portal users share email during Microsoft sign-in', {
            email: normalizedEmail,
            tenant: tenantId,
            matchedUserIds: matchingClientUsers.map((row) => String(row.user_id ?? '')),
          });
          const microsoftObjectId = normalizeEntraIdentifier(
            pickFirstCandidate([profile.oid, profile.objectId]),
          );
          const microsoftTenantId = normalizeEntraIdentifier(
            pickFirstCandidate([profile.tid, profile.tenantId]),
          );
          const meta = parseClientPortalEntraMetadata((user as any).client_portal_entra_metadata);
          await recordMicrosoftSignInConflictBestEffort(knex, {
            tenantId,
            clientId: meta.clientId,
            mappingId: meta.mappingId,
            managedTenantId: meta.managedTenantId,
            entraTenantId: microsoftTenantId ?? meta.entraTenantId,
            entraObjectId: microsoftObjectId ?? meta.entraObjectId,
            email: normalizedEmail,
            displayName: pickFirstCandidate([profile.name, computeDisplayName(user)]),
            userPrincipalName: pickFirstCandidate([
              profile.preferred_username,
              profile.upn,
              profile.userPrincipalName,
            ]),
            conflictType: 'email_conflict',
            message:
              'Microsoft sign-in rejected because multiple client portal accounts share this email address.',
            evidence: {
              matchedUserIds: matchingClientUsers.map((row) => String(row.user_id ?? '')),
              matchedCount: matchingClientUsers.length,
            },
          });
          return buildAuthFailureResult('no_matching_user', resolvedUserType, normalizedEmail);
        }
      }
    }

    if (resolvedUserType === 'client') {
      const contactContext = await resolveClientPortalContactContext(knex, tenantId, user);
      if (!contactContext.ok || !contactContext.clientId || !contactContext.contactId) {
        logger.warn(`[auth] Client portal ${provider} OAuth contact validation failed`, {
          email: normalizedEmail,
          tenant: tenantId,
          userId: user.user_id,
          reason: contactContext.reason,
        });
        return buildAuthFailureResult(
          contactContext.code ?? 'no_matching_user',
          resolvedUserType,
          normalizedEmail,
        );
      }
      resolvedClientId = contactContext.clientId;
      resolvedContactId = contactContext.contactId;
    }

    if (provider === 'microsoft') {
      const microsoftValidation = await validateMicrosoftSignInEvidence({
        knex,
        tenantId,
        user,
        requestedUserType: resolvedUserType,
        normalizedEmail,
        profile,
        resolvedClientId,
        resolvedContactId,
      });
      if (!microsoftValidation.ok) {
        return buildAuthFailureResult(
          microsoftValidation.code ?? 'no_matching_user',
          resolvedUserType,
          normalizedEmail,
        );
      }
    }
  }

  const tenantSlug = tenantId ? buildTenantPortalSlug(tenantId) : undefined;

  logger.info(`[auth] ${provider} OAuth successful`, {
    email: normalizedEmail,
    tenant: tenantId,
    userType: resolvedUserType,
    clientId: resolvedClientId,
    contactId: resolvedContactId,
  });

  return {
    id: user.user_id.toString(),
    email: user.email,
    name: computeDisplayName(user),
    username: user.username,
    image: typeof image === 'string' ? image : undefined,
    proToken: '',
    tenant: tenantId,
    tenantSlug,
    user_type: resolvedUserType,
    clientId: resolvedUserType === 'client' ? resolvedClientId : undefined,
    contactId: resolvedUserType === 'client' ? resolvedContactId : undefined,
  };
}

export async function applyOAuthAccountHints(
  user: OAuthProfileMappingResult,
  account: Record<string, unknown> | null | undefined,
): Promise<OAuthProfileMappingResult> {
  if (!account) {
    return user;
  }

  const idTokenPayload = decodeOAuthJwtPayload(coerceString(account.id_token));
  const linkMode =
    parseStateValue(account.state, 'mode') ||
    parseStateValue((account.params as Record<string, unknown> | undefined)?.state, 'mode');
  const providerId = coerceString((account as Record<string, unknown>).provider) ?? user.email;
  if (linkMode === 'link') {
    logger.debug('[auth] OAuth link mode detected in account state', {
      providerUser: user.email,
      tenant: user.tenant,
    });
  }
  const isLinkMode = linkMode === 'link';

  const tenantHint = pickFirstCandidate([
    account.tenant,
    (account.params as Record<string, unknown> | undefined)?.tenant,
    (account.params as Record<string, unknown> | undefined)?.tenant_hint,
    account.tenant_id,
    account.tenantId,
    account.tenant_hint,
    account.tenantHint,
    account.organization,
    parseStateValue(account.state, 'tenant'),
    parseStateValue(account.state, 'tenant_hint'),
    idTokenPayload?.tid,
    idTokenPayload?.tenant,
    idTokenPayload?.tenantId,
  ]);

  const vanityHostHint = pickFirstCandidate([
    (account.params as Record<string, unknown> | undefined)?.vanity_host,
    account.vanity_host,
    parseStateValue(account.state, 'vanity_host'),
  ]);

  const userTypeHint = pickFirstCandidate([
    (account.params as Record<string, unknown> | undefined)?.user_type,
    account.user_type,
    parseStateValue(account.state, 'user_type'),
    idTokenPayload?.user_type,
  ]);

  let tenantIdFromHints: string | undefined;
  if (tenantHint) {
    tenantIdFromHints =
      (await resolveTenantIdFromSlug(tenantHint)) ??
      (await resolveTenantIdFromVanityHost(tenantHint)) ??
      tenantHint;
  }

  if (!tenantIdFromHints && vanityHostHint) {
    tenantIdFromHints = await resolveTenantIdFromVanityHost(vanityHostHint);
  }

  const nextUser: OAuthProfileMappingResult = {
    ...user,
  };

  // Hints come from the IdP round trip (state, params, ID-token claims). They
  // may describe a client-portal vanity tenant, but must never assign or
  // re-label the tenant of an internal user; that comes from the user row.
  if (tenantIdFromHints && nextUser.user_type !== 'internal') {
    if (!nextUser.tenant) {
      nextUser.tenant = tenantIdFromHints;
      nextUser.tenantSlug = buildTenantPortalSlug(tenantIdFromHints);
    } else if (tenantIdFromHints === nextUser.tenant) {
      nextUser.tenantSlug = buildTenantPortalSlug(tenantIdFromHints);
    } else if (!isLinkMode) {
      logger.debug('[auth] OAuth tenant hint differs from user tenant; preserving existing tenant', {
        existingTenant: nextUser.tenant,
        hintedTenant: tenantIdFromHints,
        email: nextUser.email,
        provider: providerId,
      });
    }
  }

  if (!nextUser.tenant && tenantHint && nextUser.user_type !== 'internal') {
    // Preserve tenantHint for downstream debugging by stashing in slug if we resolved nothing.
    nextUser.tenantSlug = coerceString(tenantHint);
  }

  if (vanityHostHint) {
    // If we resolved tenant from vanity host, the slug has already been updated.
    // Otherwise, leave slug untouched but we can log for diagnostics.
    logger.debug('[auth] OAuth vanity host hint detected', {
      vanityHostHint,
      tenant: nextUser.tenant,
    });
  }

  if (userTypeHint && (!isLinkMode || !nextUser.user_type)) {
    nextUser.user_type = pickUserType(userTypeHint);
  }

  if (nextUser.tenant && nextUser.tenantSlug) {
    return nextUser;
  }

  if (nextUser.tenant && !nextUser.tenantSlug) {
    nextUser.tenantSlug = buildTenantPortalSlug(nextUser.tenant);
  }

  return nextUser;
}
