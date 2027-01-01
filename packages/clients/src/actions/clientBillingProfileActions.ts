'use server'

import { Knex } from 'knex';
import { algapayTables, createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { CLIENT_BILLING_WRITE_PERMISSION } from '@alga-psa/auth/lib/clientBillingProjection';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { listClientBillingProfiles } from '@alga-psa/shared/billingClients/billingProfiles';
import {
  BILLING_PROFILE_SETTINGS_FIELDS,
  BillingProfileRuleError,
  createBillingProfile,
  deleteBillingProfile,
  updateBillingProfile,
  type ClientBillingProfileSettingsInput,
} from '@alga-psa/shared/billingClients/billingProfileMutations';
import {
  assertAssignableBillingProfile,
  BillingProfileAssignmentError,
  resolveContractLineOwnerClientId,
  setContractLineBillingProfile,
} from '@alga-psa/shared/billingClients/billingProfileAssignment';
import {
  previewProfileCadenceChange,
  withProfileCadenceSync,
  type ProfileCadenceChangePreview,
} from '@alga-psa/shared/billingClients/billingProfileCadenceSync';
import { listProfileOwnCycles, type ProfileOwnCycle } from '@alga-psa/shared/billingClients/billingProfileCadence';
import {
  resolveEffectiveBillingIdentity,
  type EffectiveBillingIdentity,
} from '@alga-psa/shared/billingClients/billingProfileSettings';
import { assertContractLineClientScope } from '@alga-psa/shared/billingClients/contractClientScope';
import { profileBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import type { PaymentTerm } from '@alga-psa/shared/billingClients/paymentTermRules';
import { listPaymentTerms, findPaymentTerm, resolveTenantDefaultPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { isMissingPaymentRelation, listPaymentMethods, PAYMENT_METHODS_TABLE } from '@alga-psa/shared/billingClients/billingProfilePayments';
import {
  normalizePreferredPaymentMethod,
  type PreferredPaymentMethod,
} from '@alga-psa/shared/billingClients/paymentPreferences';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import logger from '@alga-psa/core/logger';
import type { AutopayOverviewResult } from '@alga-psa/types';
import { assertMspPermission, hasMspPermission } from '../lib/authHelpers';
import { disableBillingProfileAutopay, enrollBillingProfileAutopay, getAutopayProfileOverview, startSavedPaymentMethodSetup } from '../lib/autopayBridge';
import { headers } from 'next/headers';

/**
 * Billing profile CRUD (F035–F041, F044–F048, F052).
 *
 * A billing profile is a billing dimension orthogonal to the client tree: a
 * client may hold several, and contracts, contract lines, locations, tickets,
 * and projects point at one. Every client always has exactly one *default*
 * profile, which is what the charge-attribution chain terminates at — so these
 * actions guard that invariant rather than assuming it.
 */

export type { ClientBillingProfileSettingsInput } from '@alga-psa/shared/billingClients/billingProfileMutations';

export type ClientBillingProfileActionError = ActionMessageError | ActionPermissionError;

export interface ClientBillingProfile {
  billing_profile_id: string;
  client_id: string;
  name: string;
  is_default: boolean;
  is_active: boolean;
  is_system_managed_default: boolean;
  /** True when charges, contracts, or work items already reference the profile. */
  has_references?: boolean;
}

function billingProfileActionErrorFrom(error: unknown): ClientBillingProfileActionError | null {
  if (error instanceof RecordMutationNotFoundError) {
    return actionError(error.message, 'msp/clients:errors.client.notFound');
  }
  // The rule codes are the translation keys; the message is the English fallback.
  if (error instanceof BillingProfileRuleError) {
    return error.references.length > 0
      ? actionError(error.message, `msp/clients:errors.billingProfile.${error.code}`, { references: error.references.join(', ') })
      : actionError(error.message, `msp/clients:errors.billingProfile.${error.code}`);
  }
  if (error instanceof BillingProfileAssignmentError) {
    const key = error.code === 'noOwningClient' ? 'recordNotFound' : error.code;
    return actionError(error.message, `msp/clients:errors.billingProfile.${key}`);
  }
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (/unauthorized|not authenticated|must sign in/i.test(error.message)) {
      return permissionError('You must be signed in to manage billing profiles.', 'msp/clients:errors.billingProfile.signInRequired');
    }
  }

  const dbError = error as { code?: string; message?: string };
  if (dbError?.code === '23505') {
    return actionError('This client already has a default billing profile.', 'msp/clients:errors.billingProfile.duplicateDefault');
  }
  if (dbError?.code === '23503') {
    return actionError('The billing profile is still referenced and cannot be removed.', 'msp/clients:errors.billingProfile.stillReferenced');
  }
  // The F002 deferred guard raises a plain exception at COMMIT.
  if (typeof dbError?.message === 'string' && dbError.message.includes('no default profile')) {
    return actionError('A client must always have exactly one default billing profile.', 'msp/clients:errors.billingProfile.defaultRequired');
  }
  return null;
}

const assertCanRead = (user: any) =>
  assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read billing profiles');

const assertCanUpdate = (user: any) =>
  assertMspPermission(user, 'client', 'update', 'Permission denied: Cannot manage billing profiles');

/**
 * The client's billing profiles, default first.
 *
 * A single-profile client is not segmented, and the D6 invisibility rule keys
 * off exactly that: callers render no profile UI when this returns one row.
 * The default profile is provisioned on demand, so this never returns empty for
 * a client that exists.
 */
export const getClientBillingProfiles = withAuth(async (
  user,
  { tenant },
  clientId: string,
  options?: { includeInactive?: boolean },
): Promise<ClientBillingProfile[] | ClientBillingProfileActionError> => {
  try {
    await assertCanRead(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scope = await createClientScopeContext(trx, tenant, user);
      if (!await scope.permits('client', clientId)) throw new RecordMutationNotFoundError('client');
      return listClientBillingProfiles(trx, tenant, clientId, options);
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getClientAutopaySettings = withAuth(async (
  user,
  { tenant },
  clientId: string,
  billingProfileId: string,
): Promise<AutopayOverviewResult | ClientBillingProfileActionError> => {
  try {
    if (!await hasMspPermission(user, 'billing', 'read')) {
      return permissionError('You do not have permission to read auto-pay settings.', 'msp/clients:clientAutopay.readDenied');
    }
    const { knex } = await createTenantKnex();
    const profile = await tenantDb(knex, tenant).table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: billingProfileId }).first();
    if (profile) {
      const overview = await getAutopayProfileOverview(tenant, billingProfileId);
      if (overview) return overview;
    }
    return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
  } catch (error) {
    logger.error('[ClientBillingProfiles] Failed to load auto-pay settings', { tenant, clientId, billingProfileId, error });
    return actionError('Could not load auto-pay settings. Please try again.', 'msp/clients:clientAutopay.loadError');
  }
});

export const startClientAutopaySetup = withAuth(async (user, { tenant }, clientId: string, billingProfileId: string) => {
  await assertMspPermission(user, 'billing', 'update', 'Permission denied: Cannot manage auto-pay settings');
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    await authorizeRecordMutation(trx, {
      tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
    });
    const profile = await tenantDb(trx, tenant).table('client_billing_profiles').where({ client_id: clientId, billing_profile_id: billingProfileId, is_active: true }).first();
    if (!profile) throw new Error('Billing profile not found');
    return await startSavedPaymentMethodSetup(tenant, clientId, billingProfileId, undefined, true, trx);
  });
});

export const setClientAutopay = withAuth(async (user, { tenant }, input: { clientId: string; billingProfileId: string; paymentMethodId?: string; enabled: boolean; consentTextVersion: string; clientAuthorized?: boolean }) => {
  await assertMspPermission(user, 'billing', 'update', 'Permission denied: Cannot manage auto-pay settings');
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    await authorizeRecordMutation(trx, {
      tenant, user, resourceType: 'client', action: 'update', recordId: input.clientId,
    });
    const profile = await tenantDb(trx, tenant).table('client_billing_profiles').where({ client_id: input.clientId, billing_profile_id: input.billingProfileId }).first();
    if (!profile) throw new Error('Billing profile not found');
    if (!input.enabled) return await disableBillingProfileAutopay(tenant, input.billingProfileId, 'msp_request', user.user_id, trx);
    // Exclusive ownership (F012): prevent direct Stripe autopay when AlgaPay autopay is active on this profile.
    const activeAlgaPay = await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ billing_profile_id: input.billingProfileId, consent_status: 'active' })
      .first('billing_profile_id');
    if (activeAlgaPay) {
      throw new Error('AlgaPay auto-pay is active on this billing profile. Revoke AlgaPay consent before enabling direct auto-pay.');
    }
    if (!input.paymentMethodId) throw new Error('Select a payment method eligible for auto-pay');
    if (input.clientAuthorized !== true) throw new Error('Confirm that the client has authorized recurring charges');
    const requestHeaders = await headers();
    await enrollBillingProfileAutopay(tenant, input.billingProfileId, input.paymentMethodId, {
      userId: user.user_id, source: 'msp', consentTextVersion: input.consentTextVersion,
      ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? requestHeaders.get('x-real-ip'),
      userAgent: requestHeaders.get('user-agent'),
    }, trx);
    return true;
  });
});

