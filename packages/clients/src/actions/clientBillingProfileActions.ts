'use server'

import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import type { IUserWithRoles } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { Knex } from 'knex';
import { algapayTables, createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import {
  ensureClientDefaultBillingProfile,
  listClientBillingProfiles,
} from '@alga-psa/shared/billingClients/billingProfiles';
import {
  resolveEffectiveBillingIdentity,
  type EffectiveBillingIdentity,
} from '@alga-psa/shared/billingClients/billingProfileSettings';
import { removeInvoiceCopyRecipientsForProfile } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import type { PaymentTerm } from '@alga-psa/shared/billingClients/paymentTermRules';
import { listPaymentTerms, findPaymentTerm, resolveTenantDefaultPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { isMissingPaymentRelation, listPaymentMethods, PAYMENT_METHODS_TABLE } from '@alga-psa/shared/billingClients/billingProfilePayments';
import {
  isPreferredPaymentMethod,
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
 * Tables that hold a reference to a billing profile, and the column that holds
 * it. Used both to decide whether a profile may be deleted (F041) and to give
 * the user a reason rather than a constraint error.
 */
const PROFILE_REFERENCE_SOURCES: Array<{ table: string; column: string; label: string }> = [
  { table: 'invoice_charges', column: 'billing_profile_id', label: 'invoice charges' },
  { table: 'client_contracts', column: 'billing_profile_id', label: 'contracts' },
  { table: 'contract_lines', column: 'billing_profile_id', label: 'contract lines' },
  { table: 'client_locations', column: 'default_billing_profile_id', label: 'locations' },
  { table: 'tickets', column: 'billing_profile_id', label: 'tickets' },
  { table: 'projects', column: 'billing_profile_id', label: 'projects' },
];

async function referencesToProfile(
  trx: Knex.Transaction,
  tenant: string,
  billingProfileId: string,
): Promise<string[]> {
  const db = tenantDb(trx, tenant);
  const found: string[] = [];
  for (const source of PROFILE_REFERENCE_SOURCES) {
    const row = await db
      .table(source.table)
      .where({ [source.column]: billingProfileId })
      .first(trx.raw('1 as present'));
    if (row) found.push(source.label);
  }
  return found;
}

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
    if (!input.paymentMethodId) throw new Error('Select a chargeable card');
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

async function authorizeBillingProfileWrite(trx: Knex.Transaction, tenant: string, user: IUserWithRoles, profileId: string) {
  await lockTenantBilling(trx, tenant);
  const profile = await tenantDb(trx, tenant).table('client_billing_profiles')
    .where({ billing_profile_id: profileId }).first('client_id');
  if (!profile) throw new RecordMutationNotFoundError('client');
  await authorizeRecordMutation(trx, {
    tenant, user, resourceType: 'client', action: 'update', recordId: profile.client_id,
  });
}

export const createClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; name: string },
): Promise<ClientBillingProfile | ClientBillingProfileActionError> => {
  const name = input.name?.trim();
  if (!name) {
    return actionError('A billing profile needs a name.', 'msp/clients:errors.billingProfile.nameRequired');
  }

  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      await authorizeRecordMutation(trx, { tenant, user: user, resourceType: 'client', action: 'update', recordId: input.clientId });
      // The first profile a client holds must be the default, or the database
      // guard rejects the commit.
      await ensureClientDefaultBillingProfile(trx, tenant, input.clientId);

      const [created] = await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .insert(
          {
            tenant,
            client_id: input.clientId,
            name,
            is_default: false,
            is_system_managed_default: false,
            is_active: true,
            created_by: user.user_id,
            updated_by: user.user_id,
          },
          ['billing_profile_id', 'client_id', 'name', 'is_default', 'is_active', 'is_system_managed_default'],
        );
      return created as ClientBillingProfile;
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const renameClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { billingProfileId: string; name: string },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  const name = input.name?.trim();
  if (!name) {
    return actionError('A billing profile needs a name.', 'msp/clients:errors.billingProfile.nameRequired');
  }

  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeBillingProfileWrite(trx, tenant, user, input.billingProfileId);
      await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .update({
          name,
          // A renamed profile is no longer the one the system named.
          is_system_managed_default: false,
          updated_by: user.user_id,
          updated_at: knex.fn.now(),
        });
    });
    return { success: true };
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Move the client's default to another profile (F039).
 *
 * Both writes happen in one transaction: the F002 guard is deferred to COMMIT
 * precisely so an atomic switch is expressible, while a committed
 * zero-default state stays unreachable.
 */
