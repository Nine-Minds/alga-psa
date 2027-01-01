'use server'

import { advanceCatalogRateRevision, createTenantKnex, tenantDb, withTransaction } from "@alga-psa/db";
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { assertBoardScopedTicketStatusSelection } from '@shared/lib/boardScopedTicketStatusValidation';
import { CONTRACT_CADENCE_ROLLOUT_BLOCK_MESSAGE } from '@shared/billingClients/cadenceOwnerRollout';
import { updateClientBillingSettings as updateClientBillingSettingsShared } from '@shared/billingClients/billingSettings';
import {
  DEFAULT_CREDIT_EXPIRATION_DAYS,
  DEFAULT_ENABLE_CREDIT_EXPIRATION,
  DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES,
  DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING,
  getDefaultCreditExpirationNotificationDays,
} from '@alga-psa/shared/billingClients/billingSettingsDefaults';
import {
  assertValidTenantDefaultTimeEntryService,
  InvalidDefaultTimeEntryServiceError,
} from '@shared/billingClients/defaultTimeEntryServiceValidation';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import {
  normalizeBillingCurrencyCode,
  syncSystemManagedDefaultContractCurrency,
} from '@alga-psa/shared/billingClients/defaultContract';
import { paymentTermDefinitionSchema, paymentTermIdSchema, type PaymentTermRule } from '@shared/billingClients/paymentTermRules';
import { isPaymentTerms } from '@shared/billingClients/paymentPreferences';
import {
  InvalidLegacyPaymentTermError,
  listPaymentTerms,
  listUnrecognizedPaymentTerms,
  readTenantDefaultPaymentTerms,
  remapUnrecognizedPaymentTerm,
  type RemapUnrecognizedPaymentTermResult,
  type UnrecognizedPaymentTermSummary,
} from '@shared/billingClients/tenantPaymentTerms';
import type { CadenceOwner, IUserWithRoles } from '@alga-psa/types';
import { DEFAULT_QUOTE_VALIDITY_DAYS, isValidQuoteValidityDays } from '../constants/billing';

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

type RenewalMode = 'none' | 'manual' | 'auto';
type RenewalDueDateActionPolicy = 'queue_only' | 'create_ticket';
type RecurringCadenceRolloutState = 'mixed_enabled';

const DEFAULT_RENEWAL_MODE: RenewalMode = 'manual';
const DEFAULT_NOTICE_PERIOD_DAYS = 30;
const DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY: RenewalDueDateActionPolicy = 'create_ticket';
const DEFAULT_RECURRING_CADENCE_OWNER: CadenceOwner = 'client';
const DEFAULT_RECURRING_CADENCE_ROLLOUT_STATE: RecurringCadenceRolloutState = 'mixed_enabled';
type BillingSettingsActionError = ActionMessageError | ActionPermissionError;
const requireBillingSettingsUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing_settings', 'update')) {
    return permissionError('Permission denied: Cannot update billing settings', 'msp/billing-settings:errors.permissions.updateSettings');
  }
  return null;
};

/**
 * Effective tenant currencies fall back to USD, and the requested new value is
 * normalized before it is compared or persisted so whitespace/casing cannot
 * trigger a spurious client-default propagation.
 */
const normalizeCurrencyCode = (value: string | null | undefined): string =>
  normalizeBillingCurrencyCode(value);

export interface DefaultBillingSettingsUpdateResult {
  success: boolean;
  /** Present when `defaultCurrencyCode` was supplied. */
  previousCurrencyCode?: string;
  /** Present when `defaultCurrencyCode` was supplied. */
  currencyCode?: string;
  /** Present only when the effective currency actually changed. */
  propagatedClientCount?: number;
  /** Present only when the effective currency actually changed. */
  preservedClientCount?: number;
}

