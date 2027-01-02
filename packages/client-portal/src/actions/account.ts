'use server';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal account actions intentionally compose the billing feature's auto-pay services for self-service saved cards and enrollment. */

import { algapayTables, createTenantKnex, tenantDb } from '@alga-psa/db';
import { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import logger from '@alga-psa/core/logger';
import { getCurrencySymbol } from '@alga-psa/core';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import type { AutopayOverviewResult, IUserWithRoles } from '@alga-psa/types';
import { actionError, type ActionMessageError, type ActionMessageErrorShape } from '@alga-psa/ui/lib/errorHandling';
import {
  clearDefaultPaymentMethod,
  isMissingPaymentRelation,
  PAYMENT_METHODS_TABLE,
  listPaymentMethods,
  resolvePaymentBillingProfileId,
} from '@alga-psa/shared/billingClients/billingProfilePayments';
import { effectiveBillingCadence } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { loadLineCycleOverrides } from '@alga-psa/shared/billingClients/billingProfileCadence';
import { getClientBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { getPermittedBillingProfileIds } from './client-portal-actions/clientBillingProfileAccess';
import { assertSavedPaymentMethodDefaultEligible, completeSavedPaymentMethodSetup, disableBillingProfileAutopay, enrollBillingProfileAutopay, getAutopayProfileOverview, getInvoiceAutopayContextsForTenant, inspectSavedPaymentMethodSetup, removeSavedPaymentMethod as removeSavedMethod, startSavedPaymentMethodSetup } from '@alga-psa/billing/services/autopayBridge';
import { headers } from 'next/headers';
import { resolvePortalInvoiceScope, restrictToInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { isPortalAlgaPayEnabled } from '@alga-psa/billing/lib/portalInvoiceScope';
import { hasClientBillingReadPermission } from './client-portal-actions/clientBillingPermissions';

export type ClientPortalAccountActionError = ActionMessageError;

function noContactForUserError(): ClientPortalAccountActionError {
  return actionError('Your portal user is not linked to a contact. Contact support if this continues.', 'client-portal:errors.account.userNotLinkedToContact');
}

function noClientForUserError(): ClientPortalAccountActionError {
  return actionError('Your portal user is not linked to a client account. Contact support if this continues.', 'client-portal:errors.account.userNotLinkedToClient');
}

function noClientForContactError(): ClientPortalAccountActionError {
  return actionError('Your contact is not linked to a client account. Contact support if this continues.', 'client-portal:errors.account.contactNotLinkedToClient');
}

function clientNotFoundError(): ClientPortalAccountActionError {
  return actionError('Client account not found. It may have been deleted or you may no longer have access.', 'client-portal:errors.account.clientNotFound');
}

function serviceNotFoundError(): ClientPortalAccountActionError {
  return actionError('Service not found or no longer active. Please refresh and try again.', 'client-portal:errors.account.serviceNotFound');
}

/**
 * Get clientId from user's contact - avoids nested withAuth calls
 */
async function getClientIdFromUser(
  knex: Knex | Knex.Transaction,
  user: IUserWithRoles,
  tenant: string
): Promise<string | null> {
  if (!user.contact_id) return null;

  const contact = await tenantDb(knex, tenant).table('contacts')
    .where({
      contact_name_id: user.contact_id
    })
    .select('client_id')
    .first();

  return contact?.client_id || null;
}

export interface IClientProfile {
  name: string;
  email: string;
  phone: string;
  address: string;
  notes: string;
}

/** @deprecated Use IClientProfile instead */
export type ClientProfileData = IClientProfile;

export interface BillingCycle {
  id: string;
  period: string;
  startDate: string;
  endDate: string;
  status: 'active' | 'upcoming' | 'ended';
}

export interface Invoice {
  id: string;
  number: string;
  date: string;
  amount: number;
  status: 'paid' | 'pending' | 'overdue' | 'credit note';
  autopay?: { scheduledFor: string; brand: string | null; last4: string; status: string };
}

export interface PaymentMethod {
  id: string;
  type: 'credit_card' | 'bank_account';
  last4: string;
  expMonth?: string;
  expYear?: string;
  isDefault: boolean;
  /**
   * The billing profile this card pays for (F105). A client with one profile
   * has one value here and no reason to look at it; a segmented client needs it
   * to tell one site's card from another's.
   */
  billingProfileId: string;
  billingProfileName: string | null;
}

export interface Service {
  id: string;
  name: string;
  description: string;
  status: 'active' | 'pending' | 'ended';
  startDate: string;
  nextBillingDate: string;
  rate?: {
    amount: string;
    isCustom: boolean;
    currencyCode: string;
  };
  quantity?: {
    amount: string;
    unit: string;
    display: string;
  };
  bucket?: {
    totalHours: string;
    overageRate: string;
    periodStart: string;
    periodEnd: string;
    display: string;
  };
  billing: {
    type: 'Fixed' | 'Hourly' | 'Usage';
    frequency: string;
    isCustom: boolean;
    description?: string;
  };
  serviceType: string;
  displayStatus: string;
  canManage: boolean;
}

type ClientProfileRow = {
  client_name: string;
  location_email?: string | null;
  location_phone?: string | null;
  location_address?: string | null;
  notes?: string | null;
};

type InvoiceRow = {
  invoice_id: string;
  invoice_number: string;
  created_at: string;
  total_amount: number | null;
  credit_applied: number | null;
  status: string;
  due_date: string;
};

type ServiceRow = {
  id: string;
  contract_line_id: string;
  name: string;
  description: string | null;
  status: string;
  service_type: string;
  contract_line_type: Service['billing']['type'];
  currency_code: string;
  is_custom: boolean;
  billing_frequency: string;
  cadence_owner: string | null;
  plan_description: string | null;
  default_rate: number | null;
  custom_rate: number | null;
  quantity: number | null;
  unit_of_measure: string | null;
  total_hours: number | null;
  overage_rate: number | null;
  psbc_total_minutes: number | null;
  psbc_overage_rate: number | null;
  psbc_allow_rollover: boolean | null;
  start_date: string;
  end_date: string | null;
};

type ServicePlanRow = {
  id: string;
  name: string;
  description: string | null;
  default_rate: number;
};

const formatDate = (date: string | null) => {
  if (!date) return '';
  try {
    return new Date(date).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  } catch (e) {
    return '';
  }
};

const determineBillingPeriod = (startDate: string, endDate: string | null): string => {
  if (!endDate) return 'Ongoing';

  try {
    const start = new Date(startDate);
    const end = new Date(endDate);
    const diffMonths = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth();

    if (diffMonths === 1) return 'Monthly';
    if (diffMonths === 3) return 'Quarterly';
    if (diffMonths === 12) return 'Yearly';
    return `${diffMonths} Month${diffMonths !== 1 ? 's' : ''}`;
  } catch (e) {
    return 'Unknown';
  }
};

const determineBillingStatus = (startDate: string, endDate: string | null): BillingCycle['status'] => {
  try {
    const now = new Date();
    const start = new Date(startDate);
    const end = endDate ? new Date(endDate) : null;

    if (end && end < now) return 'ended';
    if (start > now) return 'upcoming';
    return 'active';
  } catch (e) {
    return 'ended';
  }
};

const determineServiceStatus = (startDate: string, endDate: string | null): Service['status'] => {
  try {
    const now = new Date();
    const start = new Date(startDate);
    const end = endDate ? new Date(endDate) : null;

    if (end && end < now) return 'ended';
    if (start > now) return 'pending';
    return 'active';
  } catch (e) {
    return 'ended';
  }
};

export const getClientProfile = withAuth(async (user, { tenant }): Promise<IClientProfile | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  if (user.user_type === 'client') {
    if (!user.contact_id) return noContactForUserError();

    // First get the contact to find the client
    const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return await tenantDb(trx, tenant).table('contacts')
        .where({
          contact_name_id: user.contact_id
        })
        .first();
    });

    if (!contact?.client_id) return noClientForContactError();

    // Then get the client details with location
    const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const clientQuery = scopedDb.table('clients as c');
      scopedDb.tenantJoin(clientQuery, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
        type: 'left',
        on: (join) => {
          join.andOn('cl.is_default', '=', trx.raw('true'));
        },
      });

      return await clientQuery
        .select(
          'c.*',
          'cl.email as location_email',
          'cl.phone as location_phone',
          'cl.address_line1 as location_address'
        )
        .where({
          'c.client_id': contact.client_id
        })
        .first<ClientProfileRow>();
    });

    if (!client) return clientNotFoundError();

    return {
      name: client.client_name,
      email: client.location_email || '',
      phone: client.location_phone || '',
      address: client.location_address || '',
      notes: client.notes || ''
    };
  } else {
    // For non-client users, use the original clientId logic
    const clientId = await getClientIdFromUser(knex, user, tenant);
    if (!clientId) return noClientForUserError();

    const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const clientQuery = scopedDb.table('clients as c');
      scopedDb.tenantJoin(clientQuery, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
        type: 'left',
        on: (join) => {
          join.andOn('cl.is_default', '=', trx.raw('true'));
        },
      });

      return await clientQuery
        .select(
          'c.*',
          'cl.email as location_email',
          'cl.phone as location_phone',
          'cl.address_line1 as location_address'
        )
        .where({
          'c.client_id': clientId
        })
        .first<ClientProfileRow>();
    });

    if (!client) return clientNotFoundError();

    return {
      name: client.client_name,
      email: client.location_email || '',
      phone: client.location_phone || '',
      address: client.location_address || '',
      notes: client.notes || ''
    };
  }
});

