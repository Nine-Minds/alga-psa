'use server';

import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import {
  generateGoogleCalendarAuthUrl,
  generateMicrosoftCalendarAuthUrl,
  generateCalendarNonce,
  encodeCalendarState,
} from '../../utils/calendar/oauthHelpers';
import { resolveCalendarRedirectUri } from '../../utils/calendar/redirectUri';
import { storeCalendarOAuthState } from '../../utils/calendar/oauthStateStore';
import { resolveMicrosoftConsumerProfileConfig } from '../../microsoftConsumerProfileResolution';
import type { CalendarProviderConfig, CalendarSyncStatus, CalendarConflictResolution } from '@alga-psa/types';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import { GoogleCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter';
import { MicrosoftCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter';
import { CalendarSyncService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService';
import { CalendarWebhookMaintenanceService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarWebhookMaintenanceService';
import {
  getMicrosoftCalendarCategoryConsentWarning,
  isMicrosoftCalendarRefreshMessage,
  MicrosoftCalendarRefreshError,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { MICROSOFT_MULTI_TENANT_AUTHORITY, microsoftIssuerKindFromSource, resolveMicrosoftOAuthAuthority } from '@alga-psa/shared/services/email/microsoftAuthority';

type CalendarActionContext = {
  tenant: string;
};

type CalendarOAuthParams = {
  provider: 'google' | 'microsoft';
  calendarProviderId?: string;
  redirectUri?: string;
  isPopup?: boolean;
};

type CalendarProviderCreateParams = {
  providerType: 'google' | 'microsoft';
  providerName: string;
  calendarId: string;
  syncDirection: 'bidirectional' | 'to_external' | 'from_external';
  vendorConfig: any;
};

type CalendarProviderUpdateParams = {
  providerName?: string;
  calendarId?: string;
  syncDirection?: 'bidirectional' | 'to_external' | 'from_external';
  isActive?: boolean;
  vendorConfig?: any;
};

type AuthenticatedUser = {
  user_id: string;
  user_type?: string;
};

function isClientPortalUser(user: AuthenticatedUser): boolean {
  return user?.user_type === 'client';
}

function calendarActionErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const lowerMessage = message.toLowerCase();

  if (!message) {
    return fallback;
  }

  // Mapped Microsoft OAuth rejections are already user-facing `<code>: <message>`.
  if (
    error instanceof MicrosoftCalendarRefreshError ||
    isMicrosoftCalendarRefreshMessage(message)
  ) {
    return message;
  }

  if (
    lowerMessage.includes('forbidden') ||
    lowerMessage.includes('permission') ||
    lowerMessage.includes('not owned')
  ) {
    return 'Permission denied: calendar provider not found or not owned by user.';
  }

  if (
    lowerMessage.includes('oauth tokens not found') ||
    lowerMessage.includes('no refresh token') ||
    lowerMessage.includes('credentials not configured') ||
    lowerMessage.includes('invalid_grant') ||
    lowerMessage.includes('unauthorized') ||
    lowerMessage.includes('401')
  ) {
    return 'Calendar authentication failed. Reconnect the calendar provider and try again.';
  }

  if (
    lowerMessage.includes('webhook') ||
    lowerMessage.includes('subscription') ||
    lowerMessage.includes('notification url')
  ) {
    return 'Calendar webhook setup failed. Check the calendar permissions and webhook URL, then try again.';
  }

  if (lowerMessage.includes('provider not found')) {
    return 'Calendar provider not found.';
  }

  return fallback;
}

async function getOwnedCalendarProviderOrNull(params: {
  tenant: string;
  userId: string;
  calendarProviderId: string;
  includeSecrets?: boolean;
}): Promise<CalendarProviderConfig | null> {
  const { tenant, userId, calendarProviderId, includeSecrets } = params;
  const providerService = new CalendarProviderService();
  const provider = await providerService.getProvider(calendarProviderId, tenant, {
    includeSecrets: includeSecrets ?? false,
  });
  if (!provider) return null;
  if (provider.user_id !== userId) return null;
  return provider;
}

export async function initiateCalendarOAuthImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  params: CalendarOAuthParams
): Promise<{ success: true; authUrl: string; state: string } | { success: false; error: string }> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    if (!params.calendarProviderId) {
      return { success: false, error: 'A calendar provider is required to start authorization' };
    }
    const owned = await getOwnedCalendarProviderOrNull({
      tenant,
      userId: user.user_id,
      calendarProviderId: params.calendarProviderId,
      includeSecrets: true,
    });
    if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };

    const { provider, calendarProviderId, redirectUri: requestedRedirectUri, isPopup } = params;
    const secretProvider = await getSecretProviderInstance();

    let existingRedirectUri: string | undefined;
    let existingProviderConfig: CalendarProviderConfig['provider_config'] | undefined;
    if (calendarProviderId) {
      const owned = await getOwnedCalendarProviderOrNull({
        tenant,
        userId: user.user_id,
        calendarProviderId,
        includeSecrets: true,
      });
      if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };
      existingRedirectUri = owned.provider_config?.redirectUri;
      existingProviderConfig = owned.provider_config;
    }

    let clientId: string | null = null;
    let msTenantAuthority: string = MICROSOFT_MULTI_TENANT_AUTHORITY;

    if (provider === 'google') {
      clientId =
        (await secretProvider.getTenantSecret(tenant, 'google_calendar_client_id')) ||
        (await secretProvider.getTenantSecret(tenant, 'google_client_id')) ||
        null;
    } else {
      const microsoftProfile = await resolveMicrosoftConsumerProfileConfig(tenant, 'calendar');
      if (microsoftProfile.status !== 'ready') {
        return {
          success: false,
          error: microsoftProfile.message || 'Microsoft Calendar binding is not configured',
        };
      }
      clientId = microsoftProfile.clientId || null;
      msTenantAuthority = resolveMicrosoftOAuthAuthority({
        issuerKind: microsoftIssuerKindFromSource(microsoftProfile.credentialSource),
        profileTenantId: microsoftProfile.microsoftTenantId,
      });
    }

    if (!clientId) {
      return { success: false, error: `${provider} OAuth client ID not configured` };
    }

    const redirectUri = await resolveCalendarRedirectUri({
      tenant,
      provider,
      secretProvider,
      requestedRedirectUri,
      existingRedirectUri,
    });

    const state = {
      tenant,
      userId: user.user_id,
      provider,
      calendarProviderId,
      nonce: generateCalendarNonce(),
      redirectUri,
      timestamp: Date.now(),
      hosted: false,
      isPopup,
    };
    const encodedState = encodeCalendarState(state);

    const authUrl =
      provider === 'microsoft'
        ? await generateMicrosoftCalendarAuthUrl({
            clientId,
            redirectUri: state.redirectUri,
            state: encodedState,
            tenantId: msTenantAuthority,
          })
        : await generateGoogleCalendarAuthUrl({
            clientId,
            redirectUri: state.redirectUri,
            state: encodedState,
          });

    await storeCalendarOAuthState(state.nonce, state, 10 * 60);

    return {
      success: true,
      authUrl,
      state: encodedState,
    };
  } catch (err: any) {
    return { success: false, error: calendarActionErrorMessage(err, 'Failed to initiate calendar OAuth.') };
  }
}