export interface BillingSettings {
  zeroDollarInvoiceHandling: 'normal' | 'finalized';
  suppressZeroDollarInvoices: boolean;
  defaultCurrencyCode?: string;
  enableCreditExpiration?: boolean;
  creditExpirationDays?: number;
  creditExpirationNotificationDays?: number[];
  /** The customer holds a credit balance in the external accounting system (e.g. QBO). */
  hasExternalCredit?: boolean;
  /** Free-text shown alongside the flag (e.g. "Paid through Dec 2026 by check"). */
  externalCreditNote?: string | null;
  defaultRenewalMode?: RenewalMode;
  defaultNoticePeriodDays?: number;
  defaultQuoteValidityDays?: number;
  /** undefined = leave unchanged; a known term = tenant default; null = clear (not set, resolves to Net 30). */
  defaultPaymentTerms?: string | null;
  renewalDueDateActionPolicy?: RenewalDueDateActionPolicy;
  renewalTicketBoardId?: string;
  renewalTicketStatusId?: string;
  renewalTicketPriority?: string;
  renewalTicketAssigneeId?: string;
  defaultRecurringCadenceOwner?: CadenceOwner;
  recurringCadenceRolloutState?: RecurringCadenceRolloutState;
  recurringCadenceRolloutMessage?: string;
  /** undefined = leave unchanged; true/false = client override; null = revert to tenant default. */
  creditAutoApplyEnabled?: boolean | null;
  /** undefined = leave unchanged; an order = client override; null = revert to tenant default. */
  creditApplicationOrder?: 'expiration_first' | 'oldest_first' | 'newest_first' | null;
  /** undefined = leave unchanged; 'all'/'restricted' = override; null = revert to tenant default (client) / coerced to 'all' (tenant). */
  creditServiceTypeRestrictionMode?: 'all' | 'restricted' | null;
  /** null = no restriction; array = restrict credit application to these service type ids. */
  creditEligibleServiceTypeIds?: string[] | null;
  /** undefined = leave unchanged; a service id = override; null = clear (tenant) / revert to tenant default (client). */
  defaultTimeEntryServiceId?: string | null;
}

export const getDefaultBillingSettings = withAuth(async (
  user,
  { tenant }
): Promise<BillingSettings | BillingSettingsActionError> => {
  if (!await hasPermission(user as any, 'billing_settings', 'read')) {
    return permissionError('Permission denied: Cannot read billing settings', 'msp/billing-settings:errors.permissions.readSettings');
  }
  const { knex } = await createTenantKnex();

  const { settings, defaultPaymentTerms } = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return {
      settings: await tenantScopedTable(trx, tenant, 'default_billing_settings').first(),
      // Normalized read: null when unset or unrecognised (resolves to Net 30).
      defaultPaymentTerms: await readTenantDefaultPaymentTerms(trx, tenant),
    };
  });

  if (!settings) {
    // Return default settings if none exist
    return {
      zeroDollarInvoiceHandling: DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING,
      suppressZeroDollarInvoices: DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES,
      defaultCurrencyCode: 'USD',
      enableCreditExpiration: DEFAULT_ENABLE_CREDIT_EXPIRATION,
      creditExpirationDays: DEFAULT_CREDIT_EXPIRATION_DAYS,
      creditExpirationNotificationDays: getDefaultCreditExpirationNotificationDays(),
      defaultRenewalMode: DEFAULT_RENEWAL_MODE,
      defaultNoticePeriodDays: DEFAULT_NOTICE_PERIOD_DAYS,
      defaultQuoteValidityDays: DEFAULT_QUOTE_VALIDITY_DAYS,
      defaultPaymentTerms: null,
      renewalDueDateActionPolicy: DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY,
      renewalTicketBoardId: undefined,
      renewalTicketStatusId: undefined,
      renewalTicketPriority: undefined,
      renewalTicketAssigneeId: undefined,
      defaultRecurringCadenceOwner: DEFAULT_RECURRING_CADENCE_OWNER,
      recurringCadenceRolloutState: DEFAULT_RECURRING_CADENCE_ROLLOUT_STATE,
      recurringCadenceRolloutMessage: CONTRACT_CADENCE_ROLLOUT_BLOCK_MESSAGE,
      defaultTimeEntryServiceId: undefined,
    };
  }

  const renewalMode =
    settings.default_renewal_mode === 'none' ||
    settings.default_renewal_mode === 'manual' ||
    settings.default_renewal_mode === 'auto'
      ? settings.default_renewal_mode
      : DEFAULT_RENEWAL_MODE;

  const renewalDueDateActionPolicy =
    settings.renewal_due_date_action_policy === 'queue_only' ||
    settings.renewal_due_date_action_policy === 'create_ticket'
      ? settings.renewal_due_date_action_policy
      : DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY;

    return {
      zeroDollarInvoiceHandling: settings.zero_dollar_invoice_handling ?? DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING,
      suppressZeroDollarInvoices: settings.suppress_zero_dollar_invoices ?? DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES,
      defaultCurrencyCode: settings.default_currency_code ?? 'USD',
      enableCreditExpiration: settings.enable_credit_expiration ?? DEFAULT_ENABLE_CREDIT_EXPIRATION,
      creditExpirationDays: settings.credit_expiration_days ?? DEFAULT_CREDIT_EXPIRATION_DAYS,
      creditExpirationNotificationDays: settings.credit_expiration_notification_days ?? getDefaultCreditExpirationNotificationDays(),
      defaultRenewalMode: renewalMode,
      defaultNoticePeriodDays: settings.default_notice_period_days ?? DEFAULT_NOTICE_PERIOD_DAYS,
      defaultQuoteValidityDays: settings.default_quote_validity_days ?? DEFAULT_QUOTE_VALIDITY_DAYS,
      defaultPaymentTerms,
      renewalDueDateActionPolicy,
      renewalTicketBoardId: settings.renewal_ticket_board_id ?? undefined,
      renewalTicketStatusId: settings.renewal_ticket_status_id ?? undefined,
      renewalTicketPriority: settings.renewal_ticket_priority ?? undefined,
      renewalTicketAssigneeId: settings.renewal_ticket_assignee_id ?? undefined,
      defaultRecurringCadenceOwner: DEFAULT_RECURRING_CADENCE_OWNER,
      recurringCadenceRolloutState: DEFAULT_RECURRING_CADENCE_ROLLOUT_STATE,
      recurringCadenceRolloutMessage: CONTRACT_CADENCE_ROLLOUT_BLOCK_MESSAGE,
      creditAutoApplyEnabled: settings.credit_auto_apply_enabled ?? true,
      creditApplicationOrder: settings.credit_application_order ?? 'expiration_first',
      creditServiceTypeRestrictionMode: settings.credit_service_type_restriction_mode === 'restricted'
        ? 'restricted'
        : 'all',
      creditEligibleServiceTypeIds: settings.credit_eligible_service_type_ids ?? null,
      defaultTimeEntryServiceId: settings.default_time_entry_service_id ?? undefined,
    };
  });

