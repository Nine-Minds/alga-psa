'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { ICreditExpirationSettings } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { updateClientBillingSettings as updateClientBillingSettingsShared } from '@shared/billingClients/billingSettings';
import {
  DEFAULT_CREDIT_EXPIRATION_DAYS,
  DEFAULT_ENABLE_CREDIT_EXPIRATION,
  getDefaultCreditExpirationNotificationDays,
} from '@alga-psa/shared/billingClients/billingSettingsDefaults';

type CreditExpirationSettingsResult = ICreditExpirationSettings | ActionMessageError | ActionPermissionError;
type CreditExpirationMutationResult =
  | { success: boolean; error?: string }
  | ActionMessageError
  | ActionPermissionError;

function creditExpirationSettingsErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'Failed to update credit expiration settings';
  }

  if (error.message.startsWith('Permission denied:')) {
    return error.message;
  }

  return 'Failed to update credit expiration settings';
}

/**
 * Get credit expiration settings for a client.
 */
export const getCreditExpirationSettings = withAuth(async (
  user,
  { tenant },
  clientId: string | null
): Promise<CreditExpirationSettingsResult> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();
  if (!tenant) return actionError('Tenant context not found', 'msp/billing:errors.context.tenantContextNotFound');

  const db = tenantDb(knex, tenant);
  // A null clientId asks for the tenant defaults directly.
  const clientSettings = clientId
    ? await db.table('client_billing_settings')
        .where({
          client_id: clientId,
        })
        .first()
    : undefined;

  const defaultSettings = await db.table('default_billing_settings').first();

  const enableCreditExpiration =
    clientSettings?.enable_credit_expiration ??
    defaultSettings?.enable_credit_expiration ??
    DEFAULT_ENABLE_CREDIT_EXPIRATION;

  const creditExpirationDays =
    clientSettings?.credit_expiration_days ??
    defaultSettings?.credit_expiration_days ??
    DEFAULT_CREDIT_EXPIRATION_DAYS;

  const creditExpirationNotificationDays =
    clientSettings?.credit_expiration_notification_days ??
    defaultSettings?.credit_expiration_notification_days ??
    getDefaultCreditExpirationNotificationDays();

  return {
    enable_credit_expiration: enableCreditExpiration,
    credit_expiration_days: creditExpirationDays,
    credit_expiration_notification_days: creditExpirationNotificationDays,
  };
});

/**
 * Update credit expiration settings for a client.
 */
export const updateCreditExpirationSettings = withAuth(async (
  user,
  { tenant },
  clientId: string,
  settings: ICreditExpirationSettings
): Promise<CreditExpirationMutationResult> => {
  if (!await hasPermission(user, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  try {
    const { knex } = await createTenantKnex();
    if (!tenant) return actionError('Tenant context not found', 'msp/billing:errors.context.tenantContextNotFound');

    await knex.transaction(async (trx) => {
      await updateClientBillingSettingsShared(trx, tenant, clientId, {
        enableCreditExpiration: settings.enable_credit_expiration,
        creditExpirationDays: settings.credit_expiration_days,
        creditExpirationNotificationDays: settings.credit_expiration_notification_days,
      });
    });

    return { success: true };
  } catch (error) {
    console.error('Error updating credit expiration settings:', error);
    return {
      success: false,
      error: creditExpirationSettingsErrorMessage(error),
    };
  }
});
