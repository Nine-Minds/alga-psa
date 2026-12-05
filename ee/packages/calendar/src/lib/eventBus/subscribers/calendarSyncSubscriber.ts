/**
 * Calendar Sync Event Subscriber
 * Handles schedule entry events and triggers calendar synchronization
 */

import { getEventBus } from '@alga-psa/event-bus';
import { 
  ScheduleEntryCreatedEvent, 
  ScheduleEntryUpdatedEvent, 
  ScheduleEntryDeletedEvent,
  CalendarConflictDetectedEvent,
  EventType 
} from '@alga-psa/event-schemas';
import { CalendarSyncService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import type { CalendarProviderConfig, IScheduleEntry } from '@alga-psa/types';
import { isValidEmail } from '@alga-psa/core';
import { registerScheduleWeekStartResolver } from '@alga-psa/shared/utils/scheduleWeekStart';

let syncService: CalendarSyncService;
let providerService: CalendarProviderService;

/**
 * Handle schedule entry created event
 */
async function handleScheduleEntryCreated(event: ScheduleEntryCreatedEvent): Promise<void> {
  const { entryId, tenantId, changes } = event.payload;

  if (!tenantId) {
    logger.warn('[CalendarSyncSubscriber] Received SCHEDULE_ENTRY_CREATED with missing tenantId', { entryId });
    return;
  }

  try {
    await runWithTenant(tenantId, async () => {
      logger.info('[CalendarSyncSubscriber] Handling SCHEDULE_ENTRY_CREATED event', {
        entryId,
        tenantId
      });

      // Get the entry's assigned user IDs from the event payload
      const assignedUserIds = changes?.assignedUserIds || [];
      if (assignedUserIds.length === 0) {
        logger.debug('[CalendarSyncSubscriber] Entry has no assigned users, skipping sync', { entryId });
        return;
      }

      if (!providerService) {
        providerService = new CalendarProviderService();
      }

      const providers = await providerService.getProviders({
        tenant: tenantId,
        isActive: true
      });

      if (!providers.length) {
        logger.debug('[CalendarSyncSubscriber] No active providers found for tenant', { tenantId });
        return;
      }

      if (!syncService) {
        syncService = new CalendarSyncService();
      }

      for (const provider of providers) {
        if (provider.tenant !== tenantId) {
          logger.warn('[CalendarSyncSubscriber] Skipping provider with mismatched tenant', {
            providerId: provider.id,
            providerTenant: provider.tenant,
            eventTenant: tenantId
          });
          continue;
        }

        // Only sync to providers that have a user_id (user-specific sync)
        // Skip legacy tenant-level providers without a user_id
        if (!provider.user_id) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - no user_id (legacy tenant-level provider)', {
            providerId: provider.id
          });
          continue;
        }

        // Only sync to providers where the provider's user is assigned to the entry
        if (!assignedUserIds.includes(provider.user_id)) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - user not assigned to entry', {
            providerId: provider.id,
            providerUserId: provider.user_id,
            entryAssignees: assignedUserIds
          });
          continue;
        }

        if (provider.sync_direction !== 'to_external' && provider.sync_direction !== 'bidirectional') {
          continue;
        }

        try {
          const result = await syncService.syncScheduleEntryToExternal(entryId, provider.id);

          if (result.success) {
            logger.info('[CalendarSyncSubscriber] Synced schedule entry to calendar provider', {
              entryId,
              calendarProviderId: provider.id,
              externalEventId: result.externalEventId
            });
          } else {
            logger.warn('[CalendarSyncSubscriber] Failed to sync schedule entry to calendar provider', {
              entryId,
              calendarProviderId: provider.id,
              error: result.error
            });
          }
        } catch (error: any) {
          logger.error('[CalendarSyncSubscriber] Error syncing schedule entry to calendar provider', {
            entryId,
            calendarProviderId: provider.id,
            error: error.message || error
          });
        }
      }
    });
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Error handling SCHEDULE_ENTRY_CREATED event', {
      entryId,
      tenantId,
      error: error.message || error
    });
    // Keep the stream delivery pending. Infrastructure failures such as an
    // exhausted database pool are transient, and acknowledging here loses the
    // only event that can create the external calendar mapping.
    throw error;
  }
}

/**
 * Handle schedule entry updated event
 */