async function assertClientInScope(trx: Knex.Transaction, tenant: string, user: any, clientId: string): Promise<void> {
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!(await scope.permits('client', clientId))) {
    throw new Error('Permission denied: This client is outside your client scope.');
  }
}

/**
 * Shared shape of the profile writes: permission, one transaction holding the tenant billing lock and then
 * update on the client, expected refusals as values. Profiles are billing settings, so a write needs
 * `billing:update` besides `client:update`; only a caller that stores nothing may pass `writesNothing`.
 */
async function runProfileWrite<T>(
  user: any,
  tenant: string,
  clientId: string,
  write: (trx: Knex.Transaction) => Promise<T>,
  options: { writesNothing?: boolean } = {},
): Promise<T | ClientBillingProfileActionError> {
  try {
    await assertCanUpdate(user);
    if (!options.writesNothing) {
      await assertMspPermission(
        user, CLIENT_BILLING_WRITE_PERMISSION.resource, CLIENT_BILLING_WRITE_PERMISSION.action,
        'Permission denied: Cannot manage billing profiles',
      );
    }
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      await authorizeRecordMutation(trx, { tenant, user, resourceType: 'client', action: 'update', recordId: clientId });
      return write(trx);
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

export const createClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; name: string },
): Promise<ClientBillingProfile | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, (trx) =>
    createBillingProfile(trx, tenant, { ...input, actorUserId: user.user_id })));