export const updateClientProfile = withAuth(async (user, { tenant }, profile: IClientProfile): Promise<{ success: boolean } | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantDb(trx, tenant).table('clients')
      .where({
        client_id: clientId
      })
      .update({
        client_name: profile.name,
        email: profile.email,
        phone_no: profile.phone,
        address: profile.address,
        notes: profile.notes,
        updated_at: new Date().toISOString()
      });
  });

  return { success: true };
});

export const getPaymentMethods = withAuth(async (
  user,
  { tenant },
  billingProfileId?: string,
): Promise<PaymentMethod[] | ActionMessageErrorShape> => {
  try {
    const { knex } = await createTenantKnex();

    const clientId = await getClientIdFromUser(knex, user, tenant);
    if (!clientId) return noClientForUserError();

    const methods = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const rows = await listPaymentMethods(trx, tenant, clientId, billingProfileId ?? null);

      // A portal user restricted to some of their client's segments must not see
      // the cards belonging to the segments they were not given (F127). Filtering
      // here rather than in the browser is the difference between a restriction
      // and a suggestion.
      const permitted = await getPermittedBillingProfileIds(trx, tenant, user, clientId);
      const visible = permitted
        ? rows.filter((row) => permitted.has(row.billing_profile_id))
        : rows;
      if (visible.length === 0) return [];

      const profiles = await tenantDb(trx, tenant)
        .table('client_billing_profiles')
        .whereIn('billing_profile_id', visible.map((row) => row.billing_profile_id))
        .select('billing_profile_id', 'name');
      const nameById = new Map<string, string>(
        profiles.map((profile: any) => [profile.billing_profile_id, profile.name]),
      );
      return visible.map((row) => ({ ...row, profileName: nameById.get(row.billing_profile_id) ?? null }));
    });

    return methods.map((method): PaymentMethod => ({
      id: method.payment_method_id,
      type: method.type as PaymentMethod['type'],
      last4: method.last4 ?? '',
      expMonth: method.exp_month ?? undefined,
      expYear: method.exp_year ?? undefined,
      isDefault: method.is_default,
      billingProfileId: method.billing_profile_id,
      billingProfileName: method.profileName
    }));
  } catch (error) {
    if (isMissingPaymentRelation(error, PAYMENT_METHODS_TABLE)) return [];
    logger.error('[getPaymentMethods] Failed to load saved payment methods', { tenant, error });
    return actionError('Could not load saved payment methods. Please try again.', 'client-portal:errors.account.savedPaymentMethodsLoadFailed');
  }
});