export async function getCalendarProvidersImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext
): Promise<{
  success: boolean;
  providers?: CalendarProviderConfig[];
  error?: string;
}> {
  try {
    const providerService = new CalendarProviderService();
    const providers = await providerService.getProviders({
      tenant,
      userId: user.user_id,
    });

    return { success: true, providers };
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to fetch calendar providers.') };
  }
}

export async function createCalendarProviderImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  params: CalendarProviderCreateParams
): Promise<{
  success: boolean;
  provider?: CalendarProviderConfig;
  error?: string;
}> {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
  }

  try {
    const providerService = new CalendarProviderService();

    const existingProviders = await providerService.getProviders({
      tenant,
      userId: user.user_id,
      providerType: params.providerType,
      calendarId: params.calendarId,
    });

    if (existingProviders.length > 0) {
      const existing = existingProviders[0];
      const needsUpdate =
        existing.name !== params.providerName ||
        existing.sync_direction !== params.syncDirection ||
        !existing.active;

      if (needsUpdate) {
        await providerService.updateProvider(existing.id, tenant, {
          providerName: params.providerName,
          calendarId: params.calendarId,
          syncDirection: params.syncDirection,
          isActive: true,
        });
        const updated = await providerService.getProvider(existing.id, tenant, { includeSecrets: false });
        return { success: true, provider: updated ?? existing };
      }

      return { success: true, provider: existing };
    }

    const provider = await providerService.createProvider({
      tenant,
      userId: user.user_id,
      providerType: params.providerType,
      providerName: params.providerName,
      calendarId: params.calendarId,
      isActive: true,
      syncDirection: params.syncDirection,
      vendorConfig: params.vendorConfig,
    });

    return { success: true, provider };
  } catch (error: any) {
    if (
      typeof error?.message === 'string' &&
      (error.message.includes('calendar_providers_tenant_calendar_id_provider_type_unique') ||
        error.message.includes('calendar_providers_tenant_user_provider_unique'))
    ) {
      try {
        const providerService = new CalendarProviderService();
        const existingProviders = await providerService.getProviders({
          tenant,
          userId: user.user_id,
          providerType: params.providerType,
        });
        const existing = existingProviders[0];
        if (existing) {
          return { success: true, provider: existing };
        }
      } catch {
        // fall through
      }
    }
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to create calendar provider.') };
  }
}

