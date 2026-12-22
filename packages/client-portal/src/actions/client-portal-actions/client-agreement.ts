'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { isFeatureFlagEnabled } from '@alga-psa/core';
import { isLicenseDistributionTenant } from '@alga-psa/licensing';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  CURRENT_MASTER_TERMS,
} from '@alga-psa/licensing/lib/agreement-terms';
import {
  AgreementAcceptanceValidationError,
  getCurrentAgreementAcceptanceForClient,
  getLatestAcceptanceForUser,
  recordAgreementAcceptance,
  type AgreementAcceptanceRecord,
} from '@alga-psa/licensing/lib/agreement-acceptance';
import { CLICKWRAP_RELEASE_FLAG } from '../../agreements/clickwrapFeatureFlag';

export interface AgreementDescriptor {
  contentHash: string;
  agreementId: string;
  version: string;
  effectiveDate: string;
  title: string;
  shortTitle: string;
}

export interface AcceptanceSummary {
  acceptanceId: string;
  agreementId: string;
  version: string;
  contentHash: string;
  acceptedAt: string;
  typedConfirmation: string;
  isCurrent: boolean;
}

export interface AgreementAcceptanceState {
  enabled: boolean;
  agreement: AgreementDescriptor | null;
  acceptance: AcceptanceSummary | null;
  /** True when the acting user belongs to a client company. */
  clientId: string | null;
  /**
   * Whether the user's CLIENT company has accepted the current version. This
   * is the predicate the install gate enforces (any user of the company may
   * accept on its behalf), so blocked-state UI must key on it — never on the
   * acting user's personal acceptance alone.
   */
  clientHasCurrentAcceptance: boolean;
}

function toSummary(record: AgreementAcceptanceRecord): AcceptanceSummary {
  return {
    acceptanceId: record.acceptanceId,
    agreementId: record.agreementId,
    version: record.version,
    contentHash: record.contentHash,
    acceptedAt: record.acceptedAt.toISOString(),
    typedConfirmation: record.typedConfirmation,
    isCurrent: record.isCurrent,
  };
}

function toDescriptor(): AgreementDescriptor {
  return {
    contentHash: CURRENT_MASTER_TERMS.contentHash,
    agreementId: CURRENT_MASTER_TERMS.agreementId,
    version: CURRENT_MASTER_TERMS.version,
    effectiveDate: CURRENT_MASTER_TERMS.effectiveDate,
    title: CURRENT_MASTER_TERMS.title,
    shortTitle: CURRENT_MASTER_TERMS.shortTitle,
  };
}

/** Resolve the portal user's client id from their contact, mirroring getClientLicenses. */
async function resolvePortalClientId(
  db: ReturnType<typeof tenantDb>,
  user: IUserWithRoles
): Promise<string | null> {
  if (!user.contact_id) return null;
  const contact = await db
    .table('contacts')
    .where({ contact_name_id: user.contact_id })
    .first('client_id');
  return (contact?.client_id as string | undefined) ?? null;
}

async function requestClientContext(): Promise<{ ipAddress: string | null; userAgent: string | null }> {
  try {
    const { headers } = await import('next/headers.js');
    const headerValues = await headers();
    return {
      ipAddress: headerValues.get('x-forwarded-for') ?? headerValues.get('x-real-ip') ?? null,
      userAgent: headerValues.get('user-agent') ?? null,
    };
  } catch {
    // Outside a request scope (e.g. tests) there are no headers.
    return { ipAddress: null, userAgent: null };
  }
}

/**
 * Returns the current clickwrap state for the signed-in portal user:
 * whether the surface is enabled by the release flag, the agreement that is
 * currently published, the user's latest acceptance (if any), and — when the
 * user belongs to a client company — whether that company has accepted the
 * current version (the predicate the install gate enforces).
 */