export const removePaymentMethod = withAuth(async (user, { tenant }, id: string): Promise<{ success: boolean } | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  const method = await tenantDb(knex, tenant).table('payment_methods').where({ payment_method_id: id, client_id: clientId, is_deleted: false }).first();
  if (!method) throw new Error('Payment method not found.');
  const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
  if (permitted && !permitted.has(method.billing_profile_id)) throw new Error('You do not have access to that billing profile.');
  if (!(await removeSavedMethod(tenant, id))) await tenantDb(knex, tenant).table('payment_methods').where({ payment_method_id: id, client_id: clientId }).update({ is_deleted: true, updated_at: new Date().toISOString() });

  return { success: true };
});

export const startClientPortalCardSetup = withAuth(async (user, { tenant }, billingProfileId: string, bankAccount: boolean = false): Promise<{ url: string } | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();
  const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
  if (permitted && !permitted.has(billingProfileId)) throw new Error('You do not have access to that billing profile.');
  const profile = await tenantDb(knex, tenant).table('client_billing_profiles').where({ billing_profile_id: billingProfileId, client_id: clientId, is_active: true }).first();
  if (!profile) throw new Error('Billing profile is unavailable.');
  const setup = await startSavedPaymentMethodSetup(tenant, clientId, billingProfileId, '/client-portal/billing', false, bankAccount);
  if (!setup?.url) throw new Error('Hosted card setup is unavailable.');
  return { url: setup.url };
});