export async function updateCalendarProviderImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  calendarProviderId: string,
  params: CalendarProviderUpdateParams
): Promise<{
  success: boolean;
  provider?: CalendarProviderConfig;
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const owned = await getOwnedCalendarProviderOrNull({ tenant, userId: user.user_id, calendarProviderId });
    if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };

    const providerService = new CalendarProviderService();
    const provider = await providerService.updateProvider(calendarProviderId, tenant, params);

    return { success: true, provider };
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to update calendar provider.') };
  }
}

export async function deleteCalendarProviderImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  calendarProviderId: string
): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const owned = await getOwnedCalendarProviderOrNull({ tenant, userId: user.user_id, calendarProviderId });
    if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };

    const providerService = new CalendarProviderService();
    await providerService.deleteProvider(calendarProviderId, tenant);

    return { success: true };
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to delete calendar provider.') };
  }
}

export async function syncScheduleEntryToCalendarImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  entryId: string,
  calendarProviderId: string
): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const owned = await getOwnedCalendarProviderOrNull({ tenant, userId: user.user_id, calendarProviderId });
    if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };

    const syncService = new CalendarSyncService();
    return await syncService.syncScheduleEntryToExternal(entryId, calendarProviderId);
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to sync schedule entry.') };
  }
}

export async function syncExternalEventToScheduleImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  externalEventId: string,
  calendarProviderId: string
): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const owned = await getOwnedCalendarProviderOrNull({ tenant, userId: user.user_id, calendarProviderId });
    if (!owned) return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };

    const syncService = new CalendarSyncService();
    return await syncService.syncExternalEventToSchedule(externalEventId, calendarProviderId);
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to sync external event.') };
  }
}

export async function resolveCalendarConflictImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  resolution: CalendarConflictResolution
): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const { knex } = await createTenantKnex();
    const mapping = await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const query = db.table<any>('calendar_event_mappings as cem');
      db.tenantJoin(query, 'calendar_providers as cp', 'cp.id', 'cem.calendar_provider_id');
      return query
        .where('cem.id', resolution.mappingId)
        .andWhere('cp.user_id', user.user_id)
        .first(['cem.id']);
    });
    if (!mapping) return { success: false, error: 'Forbidden: mapping not found or not owned by user' };

    const syncService = new CalendarSyncService();
    return await syncService.resolveConflict(
      resolution.mappingId,
      resolution.resolution,
      resolution.mergeData
    );
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to resolve calendar conflict.') };
  }
}

export async function getScheduleEntrySyncStatusImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  entryId: string
): Promise<{
  success: boolean;
  status?: CalendarSyncStatus[];
  error?: string;
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const { knex } = await createTenantKnex();
    const mappings = await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const query = db.table<any>('calendar_event_mappings as cem');
      db.tenantJoin(query, 'calendar_providers as cp', 'cp.id', 'cem.calendar_provider_id');
      return query
        .where('cem.schedule_entry_id', entryId)
        .andWhere('cp.user_id', user.user_id)
        .select('cem.*');
    });

    const providerService = new CalendarProviderService();
    const statuses: CalendarSyncStatus[] = [];

    for (const mapping of mappings) {
      const provider = await providerService.getProvider(mapping.calendar_provider_id, tenant, {
        includeSecrets: false,
      });
      if (provider) {
        statuses.push({
          providerId: provider.id,
          providerName: provider.name,
          providerType: provider.provider_type,
          isActive: provider.active,
          lastSyncAt: mapping.last_synced_at,
          syncDirection: provider.sync_direction,
          errorMessage: mapping.sync_error_message,
          entrySyncStatus: {
            entryId: mapping.schedule_entry_id,
            syncStatus: mapping.sync_status,
            externalEventId: mapping.external_event_id,
          },
        });
      }
    }

    return { success: true, status: statuses };
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to get calendar sync status.') };
  }
}