async function handleScheduleEntryUpdated(event: ScheduleEntryUpdatedEvent): Promise<void> {
  const { entryId, tenantId, changes } = event.payload;

  if (!tenantId) {
    logger.warn('[CalendarSyncSubscriber] Received SCHEDULE_ENTRY_UPDATED with missing tenantId', { entryId });
    return;
  }

  try {
    await runWithTenant(tenantId, async () => {
      logger.info('[CalendarSyncSubscriber] Handling SCHEDULE_ENTRY_UPDATED event', {
        entryId,
        tenantId
      });

      // Get assigned user IDs from the updated entry (after state)
      const assignedUserIds = changes?.after?.assignedUserIds || [];

      if (!providerService) {
        providerService = new CalendarProviderService();
      }

      const providers = await providerService.getProviders({
        tenant: tenantId,
        isActive: true
      });

      if (!providers.length) {
        logger.debug('[CalendarSyncSubscriber] No active providers found for tenant', { tenantId });
        return;
      }

      if (!syncService) {
        syncService = new CalendarSyncService();
      }

      for (const provider of providers) {
        if (provider.tenant !== tenantId) {
          logger.warn('[CalendarSyncSubscriber] Skipping provider with mismatched tenant', {
            providerId: provider.id,
            providerTenant: provider.tenant,
            eventTenant: tenantId
          });
          continue;
        }

        // Only sync to providers that have a user_id (user-specific sync)
        // Skip legacy tenant-level providers without a user_id
        if (!provider.user_id) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - no user_id (legacy tenant-level provider)', {
            providerId: provider.id
          });
          continue;
        }

        // Only sync to providers where the provider's user is assigned to the entry
        // For updates, we also need to handle the case where user was unassigned (delete from their calendar)
        const userIsAssigned = assignedUserIds.includes(provider.user_id);
        const userWasAssigned = (changes?.before?.assignedUserIds || []).includes(provider.user_id);

        if (!userIsAssigned && !userWasAssigned) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - user not assigned to entry', {
            providerId: provider.id,
            providerUserId: provider.user_id,
            entryAssignees: assignedUserIds
          });
          continue;
        }

        if (provider.sync_direction !== 'to_external' && provider.sync_direction !== 'bidirectional') {
          continue;
        }

        // An edit made in this provider's calendar already holds the new version there.
        if (userIsAssigned && provider.id === changes?.sourceCalendarProviderId) {
          continue;
        }

        try {
          if (changes?.calendarArchived === true) {
            await syncService.removeProviderCopy(entryId, provider.id);
            continue;
          }

          // If user was assigned but no longer is, remove only that user's provider copy.
          // The Alga entry and other assignees' copies must survive an unassignment.
          // removeProviderCopy throws on non-"gone" provider errors; the Alga entry is already
          // correct, so log and continue with the remaining providers rather than failing the event.
          if (userWasAssigned && !userIsAssigned && provider.user_id) {
            try {
              await syncService.removeProviderCopy(entryId, provider.id);
              logger.info('[CalendarSyncSubscriber] Removed provider copy after user unassignment', {
                entryId,
                calendarProviderId: provider.id,
                userId: provider.user_id
              });
            } catch (removeError: any) {
              logger.error('[CalendarSyncSubscriber] Failed to remove provider copy after user unassignment', {
                entryId,
                calendarProviderId: provider.id,
                userId: provider.user_id,
                error: removeError.message || removeError
              });
            }
            continue;
          }

          const result = await syncService.syncScheduleEntryToExternal(entryId, provider.id);

          if (result.success) {
            logger.info('[CalendarSyncSubscriber] Synced schedule entry update to calendar provider', {
              entryId,
              calendarProviderId: provider.id
            });
          } else {
            logger.warn('[CalendarSyncSubscriber] Failed to sync schedule entry update to calendar provider', {
              entryId,
              calendarProviderId: provider.id,
              error: result.error
            });
          }
        } catch (error: any) {
          logger.error('[CalendarSyncSubscriber] Error syncing schedule entry update to calendar provider', {
            entryId,
            calendarProviderId: provider.id,
            error: error.message || error
          });
        }
      }
    });
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Error handling SCHEDULE_ENTRY_UPDATED event', {
      entryId,
      tenantId,
      error: error.message || error
    });
    throw error;
  }
}

/**
 * Handle schedule entry deleted event
 */