export const completeClientPortalCardSetup = withAuth(async (user, { tenant }, sessionId: string): Promise<{ success: boolean; verification?: string } | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();
  const setup = await inspectSavedPaymentMethodSetup(tenant, sessionId);
  if (!setup || setup.clientId !== clientId || setup.tenantId !== tenant) throw new Error('Card setup does not belong to this client.');
  const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
  if (permitted && !permitted.has(String(setup.billingProfileId))) throw new Error('You do not have access to that billing profile.');
  const completed = await completeSavedPaymentMethodSetup(tenant, sessionId);
  if (!completed) throw new Error('Hosted payment method setup is unavailable.');
  return { success: !!completed.paymentMethodId, verification: completed.verification };
});

export const getClientPortalAutopayProfile = withAuth(async (
  user,
  { tenant },
  billingProfileId: string,
): Promise<AutopayOverviewResult | null | ActionMessageErrorShape> => {
  try {
    const { knex } = await createTenantKnex();
    const clientId = await getClientIdFromUser(knex, user, tenant);
    if (!clientId) return noClientForUserError();

    const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
    const profile = (!permitted || permitted.has(billingProfileId))
      ? await tenantDb(knex, tenant).table('client_billing_profiles')
        .where({ billing_profile_id: billingProfileId, client_id: clientId })
        .first('billing_profile_id')
      : null;
    if (!profile) {
      return actionError('You do not have access to that billing profile.', 'client-portal:errors.account.billingProfileAccessDenied');
    }

    return await getAutopayProfileOverview(tenant, billingProfileId);
  } catch (error) {
    logger.error('[getClientPortalAutopayProfile] Failed to load auto-pay settings', { tenant, billingProfileId, error });
    return actionError('Could not load auto-pay settings for a billing profile. Please try again.', 'client-portal:errors.account.autopayProfileLoadFailed');
  }
});