export const renameClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string; name: string },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await updateBillingProfile(trx, tenant, {
      clientId: input.clientId,
      billingProfileId: input.billingProfileId,
      name: input.name ?? '',
      actorUserId: user.user_id,
    });
    return { success: true as const };
  }));

/** Move the client's default to another profile (F039). */
export const setDefaultClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await updateBillingProfile(trx, tenant, { ...input, isDefault: true, actorUserId: user.user_id });
    return { success: true as const };
  }));

/** Archiving removes a profile from pickers without touching history (F038). */
export const archiveClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await updateBillingProfile(trx, tenant, { ...input, isActive: false, actorUserId: user.user_id });
    return { success: true as const };
  }));

export const unarchiveClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await updateBillingProfile(trx, tenant, { ...input, isActive: true, actorUserId: user.user_id });
    return { success: true as const };
  }));

/** Only for profiles nothing points at (F041); the refusal names what does. */
export const deleteClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await deleteBillingProfile(trx, tenant, input);
    return { success: true as const };
  }));

type ProfileAssignmentTarget =
  | { kind: 'contract'; clientContractId: string }
  | { kind: 'contract_line'; contractLineId: string }
  | { kind: 'location'; locationId: string }
  | { kind: 'ticket'; ticketId: string }
  | { kind: 'project'; projectId: string };

interface AssignmentSpec {
  table: string;
  keyColumn: string;
  keyField: string;
  profileColumn: string;
  clientColumn: string;
  tracksActor: boolean;
}

// Contract lines hang off a contract rather than a client, so they are assigned
// through `setContractLineBillingProfile`.
type DirectAssignmentKind = Exclude<ProfileAssignmentTarget['kind'], 'contract_line'>;

const ASSIGNMENT_TABLES: Record<DirectAssignmentKind, AssignmentSpec> = {
  contract: {
    table: 'client_contracts',
    keyColumn: 'client_contract_id',
    keyField: 'clientContractId',
    profileColumn: 'billing_profile_id',
    clientColumn: 'client_id',
    tracksActor: false,
  },
  location: {
    table: 'client_locations',
    keyColumn: 'location_id',
    keyField: 'locationId',
    profileColumn: 'default_billing_profile_id',
    clientColumn: 'client_id',
    tracksActor: false,
  },
  ticket: {
    table: 'tickets',
    keyColumn: 'ticket_id',
    keyField: 'ticketId',
    profileColumn: 'billing_profile_id',
    clientColumn: 'client_id',
    tracksActor: true,
  },
  project: {
    table: 'projects',
    keyColumn: 'project_id',
    keyField: 'projectId',
    profileColumn: 'billing_profile_id',
    clientColumn: 'client_id',
    tracksActor: false,
  },
};