export const setDefaultClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      await authorizeRecordMutation(trx, { tenant, user: user, resourceType: 'client', action: 'update', recordId: input.clientId });
      const db = tenantDb(trx, tenant);
      const target = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
        .first('is_active');
      if (!target) {
        return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
      }
      if (!target.is_active) {
        return actionError('An archived billing profile cannot be made the default.', 'msp/clients:errors.billingProfile.archivedCannotBeDefault');
      }

      await db
        .table('client_billing_profiles')
        .where({ client_id: input.clientId })
        .whereNot({ billing_profile_id: input.billingProfileId })
        .update({ is_default: false, updated_by: user.user_id, updated_at: knex.fn.now() });
      await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .update({ is_default: true, updated_by: user.user_id, updated_at: knex.fn.now() });

      return { success: true as const };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Archiving removes a profile from pickers without touching history (F038).
 * The default may not be archived (F040): it is where attribution terminates,
 * so archiving it would leave charges pointing at a profile no one can see.
 */
export const archiveClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeBillingProfileWrite(trx, tenant, user, input.billingProfileId);
      const db = tenantDb(trx, tenant);
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .first('is_default');
      if (!profile) {
        return actionError('That billing profile no longer exists.', 'msp/clients:errors.billingProfile.notFound');
      }
      if (profile.is_default) {
        return actionError(
          'The default billing profile cannot be archived. Make another profile the default first.',
          'msp/clients:errors.billingProfile.defaultCannotArchive',
        );
      }

      await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .update({ is_active: false, updated_by: user.user_id, updated_at: knex.fn.now() });
      return { success: true as const };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const unarchiveClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeBillingProfileWrite(trx, tenant, user, input.billingProfileId);
      await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .update({ is_active: true, updated_by: user.user_id, updated_at: knex.fn.now() });
    });
    return { success: true };
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Deletion is only for profiles nothing points at (F041). Once a charge has
 * been attributed to a profile, deleting it would erase the attribution rather
 * than retire the profile — so the user is offered archiving instead.
 */