export const updateDefaultBillingSettings = withAuth(async (
  user,
  { tenant },
  data: Partial<BillingSettings>
): Promise<DefaultBillingSettingsUpdateResult | BillingSettingsActionError> => {
  const denied = await requireBillingSettingsUpdatePermission(user);
  if (denied) return denied;

  const { knex } = await createTenantKnex();
  const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
  if ((await clientScope.narrowing('client')).narrowed) {
    return permissionError('Permission denied', 'msp/billing-settings:errors.permissions.updateSettings');
  }
  // The billing settings page's sections save independently against this one
  // row; only keys present in `data` are written, so one section's save can't
  // clobber another section's just-saved values with its stale snapshot.
  const has = (key: keyof BillingSettings) => Object.prototype.hasOwnProperty.call(data, key);
  const currencySupplied = has('defaultCurrencyCode');

  let propagation: {
    previousCurrencyCode: string;
    requestedCurrencyCode: string;
    currencyChanged: boolean;
    propagatedClientCount: number;
    preservedClientCount: number;
  };

  if (has('defaultQuoteValidityDays') && !isValidQuoteValidityDays(data.defaultQuoteValidityDays)) {
    return actionError('Default quote validity must be between 1 and 365 days', 'msp/billing-settings:general.quotes.errors.range');
  }

  try {
    propagation = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Lock the settings row so concurrent currency saves cannot both decide
      // to propagate from a stale previous default.
      const existingSettings = await tenantScopedTable(trx, tenant, 'default_billing_settings')
        .forUpdate()
        .first();

      if (has('defaultPaymentTerms')) {
        await assertPaymentTermAssignment(trx, tenant, data.defaultPaymentTerms, existingSettings?.default_payment_terms);
      }

      // A tenant currency change propagates to client currency snapshots that
      // still equal the previous tenant default; clients on any other currency
      // are preserved. Historical client rows carry no provenance bit, so a
      // value equal to the old default is treated as inherited (documented
      // limitation: an explicit same-value override follows the tenant).
      const previousCurrencyCode = normalizeCurrencyCode(existingSettings?.default_currency_code);
      const requestedCurrencyCode = currencySupplied
        ? normalizeCurrencyCode(data.defaultCurrencyCode)
        : previousCurrencyCode;
      const currencyChanged = currencySupplied && requestedCurrencyCode !== previousCurrencyCode;

      let propagatedClientCount = 0;
      let preservedClientCount = 0;
      let billingLockAcquired = false;
      const evaluatedClientIds = new Set<string>();
      let allClients: Array<{ client_id: string; default_currency_code?: string | null }> | null = null;

      if (currencyChanged) {
        allClients = (await tenantScopedTable(trx, tenant, 'clients')
          .select('client_id', 'default_currency_code')) as Array<{
          client_id: string;
          default_currency_code?: string | null;
        }>;
        const totalClients = allClients.length;
        const candidateClients = allClients.filter(
          (client) => normalizeCurrencyCode(client.default_currency_code) === previousCurrencyCode
        );

        const eligibleClientIds: string[] = [];
        if (candidateClients.length > 0) {
          await lockTenantBilling(trx, tenant);
          billingLockAcquired = true;

          for (const client of candidateClients) {
            evaluatedClientIds.add(client.client_id);
            const syncResult = await syncSystemManagedDefaultContractCurrency(trx, {
              tenant,
              clientId: client.client_id,
              targetCurrencyCode: requestedCurrencyCode,
              onBlocked: 'skip',
              billingLockHeld: true,
            });
            if (syncResult.status !== 'blocked') {
              eligibleClientIds.push(client.client_id);
            }
          }
        }

        if (eligibleClientIds.length > 0) {
          propagatedClientCount = await tenantScopedTable(trx, tenant, 'clients')
            .whereIn('client_id', eligibleClientIds)
            .update({
              default_currency_code: requestedCurrencyCode,
              updated_at: trx.fn.now(),
            });
        }

        preservedClientCount = Math.max(0, totalClients - propagatedClientCount);
      }

      if (currencySupplied) {
        const defaultContracts = (await tenantScopedTable(trx, tenant, 'contracts')
          .where({ is_system_managed_default: true })
          .select('owner_client_id', 'currency_code', 'is_template')) as Array<{
          owner_client_id?: string | null;
          currency_code?: string | null;
          is_template?: boolean | null;
        }>;
        const mismatchedOwnerIds = [
          ...new Set(
            defaultContracts
              .filter(
                (row) =>
                  row.is_template !== true &&
                  typeof row.owner_client_id === 'string' &&
                  row.owner_client_id.length > 0 &&
                  !evaluatedClientIds.has(row.owner_client_id) &&
                  normalizeCurrencyCode(row.currency_code) !== requestedCurrencyCode
              )
              .map((row) => row.owner_client_id as string)
          ),
        ];

        if (mismatchedOwnerIds.length > 0) {
          const targetClients = allClients
            ? allClients.filter(
                (client) =>
                  mismatchedOwnerIds.includes(client.client_id) &&
                  normalizeCurrencyCode(client.default_currency_code) === requestedCurrencyCode
              )
            : (
                (await tenantScopedTable(trx, tenant, 'clients')
                  .whereIn('client_id', mismatchedOwnerIds)
                  .select('client_id', 'default_currency_code')) as Array<{
                  client_id: string;
                  default_currency_code?: string | null;
                }>
              ).filter(
                (client) => normalizeCurrencyCode(client.default_currency_code) === requestedCurrencyCode
              );

          if (targetClients.length > 0) {
            if (!billingLockAcquired) {
              await lockTenantBilling(trx, tenant);
              billingLockAcquired = true;
            }
            for (const client of targetClients) {
              await syncSystemManagedDefaultContractCurrency(trx, {
                tenant,
                clientId: client.client_id,
                targetCurrencyCode: requestedCurrencyCode,
                onBlocked: 'skip',
                billingLockHeld: true,
              });
            }
          }
        }
      }

      if (has('renewalTicketBoardId') || has('renewalTicketStatusId')) {
        await assertBoardScopedTicketStatusSelection({
          trx,
          tenant,
          boardId: (has('renewalTicketBoardId') ? data.renewalTicketBoardId : existingSettings?.renewal_ticket_board_id) ?? null,
          statusId: (has('renewalTicketStatusId') ? data.renewalTicketStatusId : existingSettings?.renewal_ticket_status_id) ?? null,
          statusLabel: 'Renewal ticket status',
        });
      }

      // The migration has no FK, so validate a non-null default before writing it.
      // Null (clear) and undefined (leave unchanged) skip validation.
      if (has('defaultTimeEntryServiceId') && data.defaultTimeEntryServiceId != null) {
        await assertValidTenantDefaultTimeEntryService(trx, tenant, data.defaultTimeEntryServiceId);
      }

      const renewalMode =
        data.defaultRenewalMode === 'none' ||
        data.defaultRenewalMode === 'manual' ||
        data.defaultRenewalMode === 'auto'
          ? data.defaultRenewalMode
          : DEFAULT_RENEWAL_MODE;

      const noticePeriodDays =
        Number.isInteger(data.defaultNoticePeriodDays) && (data.defaultNoticePeriodDays as number) >= 0
          ? data.defaultNoticePeriodDays
          : DEFAULT_NOTICE_PERIOD_DAYS;

      const renewalDueDateActionPolicy =
        data.renewalDueDateActionPolicy === 'queue_only' ||
        data.renewalDueDateActionPolicy === 'create_ticket'
          ? data.renewalDueDateActionPolicy
          : DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY;

      const columnValues: Record<string, unknown> = {};
      if (currencySupplied) columnValues.default_currency_code = requestedCurrencyCode;
      if (has('defaultRenewalMode')) columnValues.default_renewal_mode = renewalMode;
      if (has('defaultNoticePeriodDays')) columnValues.default_notice_period_days = noticePeriodDays;
      if (has('defaultQuoteValidityDays')) columnValues.default_quote_validity_days = data.defaultQuoteValidityDays;
      if (has('defaultPaymentTerms')) columnValues.default_payment_terms = data.defaultPaymentTerms || null;
      if (has('renewalDueDateActionPolicy')) columnValues.renewal_due_date_action_policy = renewalDueDateActionPolicy;
      if (has('renewalTicketBoardId')) columnValues.renewal_ticket_board_id = data.renewalTicketBoardId ?? null;
      if (has('renewalTicketStatusId')) columnValues.renewal_ticket_status_id = data.renewalTicketStatusId ?? null;
      if (has('renewalTicketPriority')) columnValues.renewal_ticket_priority = data.renewalTicketPriority ?? null;
      if (has('renewalTicketAssigneeId')) columnValues.renewal_ticket_assignee_id = data.renewalTicketAssigneeId ?? null;
      if (has('zeroDollarInvoiceHandling')) columnValues.zero_dollar_invoice_handling = data.zeroDollarInvoiceHandling;
      if (has('suppressZeroDollarInvoices')) columnValues.suppress_zero_dollar_invoices = data.suppressZeroDollarInvoices;
      if (has('enableCreditExpiration')) columnValues.enable_credit_expiration = data.enableCreditExpiration;
      if (has('creditExpirationDays')) columnValues.credit_expiration_days = data.creditExpirationDays;
      if (has('creditExpirationNotificationDays')) columnValues.credit_expiration_notification_days = data.creditExpirationNotificationDays;
      if (has('creditAutoApplyEnabled')) columnValues.credit_auto_apply_enabled = data.creditAutoApplyEnabled ?? true;
      if (has('creditApplicationOrder')) columnValues.credit_application_order = data.creditApplicationOrder ?? 'expiration_first';
      if (has('defaultTimeEntryServiceId')) columnValues.default_time_entry_service_id = data.defaultTimeEntryServiceId ?? null;

      // Service-type restriction: mode is the source of truth; derive a single
      // consistent mode + ids pair so the DB CHECK constraints always hold.
      const creditRestriction = (() => {
        const modeProvided = has('creditServiceTypeRestrictionMode');
        const idsProvided = has('creditEligibleServiceTypeIds');
        const ids = data.creditEligibleServiceTypeIds;
        const idsArray = Array.isArray(ids) && ids.length > 0 ? ids : null;

        if (modeProvided) {
          const mode = data.creditServiceTypeRestrictionMode === 'restricted' ? 'restricted' as const : 'all' as const;
          return { mode, ids: mode === 'restricted' && idsArray ? JSON.stringify(idsArray) : null };
        }
        if (idsProvided) {
          return idsArray
            ? { mode: 'restricted' as const, ids: JSON.stringify(idsArray) }
            : { mode: 'all' as const, ids: null };
        }
        return null;
      })();

      if (creditRestriction) {
        columnValues.credit_service_type_restriction_mode = creditRestriction.mode;
        columnValues.credit_eligible_service_type_ids = creditRestriction.ids;
      }

      if (existingSettings) {
        if (Object.keys(columnValues).length > 0) {
          await tenantScopedTable(trx, tenant, 'default_billing_settings')
            .update({
              ...columnValues,
              updated_at: trx.fn.now()
            });
        }
      } else {
        await tenantScopedTable(trx, tenant, 'default_billing_settings').insert({
          tenant,
          zero_dollar_invoice_handling: data.zeroDollarInvoiceHandling ?? DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING,
          suppress_zero_dollar_invoices: data.suppressZeroDollarInvoices ?? DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES,
          enable_credit_expiration: data.enableCreditExpiration ?? DEFAULT_ENABLE_CREDIT_EXPIRATION,
          credit_expiration_days: data.creditExpirationDays ?? DEFAULT_CREDIT_EXPIRATION_DAYS,
          credit_expiration_notification_days: data.creditExpirationNotificationDays ?? getDefaultCreditExpirationNotificationDays(),
          default_currency_code: requestedCurrencyCode,
          default_renewal_mode: renewalMode,
          default_notice_period_days: noticePeriodDays,
          default_quote_validity_days: data.defaultQuoteValidityDays ?? DEFAULT_QUOTE_VALIDITY_DAYS,
          default_payment_terms: data.defaultPaymentTerms || null,
          renewal_due_date_action_policy: renewalDueDateActionPolicy,
          renewal_ticket_board_id: data.renewalTicketBoardId ?? null,
          renewal_ticket_status_id: data.renewalTicketStatusId ?? null,
          renewal_ticket_priority: data.renewalTicketPriority ?? null,
          renewal_ticket_assignee_id: data.renewalTicketAssigneeId ?? null,
          credit_auto_apply_enabled: data.creditAutoApplyEnabled ?? true,
          credit_application_order: data.creditApplicationOrder ?? 'expiration_first',
          credit_service_type_restriction_mode: creditRestriction?.mode ?? 'all',
          credit_eligible_service_type_ids: creditRestriction?.ids ?? null,
          default_time_entry_service_id: data.defaultTimeEntryServiceId ?? null,
        });
      }

      if (currencyChanged) await advanceCatalogRateRevision(trx, tenant);

      return {
        previousCurrencyCode,
        requestedCurrencyCode,
        currencyChanged,
        propagatedClientCount,
        preservedClientCount,
      };
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'BoardScopedTicketStatusSelectionError') {
      return actionError(error.message);
    }
    if (error instanceof InvalidPaymentTermError) {
      return actionError(error.message, 'msp/billing-settings:general.paymentTerms.errors.invalid');
    }
    if (error instanceof InvalidDefaultTimeEntryServiceError) {
      return actionError(error.message);
    }
    throw error;
  }

  const result: DefaultBillingSettingsUpdateResult = { success: true };
  if (currencySupplied) {
    result.previousCurrencyCode = propagation.previousCurrencyCode;
    result.currencyCode = propagation.requestedCurrencyCode;
    if (propagation.currencyChanged) {
      result.propagatedClientCount = propagation.propagatedClientCount;
      result.preservedClientCount = propagation.preservedClientCount;
    }
  }
  return result;
});