/** The client that owns the record a profile is being assigned to. */
async function ownerClientIdFor(
  trx: Knex.Transaction,
  tenant: string,
  spec: AssignmentSpec,
  keyValue: string,
): Promise<string | null> {
  const row = await tenantDb(trx, tenant)
    .table(spec.table)
    .where({ [spec.keyColumn]: keyValue })
    .first(spec.clientColumn);
  return (row?.[spec.clientColumn] as string | undefined) ?? null;
}

/**
 * Point a record at a billing profile, or clear the assignment with null.
 *
 * A profile from another client is rejected (F051): assignment is what decides
 * which invoice a charge lands on, so a cross-client assignment is a billing
 * error, not a UI slip.
 */
export const assignBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { target: ProfileAssignmentTarget; billingProfileId: string | null },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      if (input.target.kind === 'contract_line') {
        await assertContractLineClientScope(trx, tenant, user, input.target.contractLineId);
        // A line on no client's contract (a template) has no client record to gate.
        const lineClientId = await resolveContractLineOwnerClientId(trx, tenant, input.target.contractLineId);
        if (lineClientId) {
          await authorizeRecordMutation(trx, { tenant, user, resourceType: 'client', action: 'update', recordId: lineClientId });
        }
        await setContractLineBillingProfile(trx, tenant, {
          contractLineId: input.target.contractLineId,
          billingProfileId: input.billingProfileId,
        });
        return { success: true as const };
      }
      const db = tenantDb(trx, tenant);
      const spec = ASSIGNMENT_TABLES[input.target.kind];
      const keyValue = (input.target as unknown as Record<string, string>)[spec.keyField];

      const ownerClientId = await ownerClientIdFor(trx, tenant, spec, keyValue);
      if (!ownerClientId) throw new BillingProfileAssignmentError('recordNotFound');
      await authorizeRecordMutation(trx, { tenant, user, resourceType: 'client', action: 'update', recordId: ownerClientId });
      if (input.billingProfileId) {
        await assertAssignableBillingProfile(trx, tenant, ownerClientId, input.billingProfileId);
      }

      const write = () => db
        .table(spec.table)
        .where({ [spec.keyColumn]: keyValue })
        .update({
          [spec.profileColumn]: input.billingProfileId,
          // Records who changed the assignment and when, on the tables that
          // carry an actor column (F052).
          ...(spec.tracksActor ? { updated_by: user.user_id } : {}),
          updated_at: knex.fn.now(),
        });
      // Only a contract's profile decides the billing cycle of recurring lines.
      await (input.target.kind === 'contract'
        ? withProfileCadenceSync(trx, tenant, ownerClientId, write)
        : write());
      return { success: true as const };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** The client-level values a profile falls back to for its select fields. */
export interface ClientBillingProfileInheritedValues {
  paymentTerms: string | null;
  preferredPaymentMethod: PreferredPaymentMethod | null;
  /** What an unset client resolves to: the tenant default, else Net 30. */
  tenantDefaultPaymentTerms: string;
  terms?: PaymentTerm[];
  /** `clients.billing_cycle`; monthly when unset, as invoicing reads it. */
  billingCycle: string;
}

/**
 * The tenant's default payment terms (Net 30 when none is configured), for the
 * client Billing tab's "Tenant default (Net X)" option. Gated on client read,
 * not `billing_settings:read`: a user who can edit a client's billing may not
 * be able to open tenant billing settings.
 */