export async function syncCalendarProviderImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  calendarProviderId: string
): Promise<{
  success: boolean;
  started?: boolean;
  error?: string;
  errorCode?: 'not_authorized';
}> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const providerService = new CalendarProviderService();
    const provider = await providerService.getProvider(calendarProviderId, tenant);

    if (!provider) {
      return { success: false, error: 'Calendar provider not found' };
    }

    if (provider.user_id !== user.user_id) {
      return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };
    }

    // Refuse to sync a provider whose OAuth flow was never completed. Without
    // this, the background sync stamps a raw adapter error onto the provider
    // (or, over an empty window, vacuously flips it to "connected").
    // errorCode lets the client render a localized message.
    if (!provider.provider_config?.accessToken || !provider.provider_config?.refreshToken) {
      return {
        success: false,
        errorCode: 'not_authorized',
        error: 'This calendar provider has not completed OAuth authorization yet. Open its settings and click Authorize, then sync again.',
      };
    }

    const tenantId = tenant;

    setImmediate(async () => {
      console.log(`[calendarActions] Starting background sync for provider ${calendarProviderId}`);
      const startTime = Date.now();

      try {
        const syncService = new CalendarSyncService();
        const failures: string[] = [];
        let refreshFailure: string | undefined;
        const recordFailure = (context: string, message = 'unknown error') => {
          if (provider.provider_type === 'microsoft' && isMicrosoftCalendarRefreshMessage(message)) {
            refreshFailure ??= message;
          }
          failures.push(`${context}: ${message}`);
        };
        let pushed = 0;
        let pulled = 0;

        const allowPush =
          provider.sync_direction === 'bidirectional' || provider.sync_direction === 'to_external';
        const allowPull =
          provider.sync_direction === 'bidirectional' || provider.sync_direction === 'from_external';

        await runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex(tenantId);

          // Validate credentials before doing any work: a sync that finds
          // nothing to push or pull must not promote a provider to
          // "connected" without ever having talked to the provider API.
          const credentialCheckAdapter =
            provider.provider_type === 'google'
              ? new GoogleCalendarAdapter(provider)
              : new MicrosoftCalendarAdapter(provider);
          await credentialCheckAdapter.connect();

          const now = new Date();
          const windowStart = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
          const windowEnd = new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000);

          const mappings = await withTransaction(knex, async (trx) => {
            const db = tenantDb(trx, tenantId);
            const query = db.table<any>('calendar_event_mappings as cem');
            db.tenantJoin(query, 'schedule_entries as se', 'se.entry_id', 'cem.schedule_entry_id');
            return query
              .where('cem.calendar_provider_id', calendarProviderId)
              .andWhere(function (this: any) {
                this.where('se.scheduled_start', '<=', windowEnd).andWhere('se.scheduled_end', '>=', windowStart);
              })
              .select(
                'cem.schedule_entry_id',
                'cem.external_event_id',
                'cem.alga_last_modified',
                'se.updated_at as schedule_entry_updated_at'
              );
          });

          for (const mapping of mappings) {
            // Reconcile the provider's current version before writing to an
            // existing copy. A forced pull bypasses CalendarSyncService's
            // simultaneous-edit conflict policy, so manual sync must use the
            // same policy as ordinary inbound sync.
            let pullResult: Awaited<ReturnType<CalendarSyncService['syncExternalEventToSchedule']>> | undefined;
            if (allowPull) {
              pullResult = await syncService.syncExternalEventToSchedule(
                mapping.external_event_id,
                calendarProviderId,
                false
              );
              if (pullResult.success) {
                pulled += 1;
              } else {
                recordFailure(`Pull ${mapping.external_event_id}`, pullResult.error);
                // No write is safe when reconciliation failed: the provider
                // version may contain edits that were not read successfully.
                // Conflicts remain available to the existing resolution flow.
                continue;
              }
            }

            if (allowPush) {
              const entryModifiedAt = mapping.schedule_entry_updated_at
                ? new Date(mapping.schedule_entry_updated_at).getTime()
                : NaN;
              const lastPushedAt = mapping.alga_last_modified
                ? new Date(mapping.alga_last_modified).getTime()
                : NaN;
              const hasUnpushedAlgaEdit = Number.isFinite(entryModifiedAt) &&
                (!Number.isFinite(lastPushedAt) || entryModifiedAt > lastPushedAt);
              // Provider-only edits and metadata-only echoes are already
              // reconciled by the pull. CalendarSyncService itself re-pushes
              // a provider edit rejected by access, so this layer only writes
              // pending Alga edits (or retains outbound-only behavior).
              if (!allowPull || hasUnpushedAlgaEdit) {
                const result = await syncService.syncScheduleEntryToExternal(
                  mapping.schedule_entry_id,
                  calendarProviderId,
                  true
                );
                if (result.success) {
                  pushed += 1;
                } else {
                  recordFailure(`Push ${mapping.schedule_entry_id}`, result.error);
                }
              }
            }
          }

          if (allowPush) {
            const recentEntries = await withTransaction(knex, async (trx) => {
              const db = tenantDb(trx, tenantId);
              const query = db.table<any>('schedule_entries')
                .where('schedule_entries.scheduled_start', '<=', windowEnd)
                .andWhere('schedule_entries.scheduled_end', '>=', windowStart);
              db.tenantJoin(query, 'calendar_event_mappings as cem', 'cem.schedule_entry_id', 'schedule_entries.entry_id', {
                type: 'left',
                on(join: any) {
                  join.andOn('cem.calendar_provider_id', '=', trx.raw('?', [calendarProviderId]));
                },
              });
              return query
                .whereNull('cem.id')
                .limit(100)
                .select('schedule_entries.entry_id as entry_id');
            });

            for (const entry of recentEntries) {
              const result = await syncService.syncScheduleEntryToExternal(entry.entry_id, calendarProviderId, true);
              if (result.success) {
                pushed += 1;
              } else {
                recordFailure(`Push ${entry.entry_id}`, result.error);
              }
            }
          }

          if (allowPull) {
            const hasProviderSecrets = provider.provider_config && provider.provider_config.clientId;
            if (hasProviderSecrets) {
              try {
                const adapter =
                  provider.provider_type === 'google'
                    ? new GoogleCalendarAdapter(provider)
                    : new MicrosoftCalendarAdapter(provider);

                await adapter.connect();
                // Keep the routing identity stable while notifications are in
                // flight. Replacing a live Microsoft subscription makes its
                // queued notifications unresolvable by the webhook processor.
                if (provider.provider_type === 'microsoft' && provider.provider_config?.webhookSubscriptionId) {
                  await adapter.renewWebhookSubscription();
                } else {
                  await adapter.registerWebhookSubscription();
                }
              } catch (subscriptionError: any) {
                recordFailure('Webhook registration failed',
                  calendarActionErrorMessage(subscriptionError, 'Calendar webhook setup failed.'));
              }
            }
          }
        });

        const duration = Date.now() - startTime;

        if (failures.length === 0) {
          // Individual event operations may have discovered or cleared the category warning.
          const latestProvider = provider.provider_type === 'microsoft'
            ? await providerService.getProvider(calendarProviderId, tenantId, { includeSecrets: false })
            : null;
          await providerService.updateProviderStatus(calendarProviderId, {
            status: 'connected',
            lastSyncAt: new Date().toISOString(),
            errorMessage: getMicrosoftCalendarCategoryConsentWarning(latestProvider?.error_message) ?? null,
          });
          console.log(
            `[calendarActions] Background sync completed successfully in ${duration}ms. Pushed=${pushed}, Pulled=${pulled}`
          );
        } else {
          const summary = `Manual sync completed with ${failures.length} issue(s). Pushed=${pushed}, Pulled=${pulled}.`;
          await providerService.updateProviderStatus(calendarProviderId, {
            status: 'error',
            errorMessage: refreshFailure ?? `${summary} Details: ${failures.join('; ').slice(0, 500)}`,
          });
          console.warn(`[calendarActions] Background sync completed with errors in ${duration}ms: ${summary}`);
        }
      } catch (error: any) {
        const message = calendarActionErrorMessage(error, 'Failed to sync calendar provider.');
        console.error('[calendarActions] Background sync failed:', error);
        try {
          await providerService.updateProviderStatus(calendarProviderId, {
            status: 'error',
            errorMessage: message,
          });
        } catch (statusError) {
          console.warn('[calendarActions] Failed to update provider status after sync error', statusError);
        }
      }
    });

    return { success: true, started: true };
  } catch (error: any) {
    return { success: false, error: calendarActionErrorMessage(error, 'Failed to start calendar sync.') };
  }
}

