import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';

const LOG_PREFIX = '[AssetEmailSubscriber]';

export async function isAssetNotificationEnabled(
  db: Knex,
  tenantId: string,
  subtypeName: string,
  recipientUserId?: string
): Promise<{ enabled: boolean; subtypeId?: number }> {
  const scoped = tenantDb(db, tenantId);

  const settings = await scoped.table('notification_settings').first();
  if (settings && !settings.is_enabled) return { enabled: false };

  const subtype = await scoped.table('notification_subtypes').where({ name: subtypeName }).first();
  if (!subtype) {
    // The migration seeds it; a tenant without it has not been migrated, so send nothing.
    logger.warn(`${LOG_PREFIX} Notification subtype not found`, { subtypeName, tenantId });
    return { enabled: false };
  }

  const subtypeSetting = await scoped.table('tenant_notification_subtype_settings').where({ subtype_id: subtype.id }).first();
  if (!(subtypeSetting?.is_enabled ?? true)) return { enabled: false };

  const categorySetting = await scoped.table('tenant_notification_category_settings').where({ category_id: subtype.category_id }).first();
  if (!(categorySetting?.is_enabled ?? true)) return { enabled: false };

  if (recipientUserId) {
    const preference = await scoped
      .table('user_notification_preferences')
      .where({ user_id: recipientUserId, subtype_id: subtype.id })
      .first();
    if (preference && !preference.is_enabled) return { enabled: false };
  }

  return { enabled: true, subtypeId: subtype.id };
}

export function formatInstant(value: string | undefined, locale: string, withTime: boolean): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      ...(withTime ? { timeStyle: 'short' } : {}),
      timeZone: 'UTC',
    }).format(date) + (withTime ? ' UTC' : '');
  } catch {
    return value;
  }
}

export async function displayName(db: Knex, tenantId: string, userId?: string): Promise<string> {
  if (!userId) return '';
  const user = await tenantDb(db, tenantId).table('users').where({ user_id: userId }).first('first_name', 'last_name');
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
}