export const getClientContractLineSettings = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<BillingSettings | null | BillingSettingsActionError> => {
  if (!await hasPermission(user as any, 'billing_settings', 'read')) {
    return permissionError('Permission denied: Cannot read client billing settings', 'msp/billing-settings:errors.permissions.readClientSettings');
  }
  const { knex } = await createTenantKnex();

  const settings = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, tenant, 'client_billing_settings')
      .where({
        client_id: clientId
      })
      .first();
  });

  if (!settings) {
    return null;
  }

  return {
    zeroDollarInvoiceHandling: settings.zero_dollar_invoice_handling,
    suppressZeroDollarInvoices: settings.suppress_zero_dollar_invoices,
    enableCreditExpiration: settings.enable_credit_expiration,
    creditExpirationDays: settings.credit_expiration_days,
    creditExpirationNotificationDays: settings.credit_expiration_notification_days,
    hasExternalCredit: settings.has_external_credit,
    externalCreditNote: settings.external_credit_note,
    defaultRecurringCadenceOwner: DEFAULT_RECURRING_CADENCE_OWNER,
    recurringCadenceRolloutState: DEFAULT_RECURRING_CADENCE_ROLLOUT_STATE,
    recurringCadenceRolloutMessage: CONTRACT_CADENCE_ROLLOUT_BLOCK_MESSAGE,
    creditAutoApplyEnabled: settings.credit_auto_apply_enabled ?? undefined,
    creditApplicationOrder: settings.credit_application_order ?? undefined,
    creditServiceTypeRestrictionMode: settings.credit_service_type_restriction_mode === 'all' || settings.credit_service_type_restriction_mode === 'restricted'
      ? settings.credit_service_type_restriction_mode
      : undefined,
    creditEligibleServiceTypeIds: settings.credit_eligible_service_type_ids ?? null,
    defaultTimeEntryServiceId: settings.default_time_entry_service_id ?? null,
  };
});