async function handleScheduleEntryDeleted(event: ScheduleEntryDeletedEvent): Promise<void> {
  const { entryId, tenantId, changes } = event.payload;

  if (!tenantId) {
    logger.warn('[CalendarSyncSubscriber] Received SCHEDULE_ENTRY_DELETED with missing tenantId', { entryId });
    return;
  }

  // LEVERAGE: pattern virtual-schedule-entry-id — older occurrence events carry the master UUID with an epoch suffix.
  const masterEntryId = entryId.split('_', 1)[0];
  try {
    await runWithTenant(tenantId, async () => {
      logger.info('[CalendarSyncSubscriber] Handling SCHEDULE_ENTRY_DELETED event', {
        entryId,
        tenantId
      });

      // Get assigned user IDs from the deleted entry (before state)
      const assignedUserIds = changes?.before?.assignedUserIds || [];

      if (!providerService) {
        providerService = new CalendarProviderService();
      }

      const providers = await providerService.getProviders({
        tenant: tenantId,
        isActive: true
      });

      if (!providers.length) {
        logger.debug('[CalendarSyncSubscriber] No active providers found for tenant', { tenantId });
        return;
      }

      if (!syncService) {
        syncService = new CalendarSyncService();
      }

      const { knex } = await createTenantKnex();
      const master = await tenantDb(knex, tenantId).table('schedule_entries')
        .where('entry_id', masterEntryId)
        .first('entry_id');

      for (const provider of providers) {
        if (provider.tenant !== tenantId) {
          logger.warn('[CalendarSyncSubscriber] Skipping provider with mismatched tenant', {
            providerId: provider.id,
            providerTenant: provider.tenant,
            eventTenant: tenantId
          });
          continue;
        }

        // Only sync to providers that have a user_id (user-specific sync)
        // Skip legacy tenant-level providers without a user_id
        if (!provider.user_id) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - no user_id (legacy tenant-level provider)', {
            providerId: provider.id
          });
          continue;
        }

        // Only delete from providers where the provider's user was assigned to the entry
        if (assignedUserIds.length > 0 && !assignedUserIds.includes(provider.user_id)) {
          logger.debug('[CalendarSyncSubscriber] Skipping provider - user was not assigned to entry', {
            providerId: provider.id,
            providerUserId: provider.user_id,
            entryAssignees: assignedUserIds
          });
          continue;
        }

        if (provider.sync_direction !== 'to_external' && provider.sync_direction !== 'bidirectional') {
          continue;
        }

        try {
          if (!master) {
            await syncService.removeProviderCopy(masterEntryId, provider.id);
            logger.info('[CalendarSyncSubscriber] Removed deleted schedule entry from calendar provider', {
              entryId: masterEntryId,
              calendarProviderId: provider.id
            });
            continue;
          }

          const result = await syncService.syncScheduleEntryToExternal(masterEntryId, provider.id);

          if (result.success) {
            logger.info('[CalendarSyncSubscriber] Reconciled schedule series after deletion', {
              entryId: masterEntryId,
              calendarProviderId: provider.id
            });
          } else {
            logger.warn('[CalendarSyncSubscriber] Failed to reconcile schedule series after deletion', {
              entryId: masterEntryId,
              calendarProviderId: provider.id,
              error: result.error
            });
          }
        } catch (error: any) {
          logger.error('[CalendarSyncSubscriber] Error syncing schedule entry deletion to calendar provider', {
            entryId: masterEntryId,
            calendarProviderId: provider.id,
            error: error.message || error
          });
        }
      }
    });
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Error handling SCHEDULE_ENTRY_DELETED event', {
      entryId,
      tenantId,
      error: error.message || error
    });
    throw error;
  }
}

/**
 * Handle calendar conflict detected event
 */