export const enrollClientPortalAutopay = withAuth(async (user, { tenant }, billingProfileId: string, paymentMethodId: string, consentTextVersion: string) => {
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();
  const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
  if (permitted && !permitted.has(billingProfileId)) throw new Error('You do not have access to that billing profile.');
  const profile = await tenantDb(knex, tenant).table('client_billing_profiles').where({ billing_profile_id: billingProfileId, client_id: clientId }).first();
  if (!profile) throw new Error('Billing profile not found.');
  // Exclusive ownership (F012): prevent direct Stripe autopay when AlgaPay autopay is active on this profile.
  const activeAlgaPay = await algapayTables(knex, tenant)
    .billingProfileAuthorizations()
    .where({ billing_profile_id: billingProfileId, consent_status: 'active' })
    .first('billing_profile_id');
  if (activeAlgaPay) {
    throw new Error('AlgaPay auto-pay is active on this billing profile. Revoke AlgaPay consent before enabling direct auto-pay.');
  }
  const requestHeaders = await headers();
  return await enrollBillingProfileAutopay(tenant, billingProfileId, paymentMethodId, {
    userId: user.user_id, source: 'client_portal', consentTextVersion,
    ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? requestHeaders.get('x-real-ip'),
    userAgent: requestHeaders.get('user-agent'),
  });
});

export const disableClientPortalAutopay = withAuth(async (user, { tenant }, billingProfileId: string) => {
  const { knex } = await createTenantKnex();
  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();
  const permitted = await getPermittedBillingProfileIds(knex, tenant, user, clientId);
  if (permitted && !permitted.has(billingProfileId)) throw new Error('You do not have access to that billing profile.');
  return await disableBillingProfileAutopay(tenant, billingProfileId, 'client_portal_request', user.user_id);
});

export const setDefaultPaymentMethod = withAuth(async (user, { tenant }, id: string): Promise<{ success: boolean } | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    const method = await tenantDb(trx, tenant).table('payment_methods')
      .where({
        payment_method_id: id,
        client_id: clientId,
        is_deleted: false
      })
      .first('billing_profile_id', 'type', 'provider_type');
    if (!method) {
      throw new Error('Payment method not found.');
    }

    const permitted = await getPermittedBillingProfileIds(trx, tenant, user, clientId);
    if (permitted && !permitted.has(method.billing_profile_id)) {
      throw new Error('You do not have access to that billing profile.');
    }

    const stripeBank = method.type === 'bank_account' && method.provider_type === 'stripe';
    await tenantDb(trx, tenant).table('client_billing_profiles')
      .where({ billing_profile_id: method.billing_profile_id, client_id: clientId }).forUpdate().first('billing_profile_id');
    if (stripeBank) await assertSavedPaymentMethodDefaultEligible(tenant, id);
    // Default is one per profile.
    await clearDefaultPaymentMethod(trx, tenant, clientId, method.billing_profile_id);

    // Set the new default
    const updated = await tenantDb(trx, tenant).table('payment_methods')
      .where({
        payment_method_id: id,
        client_id: clientId,
        is_deleted: false
      })
      .modify(query => { if (stripeBank) query.where({ status: 'active' }); })
      .update({ is_default: true });
    if (updated !== 1) throw new Error('Payment method changed. Choose a payment method again.');
  });

  return { success: true };
});

export const getInvoices = withAuth(async (user, { tenant }): Promise<Invoice[] | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  const algaPayEnabled = await isPortalAlgaPayEnabled(tenant, user.user_id);
  if (algaPayEnabled && !await hasClientBillingReadPermission(knex, user, tenant)) return [];

  const invoices = await withTransaction(knex, async (trx: Knex.Transaction): Promise<InvoiceRow[]> => {
    const query = tenantDb(trx, tenant).table('invoices')
      .where({
        client_id: clientId
      })
      // Not client-facing until the accounting system has numbered it.
      .where('invoice_number_source', '<>', 'pending_external');
    const scope = algaPayEnabled ? await resolvePortalInvoiceScope(trx, tenant, user) : null;
    if (scope) restrictToInvoiceScope(query, scope, 'billing_profile_id');
    return await query
      .orderBy('created_at', 'desc')
      .limit(10)
      .select('*') as unknown as InvoiceRow[];
  });

  const autopayContexts = await getInvoiceAutopayContextsForTenant(tenant, invoices.map((invoice) => invoice.invoice_id));
  return invoices.map((invoice): Invoice => {
    // Determine status based on due date and existing status. Credit notes
    // reduce what the client owes — pending/overdue semantics don't apply.
    const isCreditNote =
      (invoice as { invoice_type?: string }).invoice_type === 'credit_note' ||
      Number(invoice.total_amount || 0) < 0;
    let status: Invoice['status'] = 'pending';
    if (isCreditNote) {
      status = 'credit note';
    } else if (invoice.status === 'paid') {
      status = 'paid';
    } else if (invoice.due_date && new Date(invoice.due_date) < new Date()) {
      status = 'overdue';
    }

    return {
      id: invoice.invoice_id,
      number: invoice.invoice_number,
      date: formatDate(invoice.created_at),
      amount: Number(invoice.total_amount || 0) - Number(invoice.credit_applied || 0),
      status,
      autopay: autopayContexts[invoice.invoice_id],
    };
  });
});