export const getTenantDefaultPaymentTerms = withAuth(async (
  user,
  { tenant },
): Promise<string | ClientBillingProfileActionError> => {
  try {
    await assertCanRead(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) =>
      resolveTenantDefaultPaymentTerms(trx, tenant));
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getClientPaymentTerms = withAuth(async (user, { tenant }) => {
  await assertCanRead(user);
  const { knex } = await createTenantKnex();
  return listPaymentTerms(knex, tenant, true);
});

/** The profile's stored settings alongside the values actually in force. */
export const getClientBillingProfileSettings = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<
  | {
      stored: ClientBillingProfileSettingsInput;
      effective: EffectiveBillingIdentity;
      clientValues: ClientBillingProfileInheritedValues;
    }
  | ClientBillingProfileActionError
> => {
  try {
    await assertCanRead(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const row = await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
        .first(...BILLING_PROFILE_SETTINGS_FIELDS);
      if (!row) {
        return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
      }
      const client = await tenantDb(trx, tenant)
        .table('clients')
        .where({ client_id: input.clientId })
        .first('payment_terms', 'preferred_payment_method', 'billing_cycle');
      return {
        stored: row as ClientBillingProfileSettingsInput,
        // Showing both is the point: an admin needs to see what this profile
        // will actually bill as, not only which boxes they filled in.
        effective: await resolveEffectiveBillingIdentity(
          trx,
          tenant,
          input.clientId,
          input.billingProfileId,
        ),
        // What "inherit" would resolve to, even while the profile overrides it,
        // so the inherit option can name the value it falls back to.
        clientValues: {
          terms: await listPaymentTerms(trx, tenant, true),
          paymentTerms: (await findPaymentTerm(trx, tenant, client?.payment_terms))?.id ?? null,
          preferredPaymentMethod: normalizePreferredPaymentMethod(client?.preferred_payment_method),
          tenantDefaultPaymentTerms: await resolveTenantDefaultPaymentTerms(trx, tenant),
          billingCycle: profileBillingCycle(client?.billing_cycle) ?? 'monthly',
        },
      };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateClientBillingProfileSettings = withAuth(async (
  user,
  { tenant },
  input: {
    clientId: string;
    billingProfileId: string;
    settings: ClientBillingProfileSettingsInput;
  },
): Promise<{ success: true } | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    await updateBillingProfile(trx, tenant, { ...input, actorUserId: user.user_id });
    return { success: true as const };
  }));

/**
 * What saving these settings would do to the billing cycle of the client's
 * contract lines, for a confirmation before the save. Null when no line moves.
 */
export const previewClientBillingProfileCadenceChange = withAuth(async (
  user,
  { tenant },
  input: {
    clientId: string;
    billingProfileId: string;
    settings: Pick<ClientBillingProfileSettingsInput, 'billing_cycle' | 'bills_separately'>;
  },
): Promise<ProfileCadenceChangePreview | null | ClientBillingProfileActionError> =>
  runProfileWrite(user, tenant, input.clientId, async (trx) => {
    const profile = await tenantDb(trx, tenant).table('client_billing_profiles')
      .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
      .first('billing_profile_id');
    if (!profile) throw new BillingProfileRuleError('notThisClient');
    const { clientId, billingProfileId, settings } = input;
    const impact = await previewProfileCadenceChange(trx, tenant, { clientId, billingProfileId, settings });
    // The amount is a contract rate, which client permissions alone do not open.
    if (!impact || await hasMspPermission(user, 'billing', 'read')) return impact;
    return { ...impact, exampleLinePeriodCents: null };
  }, { writesNothing: true }));

/** The client's billing profiles that bill on their own cycle, for the text beside the client's own schedule. */
export const getClientBillingProfileCycles = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<ProfileOwnCycle[] | ClientBillingProfileActionError> => {
  try {
    await assertCanRead(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertClientInScope(trx, tenant, user, clientId);
      return listProfileOwnCycles(trx, tenant, clientId);
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** The saved card a billing profile would be charged with, for display only. */
export interface ClientBillingProfileCardOnFile {
  payment_method_id: string;
  type: string;
  last4: string | null;
  exp_month: string | null;
  exp_year: string | null;
  status: string;
}

/**
 * The profile's default saved card, or null when it has none (F008).
 *
 * Cards are managed in the client portal; the MSP only sees which one is on
 * file. Only the profile's own default counts — a sibling profile's card is
 * never shown here, because it would never be charged for this profile.
 */
export const getClientBillingProfileCardOnFile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<ClientBillingProfileCardOnFile | null | ClientBillingProfileActionError> => {
  try {
    if (!await hasMspPermission(user, 'client', 'read')) {
      return permissionError('Permission denied: Cannot read clients', 'msp/clients:errors.permissions.readClients');
    }
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const profile = await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
        .first('billing_profile_id');
      if (!profile) {
        return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
      }
      const methods = await listPaymentMethods(trx, tenant, input.clientId, input.billingProfileId);
      const card = methods.find((method) => method.is_default);
      if (!card) {
        return null;
      }
      return {
        payment_method_id: card.payment_method_id,
        type: card.type,
        last4: card.last4,
        exp_month: card.exp_month,
        exp_year: card.exp_year,
        status: card.status,
      };
    });
  } catch (error) {
    if (isMissingPaymentRelation(error, PAYMENT_METHODS_TABLE)) return null;
    logger.error('[ClientBillingProfiles] Failed to load the saved card', { tenant, ...input, error });
    return actionError('Could not load the saved card.', 'msp/clients:clientBillingProfileSettings.cardLoadError');
  }
});
