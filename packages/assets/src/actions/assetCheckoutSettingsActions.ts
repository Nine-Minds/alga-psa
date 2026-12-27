'use server';

import { z } from 'zod';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import type { AssetCheckoutSettings, UpdateAssetCheckoutSettingsInput } from '@alga-psa/types';
import {
  MAX_AGREEMENT_TEXT_LENGTH,
  MAX_DEFAULT_CHECKOUT_PERIOD_DAYS,
  MAX_REMINDER_LEAD_DAYS,
  getAssetCheckoutSettings as getAssetCheckoutSettingsModel,
  isAssetCheckoutSettingsValidationError,
  updateAssetCheckoutSettings as updateAssetCheckoutSettingsModel,
} from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  assetActionErrorFrom,
  assetValidationError,
  type AssetActionError,
} from './assetActionErrors';

const updateAssetCheckoutSettingsSchema = z
  .object({
    default_checkout_period_days: z
      .number()
      .int()
      .min(1)
      .max(MAX_DEFAULT_CHECKOUT_PERIOD_DAYS)
      .nullable()
      .optional(),
    reminder_lead_days: z
      .number()
      .int()
      .min(1)
      .max(MAX_REMINDER_LEAD_DAYS)
      .nullable()
      .optional(),
    default_requires_acceptance: z.boolean().optional(),
    email_holders_on_checkout: z.boolean().optional(),
    email_holders_on_checkin: z.boolean().optional(),
    notify_effective_holder: z.boolean().optional(),
    agreement_text: z.string().max(MAX_AGREEMENT_TEXT_LENGTH).optional(),
  })
  .strict();

/**
 * Loads tenant asset checkout settings.
 *
 * Ungated by feature flags so checkout consumers and settings pages share one contract.
 * Readable by users with `asset:read` (e.g. technicians opening CheckOutDialog) or
 * `system_settings:read` (e.g. admins viewing Settings → Assets).
 */
export const getAssetCheckoutSettings = withAuth(async (
  user,
  { tenant },
): Promise<AssetCheckoutSettings | AssetActionError> => {
  const [canReadAssets, canReadSystemSettings] = await Promise.all([
    hasPermission(user, 'asset', 'read'),
    hasPermission(user, 'system_settings', 'read'),
  ]);

  if (!canReadAssets && !canReadSystemSettings) {
    return permissionError(
      'Permission denied: Cannot view asset checkout settings',
      'msp/settings:assets.checkout.errors.readDenied',
    );
  }

  const { knex } = await createTenantKnex();
  return getAssetCheckoutSettingsModel(knex, tenant);
});

/**
 * Returns whether the current user can modify tenant asset checkout settings.
 */
export const canManageAssetCheckoutSettings = withAuth(async (user) =>
  hasPermission(user, 'system_settings', 'update'),
);

/**
 * Updates tenant asset checkout settings.
 *
 * Requires `system_settings:update`. Validates input fail-fast with Zod and delegates
 * transactional persistence and agreement versioning to `assetCheckoutSettingsModel`.
 */
export const updateAssetCheckoutSettings = withAuth(async (
  user,
  { tenant },
  input: UpdateAssetCheckoutSettingsInput,
): Promise<AssetCheckoutSettings | AssetActionError> => {
  if (!(await hasPermission(user, 'system_settings', 'update'))) {
    return permissionError(
      'Permission denied: Cannot update asset checkout settings',
      'msp/settings:assets.checkout.errors.updateDenied',
    );
  }

  const parsed = updateAssetCheckoutSettingsSchema.safeParse(input);
  if (!parsed.success) {
    return assetValidationError(
      parsed.error.issues.map((issue) => ({
        code: issue.code,
        message: issue.message,
        path: issue.path.filter(
          (segment): segment is string | number =>
            typeof segment === 'string' || typeof segment === 'number',
        ),
      })),
    );
  }

  const { knex } = await createTenantKnex();
  try {
    return await updateAssetCheckoutSettingsModel(knex, tenant, parsed.data, user.user_id);
  } catch (error) {
    if (isAssetCheckoutSettingsValidationError(error)) {
      return actionError(error.message);
    }
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