export const getBillingCycles = withAuth(async (user, { tenant }): Promise<BillingCycle[] | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  const cycles = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantDb(trx, tenant).table('client_contracts')
      .where({
        client_id: clientId,
        is_active: true,
      })
      .orderBy('start_date', 'desc')
      .limit(12)
      .select('client_contract_id', 'start_date', 'end_date');
  });

  return cycles.map((cycle: {
    client_contract_id: string;
    start_date: string;
    end_date: string | null;
  }): BillingCycle => ({
    id: cycle.client_contract_id,
    period: determineBillingPeriod(cycle.start_date, cycle.end_date),
    startDate: formatDate(cycle.start_date),
    endDate: formatDate(cycle.end_date),
    status: determineBillingStatus(cycle.start_date, cycle.end_date)
  }));
});

export const getActiveServices = withAuth(async (user, { tenant }): Promise<Service[] | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();
  // The cadence a client-cadence line is billed on.
  const clientBillingCycle = await getClientBillingCycle(knex, tenant, clientId);

  // A billing profile with its own cycle bills its lines on that one.
  const cycleOverrides = await loadLineCycleOverrides(knex, tenant, { clientIds: [clientId] });

  const now = new Date().toISOString();

  const services = await withTransaction(knex, async (trx: Knex.Transaction): Promise<ServiceRow[]> => {
    const scopedDb = tenantDb(trx, tenant);
    const servicesQuery = scopedDb.table('client_contracts as cc');
    scopedDb.tenantJoin(servicesQuery, 'contracts as ct', 'cc.contract_id', 'ct.contract_id');
    scopedDb.tenantJoin(servicesQuery, 'contract_lines as cl', 'cc.contract_id', 'cl.contract_id');
    scopedDb.tenantJoin(servicesQuery, 'contract_line_services as ps', 'cl.contract_line_id', 'ps.contract_line_id');
    scopedDb.tenantJoin(servicesQuery, 'service_catalog as sc', 'ps.service_id', 'sc.service_id');
    // Removed old join to bucket_plans
    // Weighted-burn pool: a service shows bucket info when it is a member of a
    // line pool (or the line has a catch-all pool).
    scopedDb.tenantJoin(servicesQuery, 'contract_line_bucket_services as pbs', 'ps.contract_line_id', 'pbs.contract_line_id', {
      type: 'left',
      on: (join) => {
        join.andOn('pbs.service_id', '=', 'ps.service_id');
      },
    });
    scopedDb.tenantJoin(servicesQuery, 'contract_line_buckets as clb', 'pbs.bucket_id', 'clb.bucket_id', { type: 'left' });

    return await servicesQuery
      .where({
        'cc.client_id': clientId,
        'cc.is_active': true,
        'cl.is_active': true
      })
      .whereIn('cl.contract_line_type', ['Fixed', 'Hourly', 'Usage'])
      .andWhere('cc.start_date', '<=', now)
      .andWhere(function(this: Knex.QueryBuilder) {
        this.where('cc.end_date', '>', now)
            .orWhereNull('cc.end_date');
      })
      .select(
        'sc.service_id as id',
        'sc.service_name as name',
        'sc.description',
        'cl.contract_line_type as service_type',
        'sc.default_rate',
        'sc.unit_of_measure',
        'ps.custom_rate',
        'ps.quantity',
        'cl.contract_line_type',
        'cl.is_custom',
        'ct.currency_code',
        'cl.billing_frequency',
        'cl.cadence_owner',
        'cl.description as contract_line_description',
        trx.raw('min(cl.contract_line_id::text) as contract_line_id'),
        // 'bucket.total_hours', // Removed old bucket field
        // 'bucket.overage_rate', // Removed old bucket field
        // 'bucket.billing_period as bucket_period', // Removed old bucket field
        'pbs.bucket_id as config_id', // Added pool id
        'clb.total_minutes as psbc_total_minutes', // Added new bucket field
        'clb.overage_rate as psbc_overage_rate', // Added new bucket field
        'clb.allow_rollover as psbc_allow_rollover', // Added new bucket field
        trx.raw("'active' as status"),
        'cc.start_date',
        'cc.end_date'
      )
      .groupBy(
        'sc.service_id',
        'sc.service_name',
        'sc.description',
        'cl.contract_line_type',
        'sc.default_rate',
        'sc.unit_of_measure',
        'ps.custom_rate',
        'ps.quantity',
        'cl.contract_line_type',
        'cl.is_custom',
        'ct.currency_code',
        'cl.billing_frequency',
        'cl.cadence_owner',
        'cl.description',
        // 'bucket.total_hours', // Removed old bucket field
        // 'bucket.overage_rate', // Removed old bucket field
        // 'bucket.billing_period', // Removed old bucket field
        'pbs.bucket_id', // Added pool id
        'clb.total_minutes', // Added new bucket field
        'clb.overage_rate', // Added new bucket field
        'clb.allow_rollover', // Added new bucket field
        'cc.start_date',
        'cc.end_date',
        // Alike lines on differently cycled profiles are billed differently: one row each.
        ...(cycleOverrides.size > 0 ? ['cl.billing_profile_id', 'cc.billing_profile_id'] : [])
      );
  });

  return services.map((service): Service => {
    // What the customer is actually billed on. A line that invoices on the
    // client's billing schedule bills once per THIS client's period whatever
    // its own frequency column says (the engine never reads it), so printing
    // the stored value beside the rate would state the wrong period.
    const billedCadence = effectiveBillingCadence(
      service,
      cycleOverrides.get(service.contract_line_id) ?? clientBillingCycle,
    );
    const hasCustomRate = service.custom_rate != null;
    const rate = hasCustomRate ? service.custom_rate : service.default_rate;
    const isBucketPlan = Boolean(service.psbc_total_minutes);
    const bucketHours = service.psbc_total_minutes ? service.psbc_total_minutes / 60 : null;

    // Determine base status
    const status = determineServiceStatus(service.start_date, service.end_date);

    const currencySymbol = getCurrencySymbol(service.currency_code);

    // Format quantity display
    const quantityDisplay = service.quantity ?
      `${service.quantity} ${service.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).pluralLabel}` :
      'N/A';

    // Format bucket display using new fields
    const bucketDisplay = bucketHours ?
      `${bucketHours} hours${service.psbc_overage_rate ? ` (+${currencySymbol}${(service.psbc_overage_rate / 100).toFixed(2)}/hr overage)` : ''}` :
      'N/A';

    return {
      id: service.id,
      name: service.name,
      description: service.description || '',
      status,
      startDate: formatDate(service.start_date),
      nextBillingDate: formatDate(service.end_date),
      rate: rate != null ? {
        amount: rate.toString(),
        isCustom: hasCustomRate,
        currencyCode: service.currency_code
      } : undefined,
      quantity: service.quantity ? {
        amount: service.quantity.toString(),
        unit: service.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).pluralLabel,
        display: quantityDisplay
      } : undefined,
      // Update bucket object creation using new fields
      bucket: isBucketPlan && bucketHours ? {
        totalHours: bucketHours.toString(),
        overageRate: service.psbc_overage_rate ? // Use new field
          `${currencySymbol}${(service.psbc_overage_rate / 100).toFixed(2)}` :
          'N/A',
        // periodStart/End are derived from the client_contract_line dates
        periodStart: formatDate(service.start_date),
        periodEnd: formatDate(service.end_date),
        display: bucketDisplay
        // Consider adding allow_rollover if needed in the UI:
        // allowRollover: service.psbc_allow_rollover ?? false,
      } : undefined,
      billing: {
        type: service.contract_line_type,
        frequency: billedCadence ?? service.billing_frequency,
        isCustom: service.is_custom,
        description: service.plan_description || undefined
      },
      serviceType: service.service_type,
      displayStatus: `${status} - ${service.contract_line_type}${service.is_custom ? ' Custom' : ''}`,
      canManage: status === 'active' // Only allow management of active services
    };
  });
});