async function handleCalendarConflictDetected(event: CalendarConflictDetectedEvent): Promise<void> {
  const {
    mappingId,
    tenantId,
    scheduleEntryId,
    externalEventId,
    calendarProviderId,
    algaLastModified,
    externalLastModified
  } = event.payload;

  if (!tenantId) {
    logger.warn('[CalendarSyncSubscriber] Received CALENDAR_CONFLICT_DETECTED with missing tenantId', {
      mappingId,
      scheduleEntryId,
      externalEventId
    });
    return;
  }

  try {
    await runWithTenant(tenantId, async () => {
      logger.info('[CalendarSyncSubscriber] Handling CALENDAR_CONFLICT_DETECTED event', {
        mappingId,
        tenantId,
        scheduleEntryId,
        externalEventId,
        calendarProviderId
      });

      const { knex } = await createTenantKnex();
      const db = tenantDb(knex, tenantId);

      const mapping = await db.table('calendar_event_mappings')
        .where('id', mappingId)
        .first();

      if (!mapping) {
        logger.warn('[CalendarSyncSubscriber] Conflict mapping not found', {
          mappingId,
          tenantId
        });
        return;
      }

      if (mapping.sync_error_message && mapping.sync_error_message.includes('notification sent')) {
        logger.info('[CalendarSyncSubscriber] Conflict notification already sent for mapping', {
          mappingId
        });
        return;
      }

      if (!providerService) {
        providerService = new CalendarProviderService();
      }

      const provider = await providerService.getProvider(calendarProviderId, tenantId, {
        includeSecrets: false
      });

      const scheduleEntry = await db.table('schedule_entries')
        .where('entry_id', scheduleEntryId)
        .first();

      const assignees = await db.table('schedule_entry_assignees')
        .where('entry_id', scheduleEntryId)
        .select('user_id');

      const assigneeIds = assignees.map((row) => row.user_id).filter(Boolean);

      if (assigneeIds.length === 0) {
        logger.warn('[CalendarSyncSubscriber] Schedule entry conflict with no assigned users', {
          mappingId,
          scheduleEntryId
        });
        return;
      }

      const users = await db.table('users')
        .whereIn('user_id', assigneeIds)
        .andWhere('is_inactive', false)
        .select('user_id', 'email', 'first_name', 'last_name');

      const recipients = Array.from(
        new Set(
          users
            .map((user) => user.email)
            .filter((email): email is string => isValidEmail(email))
        )
      );

      if (recipients.length === 0) {
        logger.warn('[CalendarSyncSubscriber] No reachable recipients for calendar conflict notification', {
          mappingId,
          scheduleEntryId
        });
        return;
      }

      const notifiedAt = new Date().toISOString();

      logger.warn('[CalendarSyncSubscriber] Calendar conflict email delivery is disabled in ee-calendar package', {
        mappingId,
        recipients,
        scheduleEntryId,
        externalEventId,
        algaLastModified,
        externalLastModified
      });

      const baseMessage =
        mapping.sync_error_message ||
        'Conflict detected: both calendars have been modified';
      const updatedMessage = `${baseMessage} (notification recorded ${notifiedAt})`;

      await db.table('calendar_event_mappings')
        .where('id', mappingId)
        .update({
          sync_error_message: updatedMessage,
          updated_at: new Date().toISOString()
        });
    });
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Error handling CALENDAR_CONFLICT_DETECTED event', {
      mappingId,
      tenantId,
      scheduleEntryId,
      error: error.message || error
    });
    throw error;
  }
}

/**
 * Register calendar sync subscriber
 */
export async function registerCalendarSyncSubscriber(channel?: string): Promise<void> {
  // Schedule reads and reminder scans need recovery even if Redis registration fails.
  registerScheduleWeekStartResolver((db, tenant, entryIds, signal) => {
    syncService ??= new CalendarSyncService();
    return syncService.resolveOutlookWeekStarts(db, tenant, entryIds, signal);
  });
  try {
    logger.info('[CalendarSyncSubscriber] Starting registration');

    const eventBus = getEventBus();

    // Stable IDs preserve per-subscriber deduplication across minified bundles.
    // @ts-ignore - Calendar events are extensions to the core EventType
    await eventBus.subscribe('SCHEDULE_ENTRY_CREATED', handleScheduleEntryCreated, { subscriberId: 'calendar-sync:created', ...(channel ? { channel } : {}) });
    // @ts-ignore - Calendar events are extensions to the core EventType
    await eventBus.subscribe('SCHEDULE_ENTRY_UPDATED', handleScheduleEntryUpdated, { subscriberId: 'calendar-sync:updated', ...(channel ? { channel } : {}) });
    // @ts-ignore - Calendar events are extensions to the core EventType
    await eventBus.subscribe('SCHEDULE_ENTRY_DELETED', handleScheduleEntryDeleted, { subscriberId: 'calendar-sync:deleted', ...(channel ? { channel } : {}) });
    // @ts-ignore - Calendar events are extensions to the core EventType
    await eventBus.subscribe('CALENDAR_CONFLICT_DETECTED', handleCalendarConflictDetected, { subscriberId: 'calendar-sync:conflict', ...(channel ? { channel } : {}) });
    logger.info('[CalendarSyncSubscriber] Successfully registered all calendar sync event handlers');
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Failed to register calendar sync subscriber', {
      error: error.message
    });
    throw error;
  }
}

/**
 * Unregister calendar sync subscriber
 */
export async function unregisterCalendarSyncSubscriber(): Promise<void> {
  registerScheduleWeekStartResolver();
  try {
    logger.info('[CalendarSyncSubscriber] Unregistering calendar sync subscriber');
    
    const eventBus = getEventBus();
    
    // Note: EventBus unsubscribe requires the handler function reference
    // For now, we'll just log the unregistration
    // Full unregistration would require storing handler references
    
    logger.info('[CalendarSyncSubscriber] Calendar sync subscriber unregistered');
  } catch (error: any) {
    logger.error('[CalendarSyncSubscriber] Failed to unregister calendar sync subscriber', {
      error: error.message
    });
  }
}
