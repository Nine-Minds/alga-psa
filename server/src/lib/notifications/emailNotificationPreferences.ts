import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveEmailPreferenceEnabled } from '@alga-psa/notifications';

export interface EmailNotificationPreferenceResult {
  enabled: boolean;
  subtypeId?: number;
}

export type EmailPreferenceResolver = (userId?: string | null) => Promise<EmailNotificationPreferenceResult>;

/**
 * Email preference gate for a known recipient set (an @-mention fan-out, for example).
 *
 * Administrator and tenant settings win, then the recipient's personal
 * preference is applied. This mirrors the effective email preference state
 * used by the notification settings UI. Tenant-wide settings load once and the
 * personal preferences arrive in one `whereIn` query, so each per-recipient
 * lookup inside the returned resolver is free.
 */
export async function createEmailNotificationPreferenceResolver(
  knex: Knex,
  tenantId: string,
  subtypeName: string,
  userIds: readonly string[],
): Promise<EmailPreferenceResolver> {
  const db = tenantDb(knex, tenantId);
  const [settings, subtype] = await Promise.all([
    db.table('notification_settings').first('is_enabled'),
    db.table('notification_subtypes')
      .where({ name: subtypeName })
      .first('id', 'category_id', 'is_enabled'),
  ]);
  if (!subtype) {
    throw new Error(`Email notification subtype "${subtypeName}" is missing; check database migrations`);
  }

  const [category, subtypeSetting, categorySetting] = await Promise.all([
    db.table('notification_categories').where({ id: subtype.category_id }).first('is_enabled'),
    db.table('tenant_notification_subtype_settings').where({ subtype_id: subtype.id }).first('is_enabled'),
    db.table('tenant_notification_category_settings').where({ category_id: subtype.category_id }).first('is_enabled'),
  ]);
  if (!category) {
    throw new Error(`Email notification category ${subtype.category_id} for "${subtypeName}" is missing`);
  }

  const enabledFor = (preferenceEnabled?: boolean) => resolveEmailPreferenceEnabled(
    settings?.is_enabled,
    categorySetting?.is_enabled ?? category.is_enabled,
    subtypeSetting?.is_enabled ?? subtype.is_enabled,
    preferenceEnabled,
  );
  const rows = userIds.length > 0
    ? await db.table('user_notification_preferences')
      .where({ subtype_id: subtype.id })
      .whereIn('user_id', [...userIds])
      .select('user_id', 'is_enabled')
    : [];
  const enabledByUser = new Map<string, boolean>(
    rows.map(row => [row.user_id as string, enabledFor(row.is_enabled)]),
  );
  const defaultEnabled = enabledFor(undefined);

  return async userId => {
    const enabled = userId ? enabledByUser.get(userId) ?? defaultEnabled : defaultEnabled;
    return enabled ? { enabled: true, subtypeId: subtype.id } : { enabled: false };
  };
}