export const updateClientContractLineSettings = withAuth(async (
  user,
  { tenant },
  clientId: string,
  data: BillingSettings | null // null to remove override
): Promise<{ success: boolean } | BillingSettingsActionError> => {
  if (!await hasPermission(user as any, 'billing_settings', 'update')) {
    return permissionError('Permission denied: Cannot update client billing settings', 'msp/billing-settings:errors.permissions.updateClientSettings');
  }
  const { knex } = await createTenantKnex();

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await updateClientBillingSettingsShared(
        trx,
        tenant,
        clientId,
        data
          ? {
              zeroDollarInvoiceHandling: data.zeroDollarInvoiceHandling,
              suppressZeroDollarInvoices: data.suppressZeroDollarInvoices,
              enableCreditExpiration: data.enableCreditExpiration,
              creditExpirationDays: data.creditExpirationDays,
              creditExpirationNotificationDays: data.creditExpirationNotificationDays,
              hasExternalCredit: data.hasExternalCredit,
              externalCreditNote: data.externalCreditNote,
              creditAutoApplyEnabled: data.creditAutoApplyEnabled,
              creditApplicationOrder: data.creditApplicationOrder,
              creditServiceTypeRestrictionMode: data.creditServiceTypeRestrictionMode,
              creditEligibleServiceTypeIds: data.creditEligibleServiceTypeIds,
              defaultTimeEntryServiceId: data.defaultTimeEntryServiceId,
            }
          : null
      );
    });
  } catch (error) {
    if (error instanceof InvalidDefaultTimeEntryServiceError) {
      return actionError(error.message);
    }
    throw error;
  }

  return { success: true };
});