export async function retryMicrosoftCalendarSubscriptionRenewalImpl(
  user: AuthenticatedUser,
  { tenant }: CalendarActionContext,
  providerId: string
): Promise<{ success: boolean; message?: string; error?: string }> {
  try {
    if (isClientPortalUser(user)) {
      return { success: false, error: 'Forbidden: calendar integrations are not available in the client portal' };
    }

    const { knex } = await createTenantKnex();
    const provider = await tenantDb(knex, tenant).table('calendar_providers').where({ id: providerId }).first();

    if (!provider) {
      return { success: false, error: 'Provider not found or access denied' };
    }

    if (provider.user_id !== user.user_id) {
      return { success: false, error: 'Forbidden: calendar provider not found or not owned by user' };
    }

    if (provider.provider_type !== 'microsoft') {
      return { success: false, error: 'Provider is not a Microsoft calendar provider' };
    }

    const service = new CalendarWebhookMaintenanceService();
    const results = await service.renewMicrosoftWebhooks({
      tenantId: tenant,
      providerId,
      lookAheadMinutes: 0,
    });

    if (results.length === 0) {
      return { success: false, error: 'Provider not found or not eligible for renewal' };
    }

    const result = results[0];
    if (result.success) {
      return {
        success: true,
        message: `Subscription ${result.action} successfully${
          result.newExpiration ? ` (expires: ${new Date(result.newExpiration).toLocaleString()})` : ''
        }`,
      };
    }

    return { success: false, error: result.error || 'Renewal failed' };
  } catch (error: any) {
    console.error('[calendarActions] Manual renewal failed:', error);
    return { success: false, error: calendarActionErrorMessage(error, 'Calendar subscription renewal failed.') };
  }
}
