import { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { resolveMspAdminRoleId, tenantDb } from '@alga-psa/db';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import {
  accountingProviderLabel,
  buildAccountingExceptionsActivitiesHref,
} from '@shared/workflow/persistence/accountingExceptionScope';
import { buildAccountingSettingsHref } from './syncExceptionService';

/**
 * Targeted notifications for accounting sync events: connection failures,
 * refresh-token expiry countdown, and per-cycle exception summaries.
 * Recipients are the tenant's internal MSP admins (the population that holds
 * billing_settings update).
 *
 * Threshold notices are remembered in tenant_settings.settings.accountingSync
 * (tokenNotices per realm) so each 14/7/2-day threshold fires once.
 */

export const TOKEN_EXPIRY_THRESHOLD_DAYS = [14, 7, 2] as const;

export interface SyncNotificationContext {
  adapterType?: string | null;
  organisationName?: string | null;
}

export interface SyncNotificationService {
  notifyConnectionExpired(realm: string, detail: string, context?: SyncNotificationContext): Promise<void>;
  notifyTokenExpiring(
    realm: string,
    daysLeft: number,
    thresholdDays: number,
    context?: SyncNotificationContext
  ): Promise<void>;
  notifyNewExceptions(realm: string, count: number, context?: SyncNotificationContext): Promise<void>;
}

export async function findAdminUserIds(knex: Knex, tenantId: string): Promise<string[]> {
  const adminRoleId = await resolveMspAdminRoleId(knex, tenantId);
  if (!adminRoleId) {
    return [];
  }

  const db = tenantDb(knex, tenantId);
  const query = db.table('users')
    .where('users.user_type', 'internal')
    .where('user_roles.role_id', adminRoleId)
    .whereNot('users.is_inactive', true)
    .distinct('users.user_id');
  db.tenantJoin(query, 'user_roles', 'user_roles.user_id', 'users.user_id');
  const rows = (await query) as unknown as Array<{ user_id: string }>;

  return rows.map((row) => row.user_id);
}

export class DefaultSyncNotificationService implements SyncNotificationService {
  constructor(
    private readonly knex: Knex,
    private readonly tenantId: string
  ) {}

  private async broadcast(params: {
    templateName: string;
    data: Record<string, unknown>;
    fallbackTitle: string;
    fallbackMessage: string;
    type: 'info' | 'warning' | 'error';
    link: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    let userIds: string[] = [];
    try {
      userIds = await findAdminUserIds(this.knex, this.tenantId);
    } catch (error) {
      logger.warn('[accountingSync] Failed to enumerate admin recipients for notification', {
        tenantId: this.tenantId,
        error: error instanceof Error ? error.message : error
      });
      return;
    }

    for (const userId of userIds) {
      try {
        await createNotificationFromTemplateInternal(this.knex, {
          tenant: this.tenantId,
          user_id: userId,
          template_name: params.templateName,
          data: params.data,
          type: params.type,
          link: params.link,
          metadata: params.metadata
        } as any);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Fallback for environments where the new template migration has not yet run.
        if (/Template 'accounting-sync-[^']+' not found/.test(message)) {
          try {
            await createNotificationFromTemplateInternal(this.knex, {
              tenant: this.tenantId,
              user_id: userId,
              template_name: 'system-announcement',
              data: { announcementTitle: `${params.fallbackTitle} — ${params.fallbackMessage}` },
              type: params.type,
              link: params.link,
              metadata: params.metadata
            } as any);
            continue;
          } catch (fallbackError) {
            logger.warn('[accountingSync] Failed to deliver fallback sync notification', {
              tenantId: this.tenantId,
              userId,
              error: fallbackError instanceof Error ? fallbackError.message : fallbackError
            });
            continue;
          }
        }
        // Notification delivery is best-effort; the exception task is the durable record.
        logger.warn('[accountingSync] Failed to deliver sync notification', {
          tenantId: this.tenantId,
          userId,
          error: message
        });
      }
    }
  }

  async notifyConnectionExpired(
    realm: string,
    detail: string,
    context?: SyncNotificationContext
  ): Promise<void> {
    const providerName = accountingProviderLabel(context?.adapterType);
    const organisation = context?.organisationName?.trim() || realm;
    const link = buildAccountingSettingsHref(context?.adapterType);
    await this.broadcast({
      templateName: 'accounting-sync-connection-expired',
      data: { providerName, organisation, detail },
      fallbackTitle: `${providerName} connection needs attention`,
      fallbackMessage: `The ${providerName} connection for ${organisation} failed authentication and sync is paused: ${detail}. Reconnect from Settings → Integrations → Accounting.`,
      type: 'error',
      link,
      metadata: {
        adapterType: context?.adapterType ?? null,
        providerName,
        realm,
        organisationName: organisation,
        detail,
        link
      }
    });
  }

  async notifyTokenExpiring(
    realm: string,
    daysLeft: number,
    thresholdDays: number,
    context?: SyncNotificationContext
  ): Promise<void> {
    const providerName = accountingProviderLabel(context?.adapterType);
    const organisation = context?.organisationName?.trim() || realm;
    const link = buildAccountingSettingsHref(context?.adapterType);
    await this.broadcast({
      templateName: 'accounting-sync-token-expiring',
      data: {
        providerName,
        organisation,
        daysLeft: String(daysLeft),
        thresholdDays: String(thresholdDays),
      },
      fallbackTitle: `${providerName} connection expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
      fallbackMessage: `The ${providerName} connection for ${organisation} will stop working in about ${daysLeft} day${daysLeft === 1 ? '' : 's'} unless someone reconnects (threshold: ${thresholdDays}d). Reconnect from Settings → Integrations → Accounting.`,
      type: 'warning',
      link,
      metadata: {
        adapterType: context?.adapterType ?? null,
        providerName,
        realm,
        organisationName: organisation,
        daysLeft,
        thresholdDays,
        link
      }
    });
  }

  async notifyNewExceptions(
    realm: string,
    count: number,
    context?: SyncNotificationContext
  ): Promise<void> {
    const providerName = accountingProviderLabel(context?.adapterType);
    const organisation = context?.organisationName?.trim() || realm;
    const link = buildAccountingExceptionsActivitiesHref({
      adapterType: context?.adapterType ?? 'quickbooks_online',
      targetRealm: realm,
    });
    await this.broadcast({
      templateName: 'accounting-sync-new-exceptions',
      data: {
        providerName,
        organisation,
        count: String(count),
      },
      fallbackTitle: `${count} new ${providerName} sync exception${count === 1 ? '' : 's'}`,
      fallbackMessage: `The latest ${providerName} sync cycle for ${organisation} filed ${count} new exception${count === 1 ? '' : 's'} in User Activities.`,
      type: 'warning',
      link,
      metadata: {
        adapterType: context?.adapterType ?? null,
        providerName,
        realm,
        organisationName: organisation,
        count,
        link
      }
    });
  }
}

/**
 * Remember which token-expiry threshold has been announced for a realm.
 * Returns the threshold to announce now, or null.
 */
export async function resolveTokenThresholdToAnnounce(
  knex: Knex,
  tenantId: string,
  realm: string,
  refreshTokenExpiresAt: string | null | undefined,
  now: Date
): Promise<number | null> {
  if (!refreshTokenExpiresAt) {
    return null;
  }

  const msLeft = new Date(refreshTokenExpiresAt).getTime() - now.getTime();
  if (!Number.isFinite(msLeft) || msLeft <= 0) {
    return null; // Expired tokens surface through the auth-failure path instead.
  }

  const daysLeft = msLeft / (24 * 60 * 60 * 1000);
  // Pick the NARROWEST crossed band (e.g. 6 days left → the 7-day notice, not
  // the 14-day one) so each escalation step fires as expiry approaches.
  const threshold = [...TOKEN_EXPIRY_THRESHOLD_DAYS]
    .sort((a, b) => a - b)
    .find((days) => daysLeft <= days);
  if (!threshold) {
    return null;
  }

  const db = tenantDb(knex, tenantId);
  const row = await db.table('tenant_settings').select('settings').first();
  const settings = row?.settings ?? {};
  const accountingSync = settings.accountingSync ?? {};
  const tokenNotices: Record<string, number> = accountingSync.tokenNotices ?? {};

  if (tokenNotices[realm] !== undefined && tokenNotices[realm] <= threshold) {
    return null; // Already announced this threshold (or a closer one).
  }

  const nextSettings = {
    ...settings,
    accountingSync: {
      ...accountingSync,
      tokenNotices: { ...tokenNotices, [realm]: threshold }
    }
  };

  if (row) {
    await db.table('tenant_settings').update({ settings: nextSettings });
  } else {
    await db.table('tenant_settings').insert({ tenant: tenantId, settings: nextSettings });
  }

  return threshold;
}