export interface ServiceUpgrade {
  id: string;
  name: string;
  description: string;
  features: string[];
  rate: {
    amount: string;
    displayAmount: string;
  };
}

export interface ServicePlan {
  id: string;
  name: string;
  description: string;
  rate: {
    amount: string;
    displayAmount: string;
  };
  isCurrentPlan: boolean;
}

export const getServiceUpgrades = withAuth(async (user, { tenant }, serviceId: string): Promise<ServicePlan[] | ClientPortalAccountActionError> => {
  const { knex } = await createTenantKnex();

  const clientId = await getClientIdFromUser(knex, user, tenant);
  if (!clientId) return noClientForUserError();

  // Get current service details
  const currentService = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    const currentServiceQuery = scopedDb.table('client_contracts as cc');
    scopedDb.tenantJoin(currentServiceQuery, 'contract_lines as cl', 'cc.contract_id', 'cl.contract_id');
    scopedDb.tenantJoin(currentServiceQuery, 'contract_line_services as ps', 'cl.contract_line_id', 'ps.contract_line_id');

    return await currentServiceQuery
      .where({
        'ps.service_id': serviceId,
        'cc.client_id': clientId,
        'cc.is_active': true,
        'cl.is_active': true,
      })
      .first();
  });

  if (!currentService) return serviceNotFoundError();

  // Get available plans for this service
  const plans = await withTransaction(knex, async (trx: Knex.Transaction): Promise<ServicePlanRow[]> => {
    const scopedDb = tenantDb(trx, tenant);
    const plansQuery = scopedDb.table('contract_lines as cl');
    scopedDb.tenantJoin(plansQuery, 'contract_line_services as ps', 'cl.contract_line_id', 'ps.contract_line_id');
    scopedDb.tenantJoin(plansQuery, 'service_catalog as sc', 'ps.service_id', 'sc.service_id');

    return await plansQuery
      .where({
        'ps.service_id': serviceId,
        'cl.is_active': true
      })
      .select(
        'cl.contract_line_id as id',
        'cl.contract_line_name as name',
        'cl.description',
        'sc.default_rate'
      );
  });

  const currencySymbol = getCurrencySymbol('USD'); // TODO: Get currency from contract when available
  return plans.map((plan): ServicePlan => ({
    id: plan.id,
    name: plan.name,
    description: plan.description || '',
    rate: {
      amount: plan.default_rate.toString(),
      displayAmount: `${currencySymbol}${(plan.default_rate / 100).toFixed(2)}/mo`
    },
    isCurrentPlan: plan.id === currentService.contract_line_id
  }));
});

/**
 * @deprecated This function operated on the legacy client_contract_lines table which is being phased out.
 * Contracts are now client-specific via client_contracts, so plan upgrade/downgrade needs to be
 * reimplemented to modify contract lines on the client's contract directly.
 * TODO: Refactor to work with the new contract architecture.
 */
export async function upgradeService(_serviceId: string, _planId: string): Promise<{ success: boolean } | ClientPortalAccountActionError> {
  return actionError('Service upgrade functionality is temporarily unavailable. Please contact support to change your plan.', 'client-portal:errors.account.serviceUpgradeUnavailable');
}

export async function downgradeService(serviceId: string, planId: string): Promise<{ success: boolean } | ClientPortalAccountActionError> {
  // Downgrade follows the same logic as upgrade
  return upgradeService(serviceId, planId);
}
