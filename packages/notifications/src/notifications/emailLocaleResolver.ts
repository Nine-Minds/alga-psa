/**
 * Email Locale Resolver
 *
 * Resolves the appropriate locale for email notifications sent to users.
 */

import { getConnection, tenantDb } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';
import { SupportedLocale, normalizeLocale, LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';

export interface EmailRecipient {
  email: string;
  userId?: string;
  userType?: 'client' | 'internal';
  clientId?: string;
}

function tenantScopedTable(knex: Knex, table: string, tenantId: string) {
  return tenantDb(knex, tenantId).table(table);
}

async function getUserClientId(userId: string, tenantId: string): Promise<string | null> {
  try {
    const knex = await getConnection(tenantId);

    const user = await tenantScopedTable(knex, 'users', tenantId)
      .where({
        user_id: userId,
      })
      .first();

    if (!user?.contact_id) return null;

    const contact = await tenantScopedTable(knex, 'contacts', tenantId)
      .where({
        contact_name_id: user.contact_id,
      })
      .first();

    return contact?.client_id || null;
  } catch (error) {
    logger.error('[EmailLocaleResolver] Error getting user client ID:', { error, userId, tenantId });
    return null;
  }
}

/** `existingKnex`: for a caller inside a transaction, as in `getTenantDefaultLocale`. */
export async function resolveEmailLocale(
  tenantId: string,
  recipient: EmailRecipient,
  existingKnex?: Knex | Knex.Transaction
): Promise<SupportedLocale> {
  const knex = existingKnex ?? await getConnection(tenantId);

  try {
    let userType = recipient.userType;
    let clientId = recipient.clientId;

    if (recipient.userId && !userType) {
      const user = await tenantScopedTable(knex, 'users', tenantId)
        .where({
          user_id: recipient.userId,
        })
        .first();

      // 'service' (non-interactive) resolves with the MSP locale defaults, never the client path.
      userType = isClientUserType(user?.user_type) ? 'client' : 'internal';
    }

    if (recipient.userId) {
      const userPref = await tenantScopedTable(knex, 'user_preferences', tenantId)
        .where({
          user_id: recipient.userId,
          setting_name: 'locale',
        })
        .first();

      if (userPref?.setting_value) {
        const locale = typeof userPref.setting_value === 'string'
          ? userPref.setting_value.replace(/"/g, '')
          : userPref.setting_value;

        const userLocale = normalizeLocale(locale);
        if (userLocale) {
          logger.debug('[EmailLocaleResolver] Using user preference:', { locale: userLocale, userId: recipient.userId });
          return userLocale;
        }
      }

      if (!clientId && userType === 'client') {
        const resolvedClientId = await getUserClientId(recipient.userId, tenantId);
        clientId = resolvedClientId ?? undefined;
      }
    }

    // Client-specific default (client-portal users / portal invitations only)
    if ((userType === 'client' || clientId) && clientId) {
      const client = await tenantScopedTable(knex, 'clients', tenantId)
        .where({ client_id: clientId })
        .first();

      const clientLocale = normalizeLocale(client?.properties?.defaultLocale);
      if (clientLocale) {
        logger.debug('[EmailLocaleResolver] Using client preference:', { locale: clientLocale, clientId });
        return clientLocale;
      }
    }

    // Client-portal default (client-portal users only)
    if (userType === 'client' || clientId) {
      const tenantSettings = await tenantScopedTable(knex, 'tenant_settings', tenantId)
        .first();

      const clientPortalLocale = normalizeLocale(tenantSettings?.settings?.clientPortal?.defaultLocale);
      if (clientPortalLocale) {
        logger.debug('[EmailLocaleResolver] Using client-portal default:', { locale: clientPortalLocale });
        return clientPortalLocale;
      }
    }

    // Organization default (applies to everyone; legacy MSP fallback inside)
    const defaultLocale = await getTenantDefaultLocale(tenantId, userType || 'client', existingKnex);
    logger.debug('[EmailLocaleResolver] Using org/system default:', { locale: defaultLocale, userType: userType || 'client' });
    return defaultLocale;

  } catch (error) {
    logger.error('[EmailLocaleResolver] Error resolving email locale:', { error, tenantId, recipient });
    return LOCALE_CONFIG.defaultLocale as SupportedLocale;
  }
}

/**
 * `knex` is optional: callers already inside a transaction pass it so the read uses that connection
 * instead of taking a second one from the pool.
 */
export async function getTenantDefaultLocale(
  tenantId: string,
  userType?: 'client' | 'internal',
  existingKnex?: Knex | Knex.Transaction
): Promise<SupportedLocale> {
  try {
    const knex = existingKnex ?? await getConnection(tenantId);
    const tenantSettings = await tenantScopedTable(knex, 'tenant_settings', tenantId)
      .first();

    const tenantDefaultLocale = normalizeLocale(tenantSettings?.settings?.defaultLocale);
    if (tenantDefaultLocale) {
      return tenantDefaultLocale;
    }

    // Legacy MSP-only default (retired split UI)
    if (userType === 'internal') {
      const legacyMspLocale = normalizeLocale(tenantSettings?.settings?.mspPortal?.defaultLocale);
      if (legacyMspLocale) {
        return legacyMspLocale;
      }
    }
  } catch (error) {
    logger.error('[EmailLocaleResolver] Error getting tenant default locale:', { error, tenantId });
  }

  return LOCALE_CONFIG.defaultLocale as SupportedLocale;
}

/**
 * Batch form of `resolveEmailLocale` for internal users: the user's own locale preference,
 * else the organization default. One preference read and one settings read for the whole set.
 */
export async function resolveInternalUserEmailLocales(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  userIds: readonly string[],
): Promise<Map<string, SupportedLocale>> {
  const locales = new Map<string, SupportedLocale>();
  if (userIds.length === 0) return locales;
  const preferences: Array<{ user_id: string; setting_value: unknown }> = await tenantDb(knex, tenantId)
    .table('user_preferences')
    .whereIn('user_id', [...userIds])
    .where({ setting_name: 'locale' })
    .select('user_id', 'setting_value');
  for (const preference of preferences) {
    const value = typeof preference.setting_value === 'string'
      ? preference.setting_value.replace(/"/g, '')
      : preference.setting_value;
    const locale = normalizeLocale(value as string);
    if (locale) locales.set(preference.user_id, locale);
  }
  if (locales.size < userIds.length) {
    const defaultLocale = await getTenantDefaultLocale(tenantId, 'internal', knex);
    for (const userId of userIds) if (!locales.has(userId)) locales.set(userId, defaultLocale);
  }
  return locales;
}

export async function resolveEmailLocalesForRecipients(
  tenantId: string,
  recipients: EmailRecipient[]
): Promise<Map<string, SupportedLocale>> {
  const localeMap = new Map<string, SupportedLocale>();

  for (const recipient of recipients) {
    const locale = await resolveEmailLocale(tenantId, recipient);
    localeMap.set(recipient.email, locale);
  }

  return localeMap;
}

export async function getUserInfoForEmail(
  tenantId: string,
  email: string
): Promise<EmailRecipient | null> {
  try {
    const knex = await getConnection(tenantId);

    const user = await tenantScopedTable(knex, 'users', tenantId)
      .where({
        email
      })
      .first();

    if (!user) {
      return { email };
    }

    let clientId: string | null = null;
    if (user.user_type === 'client' && user.contact_id) {
      const contact = await tenantScopedTable(knex, 'contacts', tenantId)
        .where({
          contact_name_id: user.contact_id
        })
        .first();

      clientId = contact?.client_id || null;
    }

    return {
      email,
      userId: user.user_id,
      userType: isClientUserType(user.user_type) ? 'client' : 'internal', // 'service' uses MSP locale defaults
      clientId: clientId || undefined
    };
  } catch (error) {
    logger.error('[EmailLocaleResolver] Error getting user info for email:', { error, tenantId, email });
    return { email };
  }
}