export const getBillingPaymentTerms = withAuth(async (user, { tenant }) => {
  if (!await hasPermission(user as any, 'billing_settings', 'read')) {
    return permissionError('Permission denied', 'msp/billing-settings:errors.permissions.readSettings');
  }
  const { knex } = await createTenantKnex();
  return listPaymentTerms(knex, tenant, true);
});

type TermChange = { id?: string; name: string; rule: PaymentTermRule } | { id: string; archive: true };

export const saveBillingPaymentTerm = withAuth(async (user, { tenant }, input: TermChange) => {
  const denied = await requireBillingSettingsUpdatePermission(user);
  if (denied) return denied;
  const invalid = () => actionError('Choose a valid, unique term name and rule.', 'features/billing:namedTerms.invalid');
  const id = input.id;
  if (id !== undefined && (isPaymentTerms(id) || !paymentTermIdSchema.safeParse(id).success)) return invalid();
  const archive = 'archive' in input && input.archive === true;
  const definition = paymentTermDefinitionSchema.safeParse(input);
  if (archive ? !id : !definition.success) return invalid();
  const { knex } = await createTenantKnex();
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const values = archive ? { is_active: false } : {
        name: definition.data!.name, ...definition.data!.rule,
      };
      if (id) {
        const changed = await tenantDb(trx, tenant)
          .table('tenant_payment_terms')
          .where({ payment_term_id: id, is_active: true })
          .update({ ...values, updated_at: new Date() });
        if (!changed) return invalid();
      } else {
        const maxRow = await tenantDb(trx, tenant)
          .table('tenant_payment_terms')
          .max({ maxSortOrder: 'sort_order' })
          .first() as { maxSortOrder?: number | string | null } | undefined;
        const nextSortOrder = Number(maxRow?.maxSortOrder ?? 0) + 1;
        await tenantDb(trx, tenant)
          .table('tenant_payment_terms')
          .insert({ tenant, ...values, sort_order: nextSortOrder });
      }
      return listPaymentTerms(trx, tenant, true);
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return invalid();
    throw error;
  }
});