export const getAgreementAcceptanceState = withAuth(
  async (user: IUserWithRoles): Promise<AgreementAcceptanceState> => {
    // Non-distribution tenants never see the surface; same disabled shape as
    // flag-off, checked before the flag and with no DB access.
    const enabled =
      isLicenseDistributionTenant(user.tenant) &&
      (await isFeatureFlagEnabled(CLICKWRAP_RELEASE_FLAG, {
        tenantId: user.tenant,
        userId: user.user_id,
      }));

    // Flag off / not the distribution tenant: report disabled without touching the DB (true no-op).
    if (!enabled) {
      return {
        enabled: false,
        agreement: null,
        acceptance: null,
        clientId: null,
        clientHasCurrentAcceptance: false,
      };
    }

    const { knex, tenant } = await createTenantKnex();
    if (!tenant) {
      return {
        enabled: true,
        agreement: toDescriptor(),
        acceptance: null,
        clientId: null,
        clientHasCurrentAcceptance: false,
      };
    }

    const db = tenantDb(knex, tenant);
    const latest = await getLatestAcceptanceForUser(db, { userId: user.user_id });
    const clientId = await resolvePortalClientId(db, user);
    const clientHasCurrentAcceptance = clientId
      ? (await getCurrentAgreementAcceptanceForClient(db, { clientId })) !== null
      : false;

    return {
      enabled: true,
      agreement: toDescriptor(),
      acceptance: latest ? toSummary(latest) : null,
      clientId,
      clientHasCurrentAcceptance,
    };
  }
);

export type AcceptMasterTermsResult =
  | { success: true; acceptance: AcceptanceSummary }
  | {
      success: false;
      code: 'not-enabled' | 'typed-confirmation-invalid' | 'scroll-evidence-invalid' | 'error';
      message: string;
    };

export interface AcceptMasterTermsInput {
  /** The raw confirmation value the user typed (never rewritten). */
  typedConfirmation: string;
  /** Scroll-completion evidence reported by the client (validated server-side). */
  scrollEvidence: unknown;
}

/**
 * Records durable acceptance of the current Master Terms version for the acting
 * portal user (and, via their contact, their client company). Server-side it
 * re-validates typed confirmation, terms identity, and scroll completion, then
 * stamps the row with the served version + content hash. Idempotent per version.
 */
export const acceptMasterTerms = withAuth(
  async (user: IUserWithRoles, { tenant }: { tenant: string }, input: AcceptMasterTermsInput) => {
    const enabled =
      isLicenseDistributionTenant(tenant) &&
      (await isFeatureFlagEnabled(CLICKWRAP_RELEASE_FLAG, {
        tenantId: tenant,
        userId: user.user_id,
      }));
    if (!enabled) {
      return { success: false as const, code: 'not-enabled' as const, message: 'Not enabled.' };
    }

    // Client-portal users only. An acceptance is meaningful only when it can be
    // attributed to a client company (that is what the install gate checks), so
    // an internal/MSP caller must not be able to persist a clientless row — it
    // could never satisfy the gate yet would silently consume the
    // (user, agreement, version) unique slot.
    if (user.user_type !== 'client' || !user.contact_id) {
      return {
        success: false as const,
        code: 'error' as const,
        message: 'A client portal user is required to accept the agreement.',
      };
    }

    const { knex, tenant: contextTenant } = await createTenantKnex();
    if (!contextTenant) {
      return {
        success: false as const,
        code: 'error' as const,
        message: 'Tenant context is unavailable.',
      };
    }

    const requestContext = await requestClientContext();

    try {
      // The client id is derived server-side from the portal user's contact, never
      // taken from the caller. Refuse to record when it cannot be resolved so no
      // acceptance is ever written without a client company behind it.
      const clientId = await resolvePortalClientId(tenantDb(knex, contextTenant), user);
      if (!clientId) {
        return {
          success: false as const,
          code: 'error' as const,
          message: 'A client portal user is required to accept the agreement.',
        };
      }
      const { record } = await withTransaction(knex, async (trx) => {
        const db = tenantDb(trx, contextTenant);
        return recordAgreementAcceptance(db, {
          tenant: contextTenant,
          userId: user.user_id,
          clientId,
          typedConfirmation: input.typedConfirmation,
          scrollEvidence: input.scrollEvidence,
          ipAddress: requestContext.ipAddress,
          userAgent: requestContext.userAgent,
        });
      });

      return { success: true as const, acceptance: toSummary(record) };
    } catch (error) {
      if (error instanceof AgreementAcceptanceValidationError) {
        return { success: false as const, code: error.code, message: error.message };
      }
      console.error('acceptMasterTerms failed:', error);
      return {
        success: false as const,
        code: 'error' as const,
        message: 'Acceptance could not be recorded. Please try again.',
      };
    }
  }
);