export const deleteClientBillingProfile = withAuth(async (
  user,
  { tenant },
  input: { billingProfileId: string },
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeBillingProfileWrite(trx, tenant, user, input.billingProfileId);
      const db = tenantDb(trx, tenant);
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .first('is_default');
      if (!profile) {
        return actionError('That billing profile no longer exists.', 'msp/clients:errors.billingProfile.notFound');
      }
      if (profile.is_default) {
        return actionError(
          'The default billing profile cannot be deleted. Make another profile the default first.',
          'msp/clients:errors.billingProfile.defaultCannotDelete',
        );
      }

      const references = await referencesToProfile(trx, tenant, input.billingProfileId);
      if (references.length > 0) {
        return actionError(
          `This billing profile is used by ${references.join(', ')}. Archive it instead — deleting it would erase how those charges were attributed.`,
          'msp/clients:errors.billingProfile.inUse',
          { references: references.join(', ') },
        );
      }

      await removeInvoiceCopyRecipientsForProfile(trx, tenant, input.billingProfileId);
      await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .del();
      return { success: true as const };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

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
  /**
   * How to reach the owning client. Contract lines hang off a contract rather
   * than a client, so they resolve through `client_contracts`.
   */
  clientColumn: string | null;
  tracksActor: boolean;
}

const ASSIGNMENT_TABLES: Record<ProfileAssignmentTarget['kind'], AssignmentSpec> = {
  contract: {
    table: 'client_contracts',
    keyColumn: 'client_contract_id',
    keyField: 'clientContractId',
    profileColumn: 'billing_profile_id',
    clientColumn: 'client_id',
    tracksActor: false,
  },
  contract_line: {
    table: 'contract_lines',
    keyColumn: 'contract_line_id',
    keyField: 'contractLineId',
    profileColumn: 'billing_profile_id',
    clientColumn: null,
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
  target: ProfileAssignmentTarget,
  keyValue: string,
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  if (target.kind === 'contract_line') {
    const query = db.table('contract_lines');
    db.tenantJoin(query, 'client_contracts', 'client_contracts.contract_id', 'contract_lines.contract_id');
    const row = await query
      .where({ 'contract_lines.contract_line_id': keyValue })
      .first('client_contracts.client_id');
    return (row?.client_id as string | undefined) ?? null;
  }
  const spec = ASSIGNMENT_TABLES[target.kind];
  const row = await db
    .table(spec.table)
    .where({ [spec.keyColumn]: keyValue })
    .first(spec.clientColumn as string);
  return (row?.[spec.clientColumn as string] as string | undefined) ?? null;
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
      const db = tenantDb(trx, tenant);
      const spec = ASSIGNMENT_TABLES[input.target.kind];
      const keyValue = (input.target as unknown as Record<string, string>)[spec.keyField];

      await lockTenantBilling(trx, tenant);
      const ownerClientId = await ownerClientIdFor(trx, tenant, input.target, keyValue);
      if (!ownerClientId) {
        return actionError('That record or billing profile no longer exists.', 'msp/clients:errors.billingProfile.recordNotFound');
      }
      await authorizeRecordMutation(trx, { tenant, user: user, resourceType: 'client', action: 'update', recordId: ownerClientId });
      if (input.billingProfileId) {
        const profile = await db
          .table('client_billing_profiles')
          .where({ billing_profile_id: input.billingProfileId })
          .first('client_id', 'is_active');
        if (!ownerClientId || !profile) {
          return actionError('That record or billing profile no longer exists.', 'msp/clients:errors.billingProfile.recordNotFound');
        }
        if (ownerClientId !== profile.client_id) {
          return actionError('That billing profile belongs to a different client.', 'msp/clients:errors.billingProfile.otherClient');
        }
        if (!profile.is_active) {
          return actionError('That billing profile is archived.', 'msp/clients:errors.billingProfile.archived');
        }
      }

      await db
        .table(spec.table)
        .where({ [spec.keyColumn]: keyValue })
        .update({
          [spec.profileColumn]: input.billingProfileId,
          // Records who changed the assignment and when, on the tables that
          // carry an actor column (F052).
          ...(spec.tracksActor ? { updated_by: user.user_id } : {}),
          updated_at: knex.fn.now(),
        });
      return { success: true as const };
    });
  } catch (error) {
    const expected = billingProfileActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * The phase-2 bill-to, tax, PO, and delivery settings a profile may carry
 * (F080–F088, F129).
 *
 * Every field is nullable and NULL means "inherit from the client" (F087) — so
 * clearing a field is a real operation, not a no-op, and the editor sends
 * explicit nulls.
 *
 * `billing_profile_id` is **not** part of the tax *region* chain and never
 * becomes one (F089, decision D9): region follows delivery, and a profile's
 * bill-to jurisdiction is not where the work happened.
 */
export interface ClientBillingProfileSettingsInput {
  bills_separately?: boolean;
  bill_to_name?: string | null;
  bill_to_location_id?: string | null;
  billing_contact_id?: string | null;
  billing_email?: string | null;
  is_tax_exempt?: boolean | null;
  tax_exemption_certificate?: string | null;
  tax_id_number?: string | null;
  po_number?: string | null;
  po_required?: boolean | null;
  invoice_delivery_method?: string | null;
  invoice_template_id?: string | null;
  billing_cycle?: string | null;
  /** One of PAYMENT_TERMS; null inherits the client's terms. */
  payment_terms?: string | null;
  /** One of PREFERRED_PAYMENT_METHODS; null inherits the client's method. */
  preferred_payment_method?: string | null;
  /** True: invoices on this profile carry no copies, not even the client's list. */
  no_invoice_copies?: boolean;
}

const SETTINGS_FIELDS: Array<keyof ClientBillingProfileSettingsInput> = [
  'bills_separately',
  'bill_to_name',
  'bill_to_location_id',
  'billing_contact_id',
  'billing_email',
  'is_tax_exempt',
  'tax_exemption_certificate',
  'tax_id_number',
  'po_number',
  'po_required',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_cycle',
  'payment_terms',
  'preferred_payment_method',
  'no_invoice_copies',
];

/** The client-level values a profile falls back to for its select fields. */
export interface ClientBillingProfileInheritedValues {
  paymentTerms: string | null;
  preferredPaymentMethod: PreferredPaymentMethod | null;
  /** What an unset client resolves to: the tenant default, else Net 30. */
  tenantDefaultPaymentTerms: string;
  terms?: PaymentTerm[];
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
        .first(...SETTINGS_FIELDS);
      if (!row) {
        return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
      }
      const client = await tenantDb(trx, tenant)
        .table('clients')
        .where({ client_id: input.clientId })
        .first('payment_terms', 'preferred_payment_method');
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
): Promise<{ success: true } | ClientBillingProfileActionError> => {
  try {
    await assertCanUpdate(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      await authorizeRecordMutation(trx, { tenant, user: user, resourceType: 'client', action: 'update', recordId: input.clientId });
      const db = tenantDb(trx, tenant);
      const profile = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
        .first('billing_profile_id', 'payment_terms');
      if (!profile) {
        return actionError('That billing profile does not belong to this client.', 'msp/clients:errors.billingProfile.notThisClient');
      }

      // Only fields the caller actually sent are written; an omitted field is
      // left alone, while an explicit null clears it back to inheriting.
      const update: Record<string, unknown> = {};
      for (const field of SETTINGS_FIELDS) {
        if (field in input.settings) {
          update[field] = input.settings[field] ?? null;
        }
      }
      if (Object.keys(update).length === 0) {
        return { success: true as const };
      }

      // Both drive billing behaviour (due date, whether an invoice offers
      // online payment), so only known keys are accepted. Null still clears
      // the field back to inheriting.
      try {
        await assertPaymentTermAssignment(trx, tenant, update.payment_terms, profile.payment_terms);
        if (update.payment_terms === '') update.payment_terms = null;
      } catch (error) {
        if (!(error instanceof InvalidPaymentTermError)) throw error;
        return actionError(
          'Choose one of the listed payment terms.',
          'msp/clients:errors.billingProfile.invalidPaymentTerms',
        );
      }
      if (
        update.preferred_payment_method != null &&
        !isPreferredPaymentMethod(update.preferred_payment_method)
      ) {
        return actionError(
          'Choose one of the listed payment methods.',
          'msp/clients:errors.billingProfile.invalidPaymentMethod',
        );
      }

      // bills_separately is the phase-2 gate and is never nullable.
      if ('bills_separately' in update) {
        update.bills_separately = Boolean(update.bills_separately);
      }
      if ('no_invoice_copies' in update) {
        update.no_invoice_copies = Boolean(update.no_invoice_copies);
      }

      update.updated_by = user.user_id;
      update.updated_at = knex.fn.now();

      await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: input.billingProfileId })
        .update(update);
      return { success: true as const };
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
      };
    });
  } catch (error) {
    if (isMissingPaymentRelation(error, PAYMENT_METHODS_TABLE)) return null;
    logger.error('[ClientBillingProfiles] Failed to load the saved card', { tenant, ...input, error });
    return actionError('Could not load the saved card.', 'msp/clients:clientBillingProfileSettings.cardLoadError');
  }
});