export const reorderBillingPaymentTerms = withAuth(async (
  user,
  { tenant },
  orderedIds: string[],
) => {
  const denied = await requireBillingSettingsUpdatePermission(user);
  if (denied) return denied;
  const invalid = () => actionError(
    'Provide a valid list of custom payment terms to reorder.',
    'features/billing:namedTerms.reorderInvalid',
  );
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) return invalid();
  const seen = new Set<string>();
  for (const id of orderedIds) {
    if (
      typeof id !== 'string' ||
      isPaymentTerms(id) ||
      !paymentTermIdSchema.safeParse(id).success ||
      seen.has(id)
    ) {
      return invalid();
    }
    seen.add(id);
  }
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const existing = await tenantDb(trx, tenant)
      .table('tenant_payment_terms')
      .whereIn('payment_term_id', orderedIds)
      .select('payment_term_id');
    if (existing.length !== orderedIds.length) return invalid();
    const now = new Date();
    for (let index = 0; index < orderedIds.length; index += 1) {
      await tenantDb(trx, tenant)
        .table('tenant_payment_terms')
        .where({ payment_term_id: orderedIds[index] })
        .update({ sort_order: index + 1, updated_at: now });
    }
    return listPaymentTerms(trx, tenant, true);
  });
});

export interface MapUnrecognizedPaymentTermResult extends RemapUnrecognizedPaymentTermResult {
  unrecognized: UnrecognizedPaymentTermSummary[];
}

export const getUnrecognizedPaymentTerms = withAuth(async (
  user,
  { tenant },
): Promise<UnrecognizedPaymentTermSummary[] | BillingSettingsActionError> => {
  if (!await hasPermission(user as any, 'billing_settings', 'read')) {
    return permissionError('Permission denied', 'msp/billing-settings:errors.permissions.readSettings');
  }
  const { knex } = await createTenantKnex();
  const clientScope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
  if ((await clientScope.narrowing('client')).narrowed) {
    return permissionError('Permission denied', 'msp/billing-settings:errors.permissions.readSettings');
  }
  return listUnrecognizedPaymentTerms(knex, tenant);
});

export const mapUnrecognizedPaymentTerm = withAuth(async (
  user,
  { tenant },
  input: { legacyValue: string; targetTermId: string | null },
): Promise<MapUnrecognizedPaymentTermResult | BillingSettingsActionError> => {
  const denied = await requireBillingSettingsUpdatePermission(user);
  if (denied) return denied;
  if (!input || typeof input.legacyValue !== 'string' || (input.targetTermId !== null && typeof input.targetTermId !== 'string')) {
    return actionError('Choose a valid payment term to map this legacy value.', 'features/billing:namedTerms.legacyMapInvalid');
  }
  const { knex } = await createTenantKnex();
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
      if ((await clientScope.narrowing('client')).narrowed) {
        return permissionError('Permission denied', 'msp/billing-settings:errors.permissions.updateSettings');
      }
      const counts = await remapUnrecognizedPaymentTerm(trx, tenant, input.legacyValue, input.targetTermId);
      const unrecognized = await listUnrecognizedPaymentTerms(trx, tenant);
      return { ...counts, unrecognized };
    });
  } catch (error) {
    if (error instanceof InvalidPaymentTermError || error instanceof InvalidLegacyPaymentTermError) {
      return actionError(error.message, 'features/billing:namedTerms.legacyMapInvalid');
    }
    throw error;
  }
});
